const { generateSummary } = require('../../llmRouter');

/**
 * Handle a "summarize this" command
 */
async function handleSummary(sock, msg, quotedText, chatId) {
  try {
    console.log(`[summaryHandler] Generating summary for text length: ${quotedText.length}`);
    
    // React and show typing indicator while summarizing
    await sock.sendMessage(chatId, { react: { text: "⏳", key: msg.key } });
    try { await sock.sendPresenceUpdate('composing', chatId); } catch {}

    // Generate summary
    const summary = await generateSummary(quotedText);

    // Send summary back as a reply
    const replyText = `*Summary:*\n\n${summary}`;
    await sock.sendMessage(chatId, { text: replyText }, { quoted: msg });
    await sock.sendMessage(chatId, { react: { text: "✅", key: msg.key } });
    try { await sock.sendPresenceUpdate('paused', chatId); } catch {}

    console.log('[summaryHandler] Summary sent successfully.');
  } catch (err) {
    console.error('[summaryHandler] Error handling summary:', err.message);
  }
}

module.exports = { handleSummary };
