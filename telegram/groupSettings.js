const crypto = require('crypto');
const supabase = require('../supabaseClient');

const VALID_LLM_PRIVACY_MODES = ['cloud_only', 'cloud_fallback', 'local_only'];
const VALID_CAPTURE_MODES = ['privacy_strict', 'auto_capture'];

const DEFAULT_LLM_PRIVACY_MODE = VALID_LLM_PRIVACY_MODES.includes(process.env.DEFAULT_TELEGRAM_PRIVACY_MODE)
  ? process.env.DEFAULT_TELEGRAM_PRIVACY_MODE
  : 'cloud_only';

const DEFAULT_CAPTURE_MODE = VALID_CAPTURE_MODES.includes(process.env.DEFAULT_TELEGRAM_CAPTURE_MODE)
  ? process.env.DEFAULT_TELEGRAM_CAPTURE_MODE
  : 'privacy_strict';

const DEFAULT_RETENTION_DAYS = Math.min(
  365,
  Math.max(1, parseInt(process.env.DEFAULT_RETENTION_DAYS || '120', 10) || 120)
);

const SETTINGS_TTL_MS = 60 * 1000;
const settingsCache = new Map(); // chatId -> { settings, loadedAt }
let missingTableWarned = false;

function getDefaultGroupSettings(chatId) {
  return {
    chat_id: String(chatId),
    llm_privacy_mode: DEFAULT_LLM_PRIVACY_MODE,
    capture_mode: DEFAULT_CAPTURE_MODE,
    pii_redaction: true,
    retention_days: DEFAULT_RETENTION_DAYS,
  };
}

function normalizeGroupSettings(chatId, row = {}) {
  const defaults = getDefaultGroupSettings(chatId);
  return {
    chat_id: String(chatId),
    llm_privacy_mode: VALID_LLM_PRIVACY_MODES.includes(row.llm_privacy_mode)
      ? row.llm_privacy_mode
      : defaults.llm_privacy_mode,
    capture_mode: VALID_CAPTURE_MODES.includes(row.capture_mode)
      ? row.capture_mode
      : defaults.capture_mode,
    pii_redaction: typeof row.pii_redaction === 'boolean' ? row.pii_redaction : defaults.pii_redaction,
    retention_days:
      Number.isInteger(row.retention_days) && row.retention_days >= 1 && row.retention_days <= 365
        ? row.retention_days
        : defaults.retention_days,
  };
}

function isMissingGroupSettingsTable(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    /group_settings/i.test(msg) && /schema cache|does not exist/i.test(msg)
  );
}

/**
 * Derive a salted one-way hash of (chatId, userId) so uploader self-erasure (/forget_mine)
 * works without storing raw Telegram user IDs in the database.
 */
function hashUploaderId(chatId, userId) {
  if (!chatId || !userId) return null;
  const secret =
    process.env.UPLOADER_HASH_SALT ||
    process.env.TELEGRAM_BOT_TOKEN ||
    process.env.SUPABASE_KEY ||
    'class-copilot-uploader-salt';
  return crypto
    .createHmac('sha256', secret)
    .update(`${String(chatId)}:${String(userId)}`)
    .digest('hex');
}

function computeExpiryIso(retentionDays = DEFAULT_RETENTION_DAYS) {
  const days = Math.min(365, Math.max(1, Number(retentionDays) || DEFAULT_RETENTION_DAYS));
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function getGroupSettings(chatId, { bypassCache = false } = {}) {
  const key = String(chatId);
  const cached = settingsCache.get(key);
  if (!bypassCache && cached && Date.now() - cached.loadedAt < SETTINGS_TTL_MS) {
    return cached.settings;
  }

  const fallback = cached?.settings || getDefaultGroupSettings(key);

  try {
    const { data, error } = await supabase
      .from('group_settings')
      .select('chat_id, llm_privacy_mode, capture_mode, pii_redaction, retention_days')
      .eq('chat_id', key)
      .maybeSingle();

    if (error) {
      if (isMissingGroupSettingsTable(error)) {
        if (!missingTableWarned) {
          missingTableWarned = true;
          console.warn('[groupSettings] public.group_settings table not migrated yet; using in-memory defaults.');
        }
        settingsCache.set(key, { settings: fallback, loadedAt: Date.now() });
        return fallback;
      }
      throw error;
    }

    const normalized = data ? normalizeGroupSettings(key, data) : getDefaultGroupSettings(key);
    settingsCache.set(key, { settings: normalized, loadedAt: Date.now() });
    return normalized;
  } catch (err) {
    console.warn('[groupSettings] Failed loading settings from Supabase, using fallback:', err.message);
    settingsCache.set(key, { settings: fallback, loadedAt: Date.now() });
    return fallback;
  }
}

async function updateGroupSettings(chatId, patch = {}, updatedByUserId = null) {
  const key = String(chatId);
  const current = await getGroupSettings(key);
  const next = normalizeGroupSettings(key, { ...current, ...patch });

  // Update in-memory cache immediately so UX is instantaneous even before/without SQL migration
  settingsCache.set(key, { settings: next, loadedAt: Date.now() });

  try {
    const payload = {
      ...next,
      updated_by_hash: updatedByUserId ? hashUploaderId(key, updatedByUserId) : null,
      updated_at: new Date().toISOString(),
    };
    const { error } = await supabase
      .from('group_settings')
      .upsert(payload, { onConflict: 'chat_id' });

    if (error) {
      if (isMissingGroupSettingsTable(error)) {
        if (!missingTableWarned) {
          missingTableWarned = true;
          console.warn('[groupSettings] public.group_settings table not migrated yet; settings persisted in memory only.');
        }
        return { settings: next, persisted: false };
      }
      throw error;
    }

    return { settings: next, persisted: true };
  } catch (err) {
    console.warn('[groupSettings] Failed persisting settings:', err.message);
    return { settings: next, persisted: false };
  }
}

function clearGroupSettingsCache(chatId) {
  if (chatId) settingsCache.delete(String(chatId));
  else settingsCache.clear();
}

module.exports = {
  VALID_LLM_PRIVACY_MODES,
  VALID_CAPTURE_MODES,
  DEFAULT_LLM_PRIVACY_MODE,
  DEFAULT_CAPTURE_MODE,
  getDefaultGroupSettings,
  getGroupSettings,
  updateGroupSettings,
  clearGroupSettingsCache,
  hashUploaderId,
  computeExpiryIso,
};
