require('dotenv').config({ quiet: true });
const Groq = require('groq-sdk');
const { GoogleGenAI } = require('@google/genai');

const groqApiKey = process.env.GROQ_API_KEY;
const geminiApiKey = process.env.GEMINI_API_KEY;
const ollamaBaseUrl = process.env.OLLAMA_BASE_URL?.replace(/\/+$/, '');
const ollamaModel = process.env.OLLAMA_MODEL || 'qwen2.5:14b';
const ollamaEmbedModel = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';
const ollamaDefaultNumCtx = parseInt(process.env.OLLAMA_NUM_CTX || '16384', 10) || 16384;
const ollamaCagNumCtx = parseInt(process.env.OLLAMA_CAG_NUM_CTX || '24576', 10) || 24576;
const ollamaKeepAlive = process.env.OLLAMA_KEEP_ALIVE || '30m';

const groq = groqApiKey ? new Groq({ apiKey: groqApiKey }) : null;
const ai = geminiApiKey ? new GoogleGenAI({ apiKey: geminiApiKey }) : null;

async function warmUpOllama() {
  if (!ollamaBaseUrl) return;
  try {
    const t0 = Date.now();
    await callOllama('Reply with OK', { maxTokens: 3, temperature: 0, timeoutMs: 45000 });
    console.log(`[llmRouter] Warmed up local Ollama (${ollamaModel}) in ${Date.now() - t0}ms`);
  } catch (err) {
    console.warn(`[llmRouter] Ollama warm-up skipped: ${err.message}`);
  }
}

async function callOllamaMessages(
  messages,
  { expectJson = false, maxTokens = 900, temperature = 0.1, topP = 0.9, timeoutMs = 60000, numCtx = ollamaDefaultNumCtx, allowEmpty = false } = {}
) {
  if (!ollamaBaseUrl) throw new Error('Ollama is not configured');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const t0 = Date.now();
    const res = await fetch(`${ollamaBaseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: ollamaModel,
        messages,
        stream: false,
        keep_alive: ollamaKeepAlive,
        ...(expectJson ? { format: 'json' } : {}),
        options: {
          temperature,
          top_p: topP,
          repeat_penalty: 1.15,
          repeat_last_n: 128,
          num_ctx: numCtx,
          num_predict: maxTokens,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText || res.statusText}`);
    }

    const data = await res.json();
    const content = data?.message?.content?.trim() || '';
    if (!content && !allowEmpty) throw new Error('Empty response from Ollama');
    const elapsedMs = Date.now() - t0;
    console.log(`[llmRouter] Ollama ${ollamaModel} completed in ${elapsedMs}ms (ctx=${numCtx})`);
    return { content, elapsedMs };
  } finally {
    clearTimeout(timer);
  }
}

async function callOllama(
  prompt,
  { systemPrompt = '', expectJson = false, maxTokens = 900, temperature = 0.1, topP = 0.9, timeoutMs = 60000 } = {}
) {
  const combinedLen = (systemPrompt?.length || 0) + prompt.length;
  // Keep num_ctx stable at ollamaDefaultNumCtx (16384) to avoid KV-cache reallocation;
  // only scale up (using conservative 1.5 chars/token for CSV/numeric data) if needed.
  const estimatedTokens = Math.ceil(combinedLen / 1.5) + maxTokens + 512;
  const numCtx = Math.min(32768, Math.max(ollamaDefaultNumCtx, estimatedTokens));

  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  messages.push({ role: 'user', content: prompt });

  const { content } = await callOllamaMessages(messages, {
    expectJson,
    maxTokens,
    temperature,
    topP,
    timeoutMs,
    numCtx,
  });
  return content;
}

