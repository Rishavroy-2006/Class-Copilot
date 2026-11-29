// handlers/pyqHandler.js
const pdfParse = require('pdf-parse');
const supabase = require('../../supabaseClient');
const { fastExtractJson, generatePredictionJson, PrivacyBlockedError } = require('../../llmRouter');
const { safeReplyMarkdown } = require('../safeReply');
const { renderPdfPage, cleanExtractedText } = require('../../textCleaner');
const { redactPii, guardUntrustedInput, sanitizeCorpusDelimiters } = require('../securityGuard');
const { getGroupSettings } = require('../groupSettings');

async function handlePyq(bot, ctx, text) {
  const msg = ctx.message;
  const chatId = String(ctx.chat.id);
  const doc = msg.document;
  const settings = await getGroupSettings(chatId);
  const privacyMode = settings.llm_privacy_mode;
  const allowCloudGuard = privacyMode !== 'local_only';

  // SCENARIO 1: Uploading a PYQ document explicitly
  if (doc) {
    const filename = doc.file_name || 'document.pdf';
    if (doc.mime_type !== 'application/pdf' && !filename.endsWith('.pdf')) {
      await ctx.reply("Send past papers as a PDF — only PDFs work for PYQs right now.", {
        reply_to_message_id: msg?.message_id
      });
      return;
    }

    const { downloadTelegramFile } = require('./noteHandler');
    const buffer = await downloadTelegramFile(bot, doc.file_id);
    let rawText = '';
    try {
      const pdfData = await pdfParse(buffer, { pagerender: renderPdfPage });
      rawText = cleanExtractedText(pdfData.text);
      if (!rawText) {
        await ctx.reply("Couldn't read text from that PDF — might be a scanned image.", {
          reply_to_message_id: msg?.message_id
        });
        return;
      }
    } catch (err) {
      console.error('[pyqHandler] Failed to parse PDF:', err);
      await ctx.reply("Couldn't read text from that PDF — might be a scanned image.", {
        reply_to_message_id: msg?.message_id
      });
      return;
    }

    const guard = await guardUntrustedInput(rawText, { allowCloudGuard, threshold: 0.75 });
    if (guard.blocked) {
      await ctx.reply(`🛡️ Blocked suspicious prompt-injection text in past paper (${guard.matchedPattern}).`, {
        reply_to_message_id: msg?.message_id
      });
      return;
    }
    if (settings.pii_redaction) {
      rawText = redactPii(rawText).sanitizedText;
    }

    // Extract subject
    const promptForSubject = `Extract the specific academic course or subject name from this text. Ignore 'PYQ' or commands.
Filename: ${filename}
Caption: "${text}"
Text: "${rawText.substring(0, 1500)}"
Return JSON in format: {"subject": "Subject Name", "year": "2023 or unknown"}`;

    let subjectInfo = { subject: 'Unknown', year: 'unknown' };
    try {
      subjectInfo = await fastExtractJson(promptForSubject, { privacyMode });
    } catch (e) {
      if (e instanceof PrivacyBlockedError || e?.code === 'PRIVACY_CLOUD_BLOCKED') {
        return safeReplyMarkdown(
          ctx,
          '🔒 *Local AI is offline.* Under *Strict Local Only* mode, PYQ analysis refused to use cloud APIs. Admin can change mode via `/privacy`.',
          { reply_to_message_id: msg?.message_id }
        );
      }
      console.error('[pyqHandler] Failed to extract subject:', e);
    }

    const subject = subjectInfo.subject || 'Unknown';
    const year = subjectInfo.year || 'unknown';

    await safeReplyMarkdown(ctx, `Checking that *${subject}* paper...`, {
      reply_to_message_id: msg?.message_id
    });

    await processPyqText(bot, ctx, subject, year, rawText);
    return;
  }

  // SCENARIO 2: Asking for a Prediction (No document attached)
  try { await ctx.react('👀'); } catch (_) {}
  try { await ctx.replyWithChatAction('typing'); } catch (_) {}
  const clean = text
    .replace(/^\/predict(?:@\w+)?/i, '')
    .replace(/@\w+/g, '')
    .replace(/\bpredict\b/gi, '')
    .trim();

  let subject = clean || 'Unknown';
  if (!clean || clean.length < 2) {
    // List saved PYQ subjects in this group with clickable inline buttons
    const { data: savedPapers } = await supabase
      .from('past_papers')
      .select('id, subject')
      .eq('chat_id', chatId)
      .order('id', { ascending: true });

    if (!savedPapers || savedPapers.length === 0) {
      return safeReplyMarkdown(
        ctx,
        'No past papers saved for this group yet.\n\nUpload 2+ past paper PDFs using `/save` (or `/predict` in the PDF caption), then tap `/predict` to choose a subject.',
        { reply_to_message_id: msg?.message_id }
      );
    }

    const grouped = new Map();
    for (const p of savedPapers) {
      const key = (p.subject || 'Unknown').trim().toLowerCase();
      if (!grouped.has(key)) {
        grouped.set(key, { subject: p.subject, count: 0, minId: p.id });
      }
      grouped.get(key).count += 1;
    }

    const entries = Array.from(grouped.values());
    if (entries.length === 1 && entries[0].count >= 2) {
      subject = entries[0].subject;
    } else {
      let listMsg = '📚 *Choose a Subject for Exam Predictions:*\n\n';
      const keyboardRows = [];
      for (const info of entries) {
        const ready = info.count >= 2;
        listMsg += `• *${info.subject}* — ${info.count} paper(s)${ready ? ' ✅' : ' _(need 1 more)_'}\n`;
        keyboardRows.push([
          {
            text: `${ready ? '🔮' : '📄'} ${info.subject} (${info.count} paper${info.count === 1 ? '' : 's'})`,
            callback_data: `pred_pick:${info.minId}`,
          },
        ]);
      }
      listMsg += '\n_Tap a subject button below or run `/predict <subject>`._';
      return safeReplyMarkdown(ctx, listMsg, {
        reply_to_message_id: msg?.message_id,
        reply_markup: { inline_keyboard: keyboardRows },
      });
    }
  }

  await runPredictionForSubject(bot, ctx, chatId, subject, { privacyMode });
}

