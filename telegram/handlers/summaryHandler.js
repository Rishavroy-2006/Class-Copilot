// handlers/summaryHandler.js
const { generateSummary, PrivacyBlockedError } = require('../../llmRouter');
const { safeReplyMarkdown } = require('../safeReply');
const { redactPii, guardUntrustedInput } = require('../securityGuard');
const { getGroupSettings } = require('../groupSettings');

async function handleSummary(bot, ctx, targetText) {
  try {
    const chatId = String(ctx.chat.id);
    const settings = await getGroupSettings(chatId);
    const privacyMode = settings.llm_privacy_mode;
    const allowCloudGuard = privacyMode !== 'local_only';

    console.log(`[summaryHandler] Generating summary for text length: ${targetText.length}`);

    try { await ctx.react('👀'); } catch (_) {}
    try { await ctx.replyWithChatAction('typing'); } catch (_) {}

    const guard = await guardUntrustedInput(targetText, { allowCloudGuard, threshold: 0.75 });
    if (guard.blocked) {
      return ctx.reply('🛡️ Suspicious prompt-injection content detected in target message — refused to summarize.', {
        reply_to_message_id: ctx.message?.message_id
      });
    }

    const sanitized = settings.pii_redaction ? redactPii(targetText).sanitizedText : targetText;
    const summary = await generateSummary(sanitized, { privacyMode });

    const replyText = `*Summary:*\n\n${summary}`;
    await safeReplyMarkdown(ctx, replyText, {
      reply_to_message_id: ctx.message?.message_id
    });
    try { await ctx.react('👍'); } catch (_) {}

    console.log('[summaryHandler] Summary sent successfully.');
  } catch (err) {
    if (err instanceof PrivacyBlockedError || err?.code === 'PRIVACY_CLOUD_BLOCKED') {
      return safeReplyMarkdown(
        ctx,
        '🔒 *Local AI is offline.* Under *Strict Local Only* mode, summarization refused to use cloud APIs. Admin can change mode via `/privacy`.',
        { reply_to_message_id: ctx.message?.message_id }
      );
    }
    console.error('[summaryHandler] Error handling summary:', err.message);
  }
}

module.exports = { handleSummary };
