// handlers/pyqHandler.js
const pdfParse = require('pdf-parse');
const supabase = require('../../supabaseClient');
const { fastExtractJson, generatePredictionJson } = require('../../llmRouter');

async function customPageRender(pageData) {
  const render_options = {
    normalizeWhitespace: false,
    disableCombineTextItems: false
  };
  const textContent = await pageData.getTextContent(render_options);
  let lastY, text = '';
  for (const item of textContent.items) {
    if (lastY == item.transform[5] || !lastY) {
      text += item.str + ' ';
    } else {
      text += '\n' + item.str + ' ';
    }
    lastY = item.transform[5];
  }
  return text;
}

async function handlePyq(bot, ctx, text) {
  const msg = ctx.message;
  const chatId = String(ctx.chat.id);
  const doc = msg.document;

  // SCENARIO 1: Uploading a PYQ document explicitly
  if (doc) {
    const filename = doc.file_name || 'document.pdf';
    if (doc.mime_type !== 'application/pdf' && !filename.endsWith('.pdf')) {
      await ctx.reply("Send past papers as a PDF â€” only PDFs work for PYQs right now.", {
        reply_to_message_id: msg?.message_id
      });
      return;
    }

    const { downloadTelegramFile } = require('./noteHandler');
    const buffer = await downloadTelegramFile(bot, doc.file_id);
    let rawText = '';
    try {
      const pdfData = await pdfParse(buffer, { pagerender: customPageRender });
      rawText = pdfData.text.replace(/\S{50,}/g, '').trim();
    } catch (err) {
      console.error('[pyqHandler] Failed to parse PDF:', err);
      await ctx.reply("Couldn't read text from that PDF â€” might be a scanned image.", {
        reply_to_message_id: msg?.message_id
      });
      return;
    }

    // Extract subject
    const promptForSubject = `Extract the specific academic course or subject name from this text. Ignore 'PYQ' or commands.
Filename: ${filename}
Caption: "${text}"
Text: "${rawText.substring(0, 1500)}"
Return JSON in format: {"subject": "Subject Name", "year": "2023 or unknown"}`;

    let subjectInfo = { subject: 'Unknown', year: 'unknown' };
    try {
      subjectInfo = await fastExtractJson(promptForSubject);
    } catch (e) {
      console.error('[pyqHandler] Failed to extract subject:', e);
    }

    const subject = subjectInfo.subject || 'Unknown';
    const year = subjectInfo.year || 'unknown';

    await ctx.reply(`Checking that *${subject}* paper...`, {
      parse_mode: 'Markdown',
      reply_to_message_id: msg?.message_id
    });

    await processPyqText(bot, ctx, subject, year, rawText);
    return;
  }

  // SCENARIO 2: Asking for a Prediction (No document attached)
  const clean = text.replace(/^\/predict/i, '').replace(/predict/i, '').trim();
  const promptForSubject = `The user is asking for exam predictions or probable questions. Extract the specific academic course or subject name they want a prediction for. If not mentioned, return "Unknown".
Text: "${clean || text}"
Return JSON in format: {"subject": "Subject Name"}`;

  let subject = clean || 'Unknown';
  if (!clean || clean.length < 2) {
    try {
      const res = await fastExtractJson(promptForSubject);
      if (res.subject) subject = res.subject;
    } catch (e) {}
  }

  if (subject === 'Unknown') {
    await ctx.reply(`Which subject? Try something like "/predict Data Structures"`, {
      reply_to_message_id: msg?.message_id
    });
    return;
  }

  await runPredictionForSubject(bot, ctx, chatId, subject);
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

  await ctx.reply(`Saved the *${subject}* paper (${count} total). Send \`/predict ${subject}\` whenever you want the important topics.`, {
    parse_mode: 'Markdown',
    reply_to_message_id: msg?.message_id
  });
}

async function runPredictionForSubject(bot, ctx, chatId, subject) {
  const { data: allPapers, error: fetchErr } = await supabase
    .from('past_papers')
    .select('raw_text, year')
    .eq('chat_id', chatId)
    .ilike('subject', subject);

  if (fetchErr || !allPapers || allPapers.length === 0) {
    await ctx.reply(`No past papers saved for *${subject}* yet.`, {
      reply_to_message_id: ctx.message?.message_id
    });
    return;
  }

  if (allPapers.length < 2) {
    await ctx.reply(`Only have 1 paper for *${subject}* so far â€” need at least 2 to spot repeat topics.`, {
      reply_to_message_id: ctx.message?.message_id
    });
    return;
  }

  await ctx.reply(`Checking the ${allPapers.length} *${subject}* papers for repeat topics...`, {
    parse_mode: 'Markdown',
    reply_to_message_id: ctx.message?.message_id
  });

  const concatenatedText = allPapers.map(p => `---PAPER (${p.year})---\n${p.raw_text}`).join('\n\n');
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
    const predictionObj = await generatePredictionJson(predictPrompt, contextLength);

    await supabase.from('predictions').delete().eq('chat_id', chatId).ilike('subject', subject);
    await supabase.from('predictions').insert([{
      chat_id: chatId,
      subject: subject,
      predicted_topics: predictionObj.high_probability_topics || [],
      papers_analyzed: allPapers.length
    }]);

    let replyText = `From the ${allPapers.length} *${subject}* papers, these topics come up most often:\n\n`;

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

    await ctx.reply(replyText.trim(), {
      parse_mode: 'Markdown',
      reply_to_message_id: ctx.message?.message_id
    });
  } catch (err) {
    console.error('[pyqHandler] LLM Prediction failed:', err);
    await ctx.reply("Couldn't finish checking those papers right now, try again in a bit.", {
      reply_to_message_id: ctx.message?.message_id
    });
  }
}

module.exports = { handlePyq, processPyqText };
