import Groq from 'groq-sdk';
import { GoogleGenAI } from '@google/genai';
import { getServerEnv } from './serverEnv';

const groqApiKey = getServerEnv('GROQ_API_KEY');
const geminiApiKey = getServerEnv('GEMINI_API_KEY');

const groq = groqApiKey ? new Groq({ apiKey: groqApiKey }) : null;
const ai = geminiApiKey ? new GoogleGenAI({ apiKey: geminiApiKey }) : null;

async function callGemini(contents: string, config: any = {}) {
  if (!ai) throw new Error('Gemini API key not configured');
  const models = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash',
  ];

  let lastError;
  for (const model of models) {
    try {
      const response = await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Request timed out after 15 seconds')), 15000);
        ai.models.generateContent({ model, contents, config })
          .then(res => { clearTimeout(timer); resolve(res); })
          .catch(err => { clearTimeout(timer); reject(err); });
      });
      return response.text;
    } catch (err: any) {
      console.warn(`[local-llmRouter] Gemini model ${model} failed: ${err.message}`);
      lastError = err;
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
  if (groq) {
    try {
      console.log(`[local-llmRouter] Routing to Groq`);
      return await callGroq(prompt, expectJson);
    } catch (err: any) {
      console.warn('[local-llmRouter] Groq failed/rate-limited, attempting failover to Gemini...', err.message);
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
