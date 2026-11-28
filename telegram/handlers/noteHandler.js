// handlers/noteHandler.js
const pdfParse = require('pdf-parse');
const xlsx = require('xlsx');
const crypto = require('crypto');
const axios = require('axios');
const supabase = require('../../supabaseClient');
const { fastExtractJson, embedText } = require('../../llmRouter');
const { safeReplyMarkdown } = require('../safeReply');
const { renderPdfPage, cleanExtractedText } = require('../../textCleaner');
const { invalidateChatCag } = require('../cagCache');

const JACCARD_THRESHOLD = 0.85; // notes with >85% word overlap are considered duplicates

function tokenizeText(str) {
  return new Set(str.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean));
}

function jaccardSimilaritySets(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1;
  const intersection = new Set([...setA].filter(w => setB.has(w)));
  const union = new Set([...setA, ...setB]);
  return intersection.size / union.size;
}

async function downloadTelegramFile(bot, fileId) {
  const file = await bot.api.getFile(fileId);
  const url = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
  const resp = await axios.get(url, { responseType: 'arraybuffer' });
  return Buffer.from(resp.data);
}

async function extractSubjectFromText(text, filename = '') {
  const fileContext = filename ? `Filename: ${filename}\n` : '';
  const prompt = `Analyze the following text.
1. Determine the specific academic course or subject name (e.g., Data Structures, Operating Systems, Cryptography). Do not use broad category names like "Computer Science" if a specific course name is present.
2. If the text appears to be a list of names, volunteers, or administrative data without a clear academic subject, categorize it based on the filename or label it "General List".
3. Determine if this text is a university exam question paper / past year paper (PYQ). Question papers usually have marks, instructions like "Answer any ten", module names, and numbered questions.

Return only a JSON object in this format: {"subject": "Subject Name", "is_pyq": true, "year": "2023 or unknown"}

Text snippet:
${fileContext}${text.substring(0, 1500)}...`;

  try {
    const result = await fastExtractJson(prompt);
    return {
      subject: result.subject || 'General',
      is_pyq: !!result.is_pyq,
      year: result.year || 'unknown'
    };
  } catch (error) {
    console.error('[noteHandler] Failed to extract subject:', error);
    return { subject: 'General', is_pyq: false, year: 'unknown' };
  }
}

async function handleNote(bot, ctx, text, chatId) {
  const msg = ctx.message;
  let contentToSave = text || '';
  let subject = 'General';
  let isPyq = false;
  let year = 'unknown';
  let filename = '';

  try {
    if (msg.document) {
      const doc = msg.document;
      filename = doc.file_name || 'Document';
      const buffer = await downloadTelegramFile(bot, doc.file_id);

      if (doc.mime_type === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')) {
        const parsed = await pdfParse(buffer, { pagerender: renderPdfPage });
        const cleanText = cleanExtractedText(parsed.text);
        if (!cleanText) {
          console.log(`[noteHandler] Skipping empty/scanned PDF: ${filename}`);
          return safeReplyMarkdown(ctx, `Couldn't extract readable text from *${filename}* (it may be scanned images), so I didn't save it.`, {
            reply_to_message_id: msg?.message_id
          });
        }
        contentToSave = `[Document: ${filename}]\n${cleanText}`;
      } else if (filename.toLowerCase().endsWith('.xlsx') || filename.toLowerCase().endsWith('.xls') || filename.toLowerCase().endsWith('.csv')) {
        const wb = xlsx.read(buffer, { type: 'buffer' });
        let sheets = [];
        wb.SheetNames.forEach((n) => {
          const csv = cleanExtractedText(xlsx.utils.sheet_to_csv(wb.Sheets[n]), { stripLongTokens: false });
          if (csv) sheets.push(`--- ${n} ---\n${csv}`);
        });
        if (sheets.length === 0) {
          console.log(`[noteHandler] Skipping empty spreadsheet: ${filename}`);
          return;
        }
        contentToSave = `[Spreadsheet: ${filename}]\n` + sheets.join('\n\n');
      } else {
        contentToSave = cleanExtractedText(text || '');
      }
    } else {
      contentToSave = cleanExtractedText(text || '');
    }

    if (!contentToSave || contentToSave.trim().length < 15) return;

    // --- Deduplication: Exact SHA-256 match ---
    const contentHash = crypto.createHash('sha256').update(contentToSave.trim()).digest('hex');
    const { data: existingNote } = await supabase
      .from('notes')
      .select('id')
      .eq('chat_id', chatId)
      .eq('content_hash', contentHash)
      .maybeSingle();

    if (existingNote) {
      console.log('[noteHandler] Duplicate note detected (exact match) — skipping save.');
      return ctx.reply("Already indexed this note 👍", { reply_to_message_id: msg?.message_id });
    }

    // --- Fuzzy Deduplication: Jaccard similarity ---
    const { data: recentNotes } = await supabase
      .from('notes')
      .select('content')
      .eq('chat_id', chatId)
      .order('created_at', { ascending: false })
      .limit(20);

    if (recentNotes) {
      const setA = tokenizeText(contentToSave);
      for (const note of recentNotes) {
        const setB = tokenizeText(note.content);
        const score = jaccardSimilaritySets(setA, setB);
        if (score >= JACCARD_THRESHOLD) {
          console.log(`[noteHandler] Near-duplicate note detected (Jaccard: ${score.toFixed(2)}) — skipping save.`);
          return ctx.reply("Already have a very similar note saved 👍", { reply_to_message_id: msg?.message_id });
        }
      }
    }

    // Truncate massive notes to protect DB and LLM context
    const MAX_TEXT_LENGTH = 75000;
    if (contentToSave.length > MAX_TEXT_LENGTH) {
      contentToSave = contentToSave.substring(0, MAX_TEXT_LENGTH) + '\n\n...[Content Truncated due to size limits]';
    }

    if (contentToSave.length > 20) {
      const info = await extractSubjectFromText(contentToSave, filename);
      subject = info.subject;
      isPyq = info.is_pyq;
      year = info.year;
    }

    if (isPyq) {
      console.log(`[noteHandler] Auto-detected PYQ for ${subject}! Handing off to pyqHandler...`);
      await safeReplyMarkdown(ctx, `Looks like this is a past paper for *${subject}*, saving it with the PYQs 👍`, {
        reply_to_message_id: msg?.message_id
      });
      const { processPyqText } = require('./pyqHandler');
      return processPyqText(bot, ctx, subject, year, contentToSave);
    }

    // Embed the note for vector search
    const embedding = await embedText(`${subject}\n${contentToSave}`);

    // Save to Supabase
    const { error } = await supabase
      .from('notes')
      .insert([
        { chat_id: chatId, subject: subject, content: contentToSave, content_hash: contentHash, embedding: embedding }
      ]);

    if (error) {
      console.error('[noteHandler] Supabase insert error:', error);
    } else {
      console.log(`[noteHandler] Saved note for subject: ${subject}`);
      invalidateChatCag(chatId);
      await safeReplyMarkdown(ctx, `Saved notes for *${subject}* 👍`, {
        reply_to_message_id: msg?.message_id
      });
    }

  } catch (error) {
    console.error('[noteHandler] Error handling note:', error);
  }
}

module.exports = { handleNote, downloadTelegramFile };
