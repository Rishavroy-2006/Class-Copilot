// handlers/summaryHandler.js
const { generateSummary } = require('../../llmRouter');

async function handleSummary(bot, ctx, targetText) {
  try {
    console.log(`[summaryHandler] Generating summary for text length: ${targetText.length}`);

    try { await ctx.react('ðŸ“'); } catch (_) {}

    const summary = await generateSummary(targetText);

    const replyText = `*Summary:*\n\n${summary}`;
    await ctx.reply(replyText, {
      parse_mode: 'Markdown',
      reply_to_message_id: ctx.message?.message_id
    });

    console.log('[summaryHandler] Summary sent successfully.');
  } catch (err) {
    console.error('[summaryHandler] Error handling summary:', err.message);
  }
}

module.exports = { handleSummary };