async function embedWithOllama(text, task = 'document') {
  if (!ollamaBaseUrl) return null;

  // Nomic Embed performs best with task prefixes (search_query vs search_document)
  const prefix = task === 'query' ? 'search_query: ' : 'search_document: ';
  const normalized = text.startsWith('search_query: ') || text.startsWith('search_document: ')
    ? text
    : `${prefix}${text}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(`${ollamaBaseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: ollamaEmbedModel,
        input: normalized.substring(0, 8000),
        keep_alive: ollamaKeepAlive,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    return data?.embeddings?.[0] || null;
  } catch (err) {
    console.warn(`[llmRouter] Ollama embedding (${ollamaEmbedModel}) failed: ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check text using Prompt Guard (Groq) or return safe default
 */
async function checkPromptGuard(text) {
  if (!groq) return { isTroll: false, score: 0 };

  try {
    const shieldCheck = await groq.chat.completions.create({
      model: 'meta-llama/llama-prompt-guard-2-86m',
      messages: [{ role: 'user', content: text }],
      temperature: 0,
      max_tokens: 10
    });

    const scoreText = shieldCheck.choices[0]?.message?.content;
    const probability = parseFloat(scoreText);
    const isTroll = !isNaN(probability) && probability > 0.9;
    return { isTroll, score: probability || 0 };
  } catch (err) {
    console.error('[llmRouter] Prompt Guard check failed:', err.message);
    return { isTroll: false, score: 0 };
  }
}

async function callGemini(contents, config = {}) {
  const models = [
    'gemini-3.5-flash-lite',  // fastest & most available — start here
    'gemini-3.1-flash-lite',  // reliable fallback
    'gemini-3.5-flash',       // larger fallback for complex prompts
  ];

  let lastError;
  for (const model of models) {
    try {
      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Request timed out after 20 seconds')), 20000);
        ai.models.generateContent({ model, contents, config })
          .then(res => { clearTimeout(timer); resolve(res); })
          .catch(err => { clearTimeout(timer); reject(err); });
      });
      return response;
    } catch (err) {
      console.warn(`[llmRouter] Gemini model ${model} failed: ${err.message}. Trying next fallback...`);
      lastError = err;
    }
  }

  throw new Error(`All Gemini models failed. Last error: ${lastError?.message}`);
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch (e) {
    const match = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (match) return JSON.parse(match[1]);
    throw e;
  }
}

/**
 * Short single-word message classification helper
 * Primary: local Ollama -> Groq gpt-oss-20b -> Gemini Flash Lite
 */
async function generateShortClassification(prompt) {
  if (ollamaBaseUrl) {
    try {
      return await callOllama(prompt, { maxTokens: 12, temperature: 0, timeoutMs: 30000 });
    } catch (err) {
      console.warn('[llmRouter] Ollama classification failed, falling back to cloud:', err.message);
    }
  }

  if (ai) {
    try {
      const response = await callGemini(prompt, { temperature: 0, maxOutputTokens: 10 });
      const raw = response.text?.trim();
      if (raw) return raw;
    } catch (err) {
      console.warn('[llmRouter] Gemini classification failed, trying Groq...', err.message);
    }
  }

  if (groq) {
    try {
      const completion = await groq.chat.completions.create({
        model: 'openai/gpt-oss-120b',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0,
        max_tokens: 100,
      });
      const raw = completion.choices[0]?.message?.content?.trim();
      if (raw) return raw;
    } catch (err) {
      console.warn('[llmRouter] Groq gpt-oss-120b classification failed:', err.message);
    }
  }

  throw new Error('No LLM provider available for classification.');
}

/**
 * Fast JSON extraction (subject, deadline dates)
 * Primary: local Ollama -> Groq openai/gpt-oss-120b -> Gemini Flash Lite
 */
async function fastExtractJson(prompt) {
  if (ollamaBaseUrl) {
    try {
      console.log(`[llmRouter] Routing JSON extraction to local Ollama (${ollamaModel})`);
      const raw = await callOllama(prompt + '\nReturn ONLY a valid JSON object.', {
        expectJson: true,
        maxTokens: 400,
        temperature: 0,
        timeoutMs: 45000,
      });
      return parseJsonSafe(raw);
    } catch (err) {
      console.warn('[llmRouter] Ollama JSON extraction failed, trying cloud fallback...', err.message);
    }
  }

  if (groq) {
    try {
      const completion = await groq.chat.completions.create({
        model: 'openai/gpt-oss-120b',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0,
        response_format: { type: "json_object" }
      });
      return JSON.parse(completion.choices[0]?.message?.content);
    } catch (err) {
      console.warn('[llmRouter] Groq JSON extraction failed, trying Gemini fallback...', err.message);
    }
  }

  if (ai) {
    try {
      const response = await callGemini(prompt + '\nReturn ONLY a valid JSON object.', { responseMimeType: 'application/json' });
      return parseJsonSafe(response.text);
    } catch (err) {
      console.error('[llmRouter] Gemini JSON extraction failed:', err.message);
    }
  }

  throw new Error('No available LLM provider succeeded for JSON extraction.');
}

/**
 * RAG Question Answering
 * Priority Logic:
 * - If OLLAMA_BASE_URL is configured -> local Ollama first (with system/user role separation)
 * - Cloud fallback: Gemini first -> Groq gpt-oss-120b
 */
async function generateAnswer(prompt, contextLength = 0, systemPrompt = '') {
  if (ollamaBaseUrl) {
    console.log(`[llmRouter] Routing to local Ollama (${ollamaModel}, Context Length: ${contextLength})`);
    try {
      const text = await callOllama(prompt, {
        systemPrompt,
        maxTokens: 900,
        temperature: 0,
        topP: 1,
        timeoutMs: 90000,
      });
      if (text) return text;
    } catch (err) {
      console.warn('[llmRouter] Ollama failed for RAG, falling back to cloud...', err.message);
    }
  }

  if (ai) {
    console.log(`[llmRouter] Routing to Gemini for RAG answer (Context Length: ${contextLength})`);
    try {
      const geminiConfig = systemPrompt ? { systemInstruction: systemPrompt } : {};
      const response = await callGemini(prompt, geminiConfig);
      const text = response.text?.trim();
      if (text) return text;
      console.warn('[llmRouter] Gemini returned empty text, falling back to Groq...');
    } catch (err) {
      console.warn('[llmRouter] Gemini failed for RAG, trying Groq fallback...', err.message);
    }
  }

  if (groq) {
    try {
      console.log('[llmRouter] Fallback to Groq gpt-oss-120b');
      const messages = systemPrompt
        ? [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }]
        : [{ role: 'user', content: prompt }];
      const completion = await groq.chat.completions.create({
        model: 'openai/gpt-oss-120b',
        messages,
        temperature: 0.3,
        max_tokens: 800,
      });
      return completion.choices[0]?.message?.content;
    } catch (err) {
      console.error('[llmRouter] Groq gpt-oss-120b failed:', err.message);
    }
  }

  throw new Error('No LLM provider available.');
}

/**
 * Build deterministic multi-turn messages for Cache-Augmented Generation (CAG).
 * Keeping system + <notes> + assistant ack byte-identical allows Ollama to reuse
 * the exact KV-cache prefix across questions for a chat.
 */
function buildCagMessages(systemPrompt, cachedCorpus, userTurn) {
  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  messages.push(
    { role: 'user', content: `<notes>\n${cachedCorpus || 'No notes or announcements saved yet.'}\n</notes>` },
    { role: 'assistant', content: 'Understood. I have all class notes and announcements loaded. Ask your question.' },
    { role: 'user', content: userTurn }
  );
  return messages;
}

/**
 * Pre-warm Ollama's KV-cache prefix with the chat's immutable corpus (1-token decode).
 */
async function warmCagPrefix({ systemPrompt = '', cachedCorpus = '' } = {}) {
  if (!ollamaBaseUrl || !cachedCorpus) {
    return { warmed: false, ms: 0, reason: !ollamaBaseUrl ? 'ollama_unconfigured' : 'empty_corpus' };
  }

  try {
    const messages = buildCagMessages(systemPrompt, cachedCorpus, 'Ready?');
    const { elapsedMs } = await callOllamaMessages(messages, {
      maxTokens: 1,
      temperature: 0,
      topP: 1,
      timeoutMs: 360000,
      numCtx: ollamaCagNumCtx,
      allowEmpty: true,
    });
    console.log(`[llmRouter] CAG KV-prefix warmed in ${elapsedMs}ms (${cachedCorpus.length} chars, ctx=${ollamaCagNumCtx})`);
    return { warmed: true, ms: elapsedMs, numCtx: ollamaCagNumCtx };
  } catch (err) {
    console.warn('[llmRouter] CAG KV-prefix warm-up failed:', err.message);
    return { warmed: false, ms: 0, reason: err.message };
  }
}

/**
 * Telegram CAG Question Answering.
 * Sends the immutable prefix + new QUESTION turn with locked num_ctx for KV-cache reuse,
 * falling back to Gemini or Groq if local Ollama fails or is unconfigured.
 */
async function generateCagAnswer({ systemPrompt = '', cachedCorpus = '', question = '' } = {}) {
  const userTurn = `QUESTION:\n${question}`;

  if (ollamaBaseUrl) {
    console.log(`[llmRouter] Routing Telegram CAG to local Ollama (${ollamaModel}, Corpus: ${cachedCorpus.length} chars, ctx=${ollamaCagNumCtx})`);
    try {
      const messages = buildCagMessages(systemPrompt, cachedCorpus, userTurn);
      const { content } = await callOllamaMessages(messages, {
        maxTokens: 900,
        temperature: 0,
        topP: 1,
        timeoutMs: 90000,
        numCtx: ollamaCagNumCtx,
      });
      if (content) return content;
    } catch (err) {
      console.warn('[llmRouter] Ollama CAG failed, falling back to cloud...', err.message);
    }
  }

  const fallbackUserPrompt = `<notes>\n${cachedCorpus || 'No notes or announcements saved yet.'}\n</notes>\n\n${userTurn}`;

  if (ai) {
    console.log(`[llmRouter] Routing Telegram CAG fallback to Gemini (Corpus: ${cachedCorpus.length} chars)`);
    try {
      const geminiConfig = systemPrompt ? { systemInstruction: systemPrompt } : {};
      const response = await callGemini(fallbackUserPrompt, geminiConfig);
      const text = response.text?.trim();
      if (text) return text;
    } catch (err) {
      console.warn('[llmRouter] Gemini CAG fallback failed, trying Groq...', err.message);
    }
  }

  if (groq) {
    try {
      console.log('[llmRouter] Routing Telegram CAG fallback to Groq gpt-oss-120b');
      const messages = buildCagMessages(systemPrompt, cachedCorpus, userTurn);
      const completion = await groq.chat.completions.create({
        model: 'openai/gpt-oss-120b',
        messages,
        temperature: 0.2,
        max_tokens: 900,
      });
      return completion.choices[0]?.message?.content;
    } catch (err) {
      console.error('[llmRouter] Groq CAG fallback failed:', err.message);
    }
  }

  throw new Error('No LLM provider available for CAG.');
}

/**
 * Text embedding for pgvector storage/search.
 * Uses local Ollama (nomic-embed-text, 768 dims) when OLLAMA_BASE_URL is set,
 * otherwise uses Gemini's embedding model (gemini-embedding-001, 768 dims).
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIMS = 768;

async function embedText(text, task = 'document') {
  if (ollamaBaseUrl) {
    const localVec = await embedWithOllama(text, task);
    if (localVec && localVec.length === EMBEDDING_DIMS) {
      return localVec;
    }
    console.warn('[llmRouter] Local embedding unavailable; skipping Gemini fallback to avoid mixing vector spaces.');
    return null;
  }

  if (!ai) return null;

  try {
    const response = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.substring(0, 8000),
      config: { outputDimensionality: EMBEDDING_DIMS },
    });
    return response.embeddings?.[0]?.values || null;
  } catch (err) {
    console.error('[llmRouter] Embedding failed:', err.message);
    return null;
  }
}

async function callGroq120B(prompt) {
  const completion = await groq.chat.completions.create({
    model: 'openai/gpt-oss-120b',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.3,
    max_tokens: 800
  });
  return completion.choices[0]?.message?.content;
}

async function callGroq120BJson(prompt) {
  const completion = await groq.chat.completions.create({
    model: 'openai/gpt-oss-120b',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.1,
    max_tokens: 1000,
    response_format: { type: "json_object" }
  });
  return completion.choices[0]?.message?.content;
}

/**
 * Predict PYQ Json
 * Primary: local Ollama -> Gemini/Groq failover
 */
async function generatePredictionJson(prompt, contextLength = 0) {
  if (ollamaBaseUrl) {
    console.log(`[llmRouter] Routing PYQ Prediction to local Ollama (${ollamaModel}, Context Length: ${contextLength})`);
    try {
      const raw = await callOllama(prompt, {
        expectJson: true,
        maxTokens: 1200,
        temperature: 0.1,
        timeoutMs: 120000,
      });
      return parseJsonSafe(raw);
    } catch (err) {
      console.warn('[llmRouter] Ollama prediction failed, falling back to cloud...', err.message);
    }
  }

  const preferGemini = contextLength > 4000 || !groq;

  if (preferGemini && ai) {
    console.log(`[llmRouter] Routing PYQ Prediction to Gemini (Context Length: ${contextLength})`);
    try {
      const response = await callGemini(prompt, { responseMimeType: 'application/json' });
      return parseJsonSafe(response.text);
    } catch (err) {
      console.warn('[llmRouter] Gemini prediction failed entirely, attempting failover to Groq 120B...', err.message);
      if (groq) {
        const text = await callGroq120BJson(prompt);
        return parseJsonSafe(text);
      }
      throw err;
    }
  }

  if (groq) {
    console.log(`[llmRouter] Routing PYQ Prediction to Groq 120B (Context Length: ${contextLength})`);
    try {
      const text = await callGroq120BJson(prompt);
      return parseJsonSafe(text);
    } catch (err) {
      console.warn('[llmRouter] Groq 120B prediction failed/rate-limited, attempting failover to Gemini...', err.message);
      if (ai) {
        const response = await callGemini(prompt, { responseMimeType: 'application/json' });
        return parseJsonSafe(response.text);
      }
      throw err;
    }
  }

  throw new Error('No LLM provider available.');
}

/**
 * Summarize raw text into bullet points
 */
async function generateSummary(text) {
  const prompt = `Summarize this message into short, casual WhatsApp bullet points like a classmate giving the TL;DR.
Use "-" for bullets and single *asterisks* only if emphasizing something (never **double asterisks**). Keep only key points.

Text:
${text}

Reply ONLY with the bullet points:`;

  if (ollamaBaseUrl) {
    try {
      const summary = await callOllama(prompt, { maxTokens: 600, temperature: 0.2, timeoutMs: 60000 });
      if (summary) return summary;
    } catch (err) {
      console.warn('[llmRouter] Ollama summary failed, falling back to cloud:', err.message);
    }
  }

  if (ai) {
    try {
      const response = await callGemini(prompt);
      const summary = response.text?.trim();
      if (summary) return summary;
    } catch (err) {
      console.warn('[llmRouter] Gemini summary failed, falling back to Groq:', err.message);
    }
  }

  if (groq) {
    try {
      return await callGroq120B(prompt);
    } catch (err) {
      console.error('[llmRouter] Groq gpt-oss-120b summary failed:', err.message);
    }
  }

  return 'Sorry, I am currently unable to generate a summary due to an API error.';
}

module.exports = {
  checkPromptGuard,
  fastExtractJson,
  generateAnswer,
  generateCagAnswer,
  warmCagPrefix,
  buildCagMessages,
  ollamaCagNumCtx,
  generateShortClassification,
  embedText,
  generateSummary,
  generatePredictionJson,
  warmUpOllama
};
