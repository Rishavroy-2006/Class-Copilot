// handlers/summaryHandler.js
const { generateSummary } = require('../../llmRouter');
const { safeReplyMarkdown } = require('../safeReply');

async function handleSummary(bot, ctx, targetText) {
  try {
    console.log(`[summaryHandler] Generating summary for text length: ${targetText.length}`);

    try { await ctx.react('👀'); } catch (_) {}
    try { await ctx.replyWithChatAction('typing'); } catch (_) {}

    const summary = await generateSummary(targetText);

    const replyText = `*Summary:*\n\n${summary}`;
    await safeReplyMarkdown(ctx, replyText, {
      reply_to_message_id: ctx.message?.message_id
    });
    try { await ctx.react('👍'); } catch (_) {}

    console.log('[summaryHandler] Summary sent successfully.');
  } catch (err) {
    console.error('[summaryHandler] Error handling summary:', err.message);
  }
}

module.exports = { handleSummary };
