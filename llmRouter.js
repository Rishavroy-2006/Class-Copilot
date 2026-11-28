require('dotenv').config({ quiet: true });
const Groq = require('groq-sdk');
const { GoogleGenAI } = require('@google/genai');

const groqApiKey = process.env.GROQ_API_KEY;
const geminiApiKey = process.env.GEMINI_API_KEY;

const groq = groqApiKey ? new Groq({ apiKey: groqApiKey }) : null;
const ai = geminiApiKey ? new GoogleGenAI({ apiKey: geminiApiKey }) : null;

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
 * Fast JSON extraction (subject, deadline dates)
 * Primary: Groq openai/gpt-oss-120b
 * Fallback: Gemini Flash Lite
 */
async function fastExtractJson(prompt) {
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
      console.warn('[llmRouter] Groq 8B JSON extraction failed, trying Gemini fallback...', err.message);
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
 * - Always try Gemini first (not a reasoning model → no empty output bug, great context window)
 * - Groq gpt-oss-20b as fallback (non-reasoning, works within token budget)
 * - Groq gpt-oss-120b as last resort (reasoning model — may output empty on short prompts)
 */
async function generateAnswer(prompt, contextLength = 0) {
  // Always prefer Gemini for RAG answers — it's not a reasoning model and handles
  // any context length well. gpt-oss-120b is a reasoning model and may produce
  // empty content when chain-of-thought tokens exhaust the budget.
  if (ai) {
    console.log(`[llmRouter] Routing to Gemini for RAG answer (Context Length: ${contextLength})`);
    try {
      const response = await callGemini(prompt);
      const text = response.text?.trim();
      if (text) return text;
      console.warn('[llmRouter] Gemini returned empty text, falling back to Groq...');
    } catch (err) {
      console.warn('[llmRouter] Gemini failed for RAG, trying Groq fallback...', err.message);
    }
  }

  // Fallback: Groq gpt-oss-20b (non-reasoning, predictable output)
  if (groq) {
    console.log(`[llmRouter] Fallback to Groq gpt-oss-20b (Context Length: ${contextLength})`);
    try {
      const completion = await groq.chat.completions.create({
        model: 'openai/gpt-oss-20b',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        max_tokens: 800,
      });
      const text = completion.choices[0]?.message?.content?.trim();
      if (text) return text;
      console.warn('[llmRouter] gpt-oss-20b returned empty, trying 120B last resort...');
    } catch (err) {
      console.warn('[llmRouter] gpt-oss-20b failed, trying 120B last resort...', err.message);
    }

    // Last resort: gpt-oss-120b with high token budget (reasoning model — needs room)
    try {
      console.log('[llmRouter] Last resort: Groq gpt-oss-120b');
      return await callGroq120B(prompt);
    } catch (err) {
      console.error('[llmRouter] All Groq models failed:', err.message);
    }
  }

  throw new Error('No LLM provider available.');
}

/**
 * Text embedding for pgvector storage/search.
 * Uses Gemini's embedding model (free tier). Returns a 768-dim vector,
 * or null if no Gemini key is configured / the call fails — callers must
 * degrade gracefully (e.g. fall back to recency-based context).
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIMS = 768;

async function embedText(text) {
  if (!ai) return null;

  try {
    const response = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.substring(0, 8000), // stay well under the embedding token limit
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
 * Mirrors the generateAnswer failover architecture for robust JSON extraction.
 */
async function generatePredictionJson(prompt, contextLength = 0) {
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

  // Prefer Gemini for summaries — gpt-oss-120b is a reasoning model that
  // may exhaust its max_tokens on chain-of-thought before producing visible output.
  if (ai) {
    try {
      const response = await callGemini(prompt);
      const text = response.text?.trim();
      if (text) return text;
    } catch (err) {
      console.warn('[llmRouter] Gemini summary failed, falling back to Groq:', err.message);
    }
  }

  // Fallback to Groq gpt-oss-20b (non-reasoning, predictable output)
  if (groq) {
    try {
      const completion = await groq.chat.completions.create({
        model: 'openai/gpt-oss-20b',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        max_tokens: 500,
      });
      return completion.choices[0]?.message?.content?.trim() || null;
    } catch (err) {
      console.error('[llmRouter] Groq gpt-oss-20b summary failed:', err.message);
    }
  }

  return 'Sorry, I am currently unable to generate a summary due to an API error.';
}

module.exports = {
  checkPromptGuard,
  fastExtractJson,
  generateAnswer,
  embedText,
  generateSummary,
  generatePredictionJson
};
