import Groq from 'groq-sdk';
import { GoogleGenAI } from '@google/genai';
import { getServerEnv } from './serverEnv';

const groqApiKey = getServerEnv('GROQ_API_KEY');
const geminiApiKey = getServerEnv('GEMINI_API_KEY');
const ollamaBaseUrl = getServerEnv('OLLAMA_BASE_URL')?.replace(/\/+$/, '');
const ollamaModel = getServerEnv('OLLAMA_MODEL') || 'qwen2.5:14b';
const ollamaDefaultNumCtx = parseInt(getServerEnv('OLLAMA_NUM_CTX') || '16384', 10) || 16384;
const ollamaKeepAlive = getServerEnv('OLLAMA_KEEP_ALIVE') || '15m';

const groq = groqApiKey ? new Groq({ apiKey: groqApiKey }) : null;
const ai = geminiApiKey ? new GoogleGenAI({ apiKey: geminiApiKey }) : null;

async function callOllama(prompt: string, expectJson: boolean = false) {
  if (!ollamaBaseUrl) throw new Error('Ollama base URL not configured');

  const estimatedTokens = Math.ceil(prompt.length / 1.5) + 1536;
  const numCtx = Math.min(32768, Math.max(ollamaDefaultNumCtx, estimatedTokens));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);

  try {
    const res = await fetch(`${ollamaBaseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: ollamaModel,
        messages: [{ role: 'user', content: prompt }],
        stream: false,
        keep_alive: ollamaKeepAlive,
        ...(expectJson ? { format: 'json' } : {}),
        options: {
          temperature: 0.1,
          top_p: 0.9,
          repeat_penalty: 1.15,
          repeat_last_n: 128,
          num_ctx: numCtx,
          num_predict: 1000,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText || res.statusText}`);
    }

    const data = await res.json();
    const content = data?.message?.content?.trim();
    if (!content) throw new Error('Empty response from Ollama');
    return content as string;
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(contents: string, config: Record<string, unknown> = {}) {
  if (!ai) throw new Error('Gemini API key not configured');
  const models = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash',
  ];

  let lastError: Error | undefined;
  for (const model of models) {
    try {
      const response = await new Promise<{ text?: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Request timed out after 15 seconds')), 15000);
        ai.models.generateContent({ model, contents, config })
          .then((res) => { clearTimeout(timer); resolve(res); })
          .catch((err) => { clearTimeout(timer); reject(err); });
      });
      return response.text;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[local-llmRouter] Gemini model ${model} failed: ${message}`);
      lastError = err instanceof Error ? err : new Error(message);
    }
  }
  throw new Error(`All Gemini models failed. Last error: ${lastError?.message}`);
}

async function callGroq(prompt: string, expectJson: boolean = false) {
  if (!groq) throw new Error('Groq API key not configured');
  const completion = await groq.chat.completions.create({
    model: 'openai/gpt-oss-120b',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.1,
    max_tokens: 1000,
    ...(expectJson ? { response_format: { type: "json_object" } } : {})
  });
  return completion.choices[0]?.message?.content;
}

export async function generateAnswer(prompt: string, expectJson: boolean = false) {
  if (ollamaBaseUrl) {
    try {
      console.log(`[local-llmRouter] Routing to local Ollama (${ollamaModel})`);
      return await callOllama(prompt, expectJson);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[local-llmRouter] Ollama failed, attempting failover to cloud...', message);
    }
  }

  if (groq) {
    try {
      console.log(`[local-llmRouter] Routing to Groq`);
      return await callGroq(prompt, expectJson);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[local-llmRouter] Groq failed/rate-limited, attempting failover to Gemini...', message);
      if (ai) {
        return await callGemini(prompt, expectJson ? { responseMimeType: 'application/json' } : {});
      }
      throw err;
    }
  } else if (ai) {
    console.log(`[local-llmRouter] Routing to Gemini`);
    return await callGemini(prompt, expectJson ? { responseMimeType: 'application/json' } : {});
  }

  throw new Error('No LLM provider available.');
}
