const TELEGRAM_MAX_LEN = 4000;

function clipForTelegram(text) {
  if (!text) return '';
  if (text.length <= TELEGRAM_MAX_LEN) return text;
  return text.substring(0, TELEGRAM_MAX_LEN - 20) + '\n\n...(truncated)';
}

/**
 * Replies with Markdown formatting and automatically falls back to plain text
 * if Telegram rejects unmatched entities (e.g., underscores in filenames/notes).
 */
async function safeReplyMarkdown(ctx, text, options = {}) {
  const payload = clipForTelegram(text);
  try {
    return await ctx.reply(payload, { parse_mode: 'Markdown', ...options });
  } catch (err) {
    if (/can't parse entities|parse/i.test(err?.message || '')) {
      const { parse_mode, ...plainOptions } = options;
      return await ctx.reply(payload, plainOptions);
    }
    throw err;
  }
}

/**
 * Sends a message via bot.api with Markdown and plain-text fallback.
 */
async function safeSendMarkdown(bot, chatId, text, options = {}) {
  const payload = clipForTelegram(text);
  try {
    return await bot.api.sendMessage(chatId, payload, { parse_mode: 'Markdown', ...options });
  } catch (err) {
    if (/can't parse entities|parse/i.test(err?.message || '')) {
      const { parse_mode, ...plainOptions } = options;
      return await bot.api.sendMessage(chatId, payload, plainOptions);
    }
    throw err;
  }
}

module.exports = { safeReplyMarkdown, safeSendMarkdown };
