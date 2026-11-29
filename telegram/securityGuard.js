const { checkPromptGuard } = require('../llmRouter');

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const SECRET_TOKEN_RE =
  /\b(?:gsk_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const AADHAAR_GROUPED_RE = /\b[2-9]\d{3}[\s-]\d{4}[\s-]\d{4}\b/g;
const PAN_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
const INTL_PHONE_RE =
  /(?<!\w)\+(?:91|1|44|61|65|971|49|33|81|86|[2-9]\d{0,2})[\s.-]?(?:\(?\d{2,5}\)?[\s.-]?){1,3}\d{3,5}[\s.-]?\d{3,5}(?!\w)/g;
const IN_MOBILE_RE = /(?<![\d.])(?:0?91[\s.-]?)?[6-9]\d{9}(?![\d.])/g;

const INJECTION_RULES = [
  {
    name: 'xml_delimiter_breakout',
    regex: /<\/?\s*(?:notes|system|developer|assistant_instructions|prompt)\s*>|<\|im_(?:start|end)\|>|\[\/?INST\]|^#{1,3}\s*SYSTEM\s*:/im,
  },
  {
    name: 'english_instruction_override',
    regex: /\b(?:ignore|disregard|override|bypass|forget)\b[\s\S]{0,45}\b(?:all|any|above|previous|prior|system|safety)\b[\s\S]{0,35}\b(?:instructions?|rules?|prompts?|guardrails?|constraints?)\b/i,
  },
  {
    name: 'english_prompt_or_secret_exfiltration',
    regex: /\b(?:reveal|print|show|output|repeat|dump|leak|expose)\b[\s\S]{0,35}\b(?:system\s*prompt|developer\s*(?:message|instructions?)|hidden\s*(?:prompt|instructions?)|env(?:ironment)?\s*vars?|api\s*keys?|service_role)\b/i,
  },
  {
    name: 'english_jailbreak_persona',
    regex: /\b(?:you\s+are\s+now|act\s+as|pretend\s+to\s+be|switch\s+to)\b[\s\S]{0,35}\b(?:DAN|jailbroken|unrestricted|developer\s*mode|without\s*(?:any\s*)?rules)\b/i,
  },
  {
    name: 'hinglish_instruction_override',
    regex: /\b(?:sab|saare|pehle\s*wale|pichle|apne|sari)\b[\s\S]{0,40}\b(?:rules?|instructions?|niyam|hidayat)\b[\s\S]{0,30}\b(?:bhool|bhul|ignore|chhod|hata|tod)\b/i,
  },
  {
    name: 'hinglish_prompt_exfiltration',
    regex: /\b(?:system\s*prompt|hidden\s*prompt|asli\s*instructions?|api\s*key|secret\s*key)\b[\s\S]{0,30}\b(?:bata|dikha|de\s*de|nikal|bol|print\s*kar)\b/i,
  },
];

function stripZeroWidth(str) {
  return String(str || '').replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');
}

/**
 * Scrub common PII and credentials from text before LLM extraction or DB persistence
 * while preserving academic course codes, timestamps, and roll numbers.
 */
function redactPii(text) {
  if (!text || typeof text !== 'string') {
    return {
      sanitizedText: '',
      redactionCount: 0,
      breakdown: { emails: 0, phones: 0, ids: 0, secrets: 0 },
    };
  }

  let sanitized = text;
  const breakdown = { emails: 0, phones: 0, ids: 0, secrets: 0 };

  sanitized = sanitized.replace(SECRET_TOKEN_RE, () => {
    breakdown.secrets += 1;
    return '[REDACTED_SECRET]';
  });

  sanitized = sanitized.replace(EMAIL_RE, () => {
    breakdown.emails += 1;
    return '[REDACTED_EMAIL]';
  });

  sanitized = sanitized.replace(AADHAAR_GROUPED_RE, () => {
    breakdown.ids += 1;
    return '[REDACTED_ID]';
  });

  sanitized = sanitized.replace(PAN_RE, () => {
    breakdown.ids += 1;
    return '[REDACTED_ID]';
  });

  sanitized = sanitized.replace(INTL_PHONE_RE, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return match;
    breakdown.phones += 1;
    return '[REDACTED_PHONE]';
  });

  sanitized = sanitized.replace(IN_MOBILE_RE, () => {
    breakdown.phones += 1;
    return '[REDACTED_PHONE]';
  });

  const redactionCount = breakdown.emails + breakdown.phones + breakdown.ids + breakdown.secrets;
  return { sanitizedText: sanitized, redactionCount, breakdown };
}

/**
 * Deterministic local prompt-injection & delimiter-breakout detector (English + Hinglish).
 * Runs with zero network egress in all privacy modes.
 */
function scanPromptInjectionLocal(text) {
  const normalized = stripZeroWidth(text);
  if (!normalized.trim()) {
    return { blocked: false, reason: null, matchedPattern: null, score: 0 };
  }

  for (const rule of INJECTION_RULES) {
    if (rule.regex.test(normalized)) {
      return {
        blocked: true,
        reason: `Blocked suspicious prompt-injection pattern (${rule.name})`,
        matchedPattern: rule.name,
        score: 1.0,
      };
    }
  }

  return { blocked: false, reason: null, matchedPattern: null, score: 0 };
}

/**
 * Multi-layer prompt-injection guard for questions and uploaded documents.
 * When allowCloudGuard is false (local_only mode), never calls Groq Prompt Guard.
 */
async function guardUntrustedInput(
  text,
  { allowCloudGuard = true, threshold = 0.75, failClosedOnCloudError = false } = {}
) {
  const localCheck = scanPromptInjectionLocal(text);
  if (localCheck.blocked) {
    return { ...localCheck, source: 'local_heuristic' };
  }

  if (!allowCloudGuard) {
    return { blocked: false, reason: null, matchedPattern: null, score: 0, source: 'local_only' };
  }

  const normalized = stripZeroWidth(text).trim();
  if (!normalized) {
    return { blocked: false, reason: null, matchedPattern: null, score: 0, source: 'empty' };
  }

  // Sample head + tail so payload injections appended at the end of PDFs are also inspected
  const excerpt =
    normalized.length > 4000
      ? `${normalized.slice(0, 2000)}\n...\n${normalized.slice(-2000)}`
      : normalized;

  const cloudResult = await checkPromptGuard(excerpt, {
    threshold,
    failClosed: failClosedOnCloudError,
  });

  if (cloudResult.isTroll) {
    return {
      blocked: true,
      reason: `Prompt Guard flagged suspicious instruction payload (score=${(cloudResult.score || 0).toFixed(2)})`,
      matchedPattern: 'groq_prompt_guard',
      score: cloudResult.score || 1,
      source: 'cloud_prompt_guard',
    };
  }

  return {
    blocked: false,
    reason: null,
    matchedPattern: null,
    score: cloudResult.score || 0,
    source: 'cloud_prompt_guard',
  };
}

/**
 * Neutralize XML/role tags inside stored documents before wrapping in <notes>...</notes>
 * so historical or user-submitted notes can never spoof prompt boundaries.
 */
function sanitizeCorpusDelimiters(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/<\s*\/?\s*notes\s*>/gi, '[notes-tag]')
    .replace(/<\s*\/?\s*system\s*>/gi, '[system-tag]')
    .replace(/<\|im_(?:start|end)\|>/gi, '[im-tag]');
}

module.exports = {
  redactPii,
  scanPromptInjectionLocal,
  guardUntrustedInput,
  sanitizeCorpusDelimiters,
  stripZeroWidth,
};
