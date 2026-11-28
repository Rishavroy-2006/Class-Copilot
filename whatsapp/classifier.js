/**
 * whatsapp/classifier.js
 * Platform-specific classifier for WhatsApp (Baileys) messages.
 * hasMediaAttachment() understands Baileys message structure only.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env'), quiet: true });
const Groq = require('groq-sdk');
const { GoogleGenAI } = require('@google/genai');

const CATEGORIES = ['NOTE', 'DEADLINE', 'QUESTION', 'NOISE', 'PYQ'];

const groq = process.env.GROQ_API_KEY ? new Groq({ apiKey: process.env.GROQ_API_KEY }) : null;
const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;

// ---------------------------------------------------------------------------
// Patterns (shared with telegram classifier)
// ---------------------------------------------------------------------------
const DEADLINE_KEYWORDS = /\b(deadline|last\s*date|due|submit|submission|register|registration|enroll(?:ment)?|form\s*fill|fill\s*(?:the\s*)?form|exam|attendance|mandatory|report|reach|assemble|complete|collect|payment|fee|admit\s*card|portal|consent|feedback|upload|verify|closed?|close|open|ends?|start|starts?|before|within|positively|asap|hurry|immediately|today|tomorrow)\b/i;
const DATE_PATTERN = /\b(\d{1,2}(st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?|tomorrow|tmrw|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|(on|by)\s*\d{1,2}(st|nd|rd|th)?)\b/i;
const TIME_PATTERN = /\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.|noon)\b/i;
const NOISE_PATTERN = /^(lol+|lmao+|rofl+|ha+|ok+|okay+|k+|yes+|yeah+|yup+|no+|nope+|na+|n\/a+|cool+|nice+|great+|awesome+|done+|noted+|got it+|thanks+|thank you+|thx+|tq+|welcome+|haha+|hehe+|hi+|hello+|hey+|sup+|hola+|morning+|evening+|night+|good+|omg+|wtf+|damn+|acha+|thikache+|hm+|oh+|fuck+|ouh+|shit+|bye+|bro+|dude+|man+|sir+|maam+|ma'am+|amigo+|everyone+|all+|guys+|please+|pls+|sure+|test\s*\d*|\s+)+$/i;
const EMOJI_ONLY_PATTERN = /^[\p{Extended_Pictographic}\s]+$/u;
const ABSENCE_PATTERN = /\b(out\s+of\s+station|out\s+of\s+kolkata|can't\s+attend|cannot\s+attend|won't\s+attend|family\s+urgency|family\s+emergency|sorry\s+ma'?m|not\s+able\s+to\s+attend)\b/i;
const SYSTEM_PATTERN = /(message\s+was\s+deleted|media\s+omitted|pinned\s+a\s+message|added\s+the\s+group|removed\s+the\s+group|community\s+admin|changed\s+the\s+description)/i;
const NOTE_URL_PATTERN = /https?:\/\/(www\.)?(drive\.google|docs\.google|forms\.gle|nit\.ac\.in|devfolio\.co|github\.com|skillindiadigital|1drv\.ms|onedrive\.live\.com|mega\.nz)/i;
const QUESTION_PATTERN = /(\?(\s*@\w+)*$|^(what|why|who|where|when|how|can|could|will|would|does|do|is|are|whose)\b|^any(one|body)\b|^any(one|body)\s+ha(s|ve)\b|^has\s+anyone\b|^can\s+(someone|anyone)\b|^pls\b|^please\b.*\b(send|share|give)\b|\b(need|send|share|provide)\s+(notes|pdf|link|material|assignment|syllabus)\b|where\s+can\s+i|roll\s+no)/i;
const ANNOUNCEMENT_PATTERN = /(dear\s+(students|all)|please\s+note|kindly|attention|this\s+is\s+for\s+your\s+information|you\s+are\s+requested|you\s+are\s+advised|gentle\s+reminder)/i;
const IMPORTANT_ANNOUNCEMENT_PATTERN = /\b(urgent|attention|notice|action\s+required|important\s+announcement|important\s+notice)\b/i;
const IMPORTANT_LIST = /\b(contact|collect|meet|today|tomorrow|urgent|report|come)\b/i;

// ---------------------------------------------------------------------------
// WhatsApp-specific: Baileys message structure
// ---------------------------------------------------------------------------
function hasMediaAttachment(msg) {
  if (!msg) return false;
  const m = msg.message || {};
  // documentWithCaptionMessage wraps the actual doc inside .message.documentMessage
  const docInCaption = m.documentWithCaptionMessage?.message?.documentMessage;
  return Boolean(
    m.documentMessage ||
    docInCaption ||
    m.documentWithCaptionMessage ||
    m.imageMessage ||
    m.videoMessage
  );
}

function isPdfOrDocument(msg) {
  if (!msg) return false;
  const m = msg.message || {};
  const doc = m.documentMessage || m.documentWithCaptionMessage?.message?.documentMessage;
  if (doc) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Rule-based classification
// ---------------------------------------------------------------------------
function ruleBasedClassify(text, msg) {
  const trimmed = (text || '').trim();

  // *** WhatsApp: if there's a document attachment → always NOTE (never NOISE) ***
  if (isPdfOrDocument(msg)) return 'NOTE';

  // If there is no text and no doc, check for other media
  if (!trimmed) {
    if (hasMediaAttachment(msg)) return 'NOTE';
    return 'NOISE';
  }

  // 0. Explicit prediction commands and queries
  if (/^(\/predict|pyq)/i.test(trimmed) || /\b(predict|probable\s*questions|important\s*questions|guess\s*paper)\b/i.test(trimmed)) {
    return 'PYQ';
  }

  // 1. System/greetings/emojis/absences → NOISE
  if (NOISE_PATTERN.test(trimmed) || EMOJI_ONLY_PATTERN.test(trimmed) || SYSTEM_PATTERN.test(trimmed) || ABSENCE_PATTERN.test(trimmed)) {
    return 'NOISE';
  }

  // 1.5. Questions
  const cleanText = trimmed.replace(/@\w+\s*/g, '').trim();
  if (QUESTION_PATTERN.test(cleanText)) return 'QUESTION';

  // 2. DEADLINE rule
  if (DEADLINE_KEYWORDS.test(trimmed) && (DATE_PATTERN.test(trimmed) || TIME_PATTERN.test(trimmed))) {
    return 'DEADLINE';
  }

  // 2.5. Announcement-style deadline
  if ((ANNOUNCEMENT_PATTERN.test(trimmed) || IMPORTANT_ANNOUNCEMENT_PATTERN.test(trimmed)) && DEADLINE_KEYWORDS.test(trimmed)) {
    return 'DEADLINE';
  }

  // 3. Roll call / Name lists → NOISE
  const lines = trimmed.split('\n').filter(l => l.trim().length > 0);
  const nameLines = lines.filter(l => /^(?:\d+[.)]\s*)?[A-Za-z\s.]{3,}$/.test(l.trim()));
  if (lines.length >= 8 && nameLines.length >= 8) {
    if (!IMPORTANT_LIST.test(trimmed)) return 'NOISE';
  }

  // 4. Media or Note URL
  if (hasMediaAttachment(msg) || NOTE_URL_PATTERN.test(trimmed)) {
    if (trimmed.length > 150 || /youtube\.com|youtu\.be/i.test(trimmed)) return null;
    if (DEADLINE_KEYWORDS.test(trimmed)) return null;
    return 'NOTE';
  }

  return null; // LLM fallback
}