async function handlePyqSubjectCallback(bot, ctx, paperId) {
  const chatId = String(ctx.chat.id);
  const { data: paper, error } = await supabase
    .from('past_papers')
    .select('subject, chat_id')
    .eq('id', paperId)
    .maybeSingle();

  if (error || !paper || String(paper.chat_id) !== chatId) {
    await ctx.answerCallbackQuery({ text: 'Subject not found for this group.', show_alert: true });
    return;
  }

  const settings = await getGroupSettings(chatId);
  await ctx.answerCallbackQuery({ text: `Checking ${paper.subject}...` });
  await runPredictionForSubject(bot, ctx, chatId, paper.subject, {
    privacyMode: settings.llm_privacy_mode,
  });
}

async function processPyqText(bot, ctx, subject, year, rawText) {
  const chatId = String(ctx.chat.id);
  const msg = ctx.message;

  const { error: insertErr } = await supabase
    .from('past_papers')
    .insert([{ chat_id: chatId, subject, year, raw_text: rawText }]);

  if (insertErr) {
    console.error('[pyqHandler] Failed to save paper:', insertErr);
    await ctx.reply("Couldn't save that paper right now, try again in a bit.", {
      reply_to_message_id: msg?.message_id
    });
    return;
  }

  const { data: allPapers } = await supabase
    .from('past_papers')
    .select('id')
    .eq('chat_id', chatId)
    .ilike('subject', subject);

  const count = allPapers ? allPapers.length : 1;

  await safeReplyMarkdown(ctx, `Saved the *${subject}* paper (${count} total). Send \`/predict ${subject}\` whenever you want the important topics.`, {
    reply_to_message_id: msg?.message_id
  });
}