// ---------------------------------------------------------------------------
// LLM fallback
// ---------------------------------------------------------------------------
async function llmClassify(text) {
  const prompt = `You are classifying a college class group chat message. Reply with EXACTLY one word from: NOTE, DEADLINE, QUESTION, NOISE, PYQ.

Definitions:
- NOTE: shares actual study material, lecture notes, or resources (must contain educational content, files, or links)
- DEADLINE: mentions an assignment, exam, submission, fee, or event that students must attend/complete (even without an explicit date)
- QUESTION: genuinely asking something that needs an answer
- PYQ: past year question paper upload or exam prediction request
- NOISE: casual chat, greetings, jokes, opinions, personal talk, or anything not in the above categories

Message: ${text}

Reply with only the single category word.`;

  if (groq) {
    try {
      const completion = await groq.chat.completions.create({
        model: 'openai/gpt-oss-20b',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0,
        max_tokens: 20,
      });
      const raw = completion.choices[0]?.message?.content?.trim().toUpperCase();
      if (raw) {
        const match = CATEGORIES.find(c => raw.includes(c));
        if (match) return match;
      }
    } catch (err) {
      console.warn('[wa-classifier] Groq failed, trying Gemini...', err.message);
    }
  }

  if (ai) {
    for (const model of ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash']) {
      try {
        const response = await ai.models.generateContent({ model, contents: prompt, config: { temperature: 0, maxOutputTokens: 10 } });
        const raw = response.text?.trim().toUpperCase();
        const match = CATEGORIES.find(c => raw?.includes(c));
        if (match) return match;
      } catch (err) {
        console.warn(`[wa-classifier] Gemini ${model} failed: ${err.message}`);
      }
    }
  }

  console.warn('[wa-classifier] All LLMs failed, defaulting to NOISE');
  return 'NOISE';
}

async function classifyMessage(text, msg) {
  const ruleResult = ruleBasedClassify(text, msg);
  if (ruleResult) return { category: ruleResult, method: 'rule' };
  const llmResult = await llmClassify(text);
  return { category: llmResult, method: 'llm' };
}

module.exports = { classifyMessage };