async function runPredictionForSubject(bot, ctx, chatId, subject, { privacyMode = 'cloud_fallback' } = {}) {
  const replyToMsgId = ctx.message?.message_id || ctx.callbackQuery?.message?.message_id;
  let { data: allPapers, error: fetchErr } = await supabase
    .from('past_papers')
    .select('raw_text, year, subject')
    .eq('chat_id', chatId)
    .ilike('subject', subject);

  if (!fetchErr && (!allPapers || allPapers.length === 0)) {
    const fuzzy = await supabase
      .from('past_papers')
      .select('raw_text, year, subject')
      .eq('chat_id', chatId)
      .ilike('subject', `%${subject}%`);
    allPapers = fuzzy.data;
    fetchErr = fuzzy.error;
  }

  const resolvedSubject = allPapers?.[0]?.subject || subject;

  if (fetchErr || !allPapers || allPapers.length === 0) {
    await safeReplyMarkdown(ctx, `No past papers saved for *${subject}* yet.`, {
      reply_to_message_id: replyToMsgId
    });
    return;
  }

  if (allPapers.length < 2) {
    await safeReplyMarkdown(ctx, `Only have 1 paper for *${resolvedSubject}* so far — need at least 2 to spot repeat topics.`, {
      reply_to_message_id: replyToMsgId
    });
    return;
  }

  await safeReplyMarkdown(ctx, `Checking the ${allPapers.length} *${resolvedSubject}* papers for repeat topics...`, {
    reply_to_message_id: replyToMsgId
  });

  const concatenatedText = allPapers
    .map(p => `---PAPER (${p.year})---\n${sanitizeCorpusDelimiters(p.raw_text)}`)
    .join('\n\n');
  const contextLength = concatenatedText.length;

  const predictPrompt = `You are an expert exam predictor analyzing past year university exam papers.
Find patterns and predict the highest probability topics that are likely to appear in the next exam based on the frequency in past papers.
  
PAST PAPERS TEXT:
${concatenatedText.substring(0, 50000)}

Return a valid JSON object in the following format exactly:
{
  "high_probability_topics": [
    {
      "topic": "The exact topic name",
      "appears_in_papers": Number (how many times it appeared),
      "confidence": "High/Medium",
      "example_question": "A typical question asked about this topic"
    }
  ],
  "notes": "A short 1-2 sentence overall advice based on the trends"
}
`;

  try {
    const predictionObj = await generatePredictionJson(predictPrompt, contextLength, { privacyMode });

    await supabase.from('predictions').delete().eq('chat_id', chatId).ilike('subject', resolvedSubject);
    await supabase.from('predictions').insert([{
      chat_id: chatId,
      subject: resolvedSubject,
      predicted_topics: predictionObj.high_probability_topics || [],
      papers_analyzed: allPapers.length
    }]);

    let replyText = `From the ${allPapers.length} *${resolvedSubject}* papers, these topics come up most often:\n\n`;

    if (predictionObj.high_probability_topics && predictionObj.high_probability_topics.length > 0) {
      predictionObj.high_probability_topics.slice(0, 5).forEach((t, i) => {
        replyText += `${i + 1}. *${t.topic}* (${t.confidence}, ${t.appears_in_papers}x)\n`;
        replyText += `- e.g. _${t.example_question}_\n\n`;
      });
    } else {
      replyText += `Didn't spot clear repeat topics across these.\n\n`;
    }

    if (predictionObj.notes) {
      replyText += `*Tip:* ${predictionObj.notes}`;
    }

    await safeReplyMarkdown(ctx, replyText.trim(), {
      reply_to_message_id: ctx.message?.message_id
    });
  } catch (err) {
    if (err instanceof PrivacyBlockedError || err?.code === 'PRIVACY_CLOUD_BLOCKED') {
      return safeReplyMarkdown(
        ctx,
        '🔒 *Local AI is offline.* Under *Strict Local Only* mode, PYQ prediction refused to use cloud APIs. Admin can change mode via `/privacy`.',
        { reply_to_message_id: ctx.message?.message_id }
      );
    }
    console.error('[pyqHandler] LLM Prediction failed:', err);
    await ctx.reply("Couldn't finish checking those papers right now, try again in a bit.", {
      reply_to_message_id: ctx.message?.message_id
    });
  }
}

module.exports = { handlePyq, processPyqText, handlePyqSubjectCallback };
