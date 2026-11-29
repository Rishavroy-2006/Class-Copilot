// handlers/noteHandler.js
const pdfParse = require('pdf-parse');
const xlsx = require('xlsx');
const crypto = require('crypto');
const axios = require('axios');
const supabase = require('../../supabaseClient');
const { fastExtractJson, embedText, PrivacyBlockedError } = require('../../llmRouter');
const { safeReplyMarkdown } = require('../safeReply');
const { renderPdfPage, cleanExtractedText } = require('../../textCleaner');
const { invalidateChatCag } = require('../cagCache');
const { redactPii, guardUntrustedInput } = require('../securityGuard');
const { getGroupSettings, hashUploaderId, computeExpiryIso } = require('../groupSettings');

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

async function extractSubjectFromText(text, filename = '', { privacyMode = 'cloud_fallback' } = {}) {
  const fileContext = filename ? `Filename: ${filename}\n` : '';
  const prompt = `Analyze the following text.
1. Determine the specific academic course or subject name (e.g., Data Structures, Operating Systems, Cryptography). Do not use broad category names like "Computer Science" if a specific course name is present.
2. If the text appears to be a list of names, volunteers, or administrative data without a clear academic subject, categorize it based on the filename or label it "General List".
3. Determine if this text is a university exam question paper / past year paper (PYQ). Question papers usually have marks, instructions like "Answer any ten", module names, and numbered questions.

Return only a JSON object in this format: {"subject": "Subject Name", "is_pyq": true, "year": "2023 or unknown"}

Text snippet:
${fileContext}${text.substring(0, 1500)}...`;

  try {
    const result = await fastExtractJson(prompt, { privacyMode });
    return {
      subject: result.subject || 'General',
      is_pyq: !!result.is_pyq,
      year: result.year || 'unknown'
    };
  } catch (error) {
    if (error instanceof PrivacyBlockedError || error?.code === 'PRIVACY_CLOUD_BLOCKED') {
      throw error;
    }
    console.error('[noteHandler] Failed to extract subject:', error);
    return { subject: 'General', is_pyq: false, year: 'unknown' };
  }
}

const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024; // 25 MB limit

async function insertNoteWithPrivacyFallback(row) {
  let res = await supabase.from('notes').insert([row]);
  if (res.error && /(uploader_hash|expires_at)/i.test(res.error.message || '')) {
    const { uploader_hash, expires_at, ...legacyRow } = row;
    res = await supabase.from('notes').insert([legacyRow]);
  }
  return res;
}

async function handleNote(bot, ctx, text, chatId, targetMessage = null) {
  const msg = targetMessage || ctx.message;
  const replyMsgId = ctx.message?.message_id || msg?.message_id;
  let contentToSave = text || '';
  let subject = 'General';
  let isPyq = false;
  let year = 'unknown';
  let filename = '';

  try {
    const settings = await getGroupSettings(chatId);
    const privacyMode = settings.llm_privacy_mode;
    const allowCloudGuard = privacyMode !== 'local_only';

    if (msg?.document) {
      const doc = msg.document;
      filename = doc.file_name || 'Document';
      if (doc.file_size && doc.file_size > MAX_DOCUMENT_BYTES) {
        return safeReplyMarkdown(
          ctx,
          `⚠️ *${filename}* is too large (over 25 MB limit), so I skipped indexing it.`,
          { reply_to_message_id: replyMsgId }
        );
      }
      const buffer = await downloadTelegramFile(bot, doc.file_id);

      if (doc.mime_type === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')) {
        const parsed = await pdfParse(buffer, { pagerender: renderPdfPage });
        const cleanText = cleanExtractedText(parsed.text);
        if (!cleanText) {
          console.log(`[noteHandler] Skipping empty/scanned PDF: ${filename}`);
          return safeReplyMarkdown(ctx, `Couldn't extract readable text from *${filename}* (it may be scanned images), so I didn't save it.`, {
            reply_to_message_id: replyMsgId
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
      } else if (filename.toLowerCase().endsWith('.txt') || filename.toLowerCase().endsWith('.md')) {
        contentToSave = `[Document: ${filename}]\n${cleanExtractedText(buffer.toString('utf-8'))}`;
      } else {
        contentToSave = cleanExtractedText(text || msg.caption || msg.text || '');
      }
    } else {
      contentToSave = cleanExtractedText(text || msg?.text || msg?.caption || '');
    }

    if (!contentToSave || contentToSave.trim().length < 15) return;

    // --- Guardrail 1: Indirect Prompt Injection Scan (BEFORE LLM / Embedding / DB Write) ---
    const injectionCheck = await guardUntrustedInput(contentToSave, {
      allowCloudGuard,
      threshold: 0.75,
    });
    if (injectionCheck.blocked) {
      console.warn(`[noteHandler] Blocked poisoned note/document in ${chatId}: ${injectionCheck.reason}`);
      return safeReplyMarkdown(
        ctx,
        `🛡️ *Blocked unsafe document/note* — detected hidden instruction or prompt-injection text (${injectionCheck.matchedPattern}). Nothing was saved or sent to AI.`,
        { reply_to_message_id: replyMsgId }
      );
    }

    // --- Guardrail 2: Pre-Storage PII Redaction ---
    let redactionCount = 0;
    if (settings.pii_redaction) {
      const redacted = redactPii(contentToSave);
      contentToSave = redacted.sanitizedText;
      redactionCount = redacted.redactionCount;
      if (redactionCount > 0) {
        console.log(`[noteHandler] Redacted ${redactionCount} PII/secret token(s) in ${chatId}`);
      }
    }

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
      return ctx.reply("Already indexed this note 👍", { reply_to_message_id: replyMsgId });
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
          return ctx.reply("Already have a very similar note saved 👍", { reply_to_message_id: replyMsgId });
        }
      }
    }

    // Truncate massive notes to protect DB and LLM context
    const MAX_TEXT_LENGTH = 75000;
    if (contentToSave.length > MAX_TEXT_LENGTH) {
      contentToSave = contentToSave.substring(0, MAX_TEXT_LENGTH) + '\n\n...[Content Truncated due to size limits]';
    }

    if (contentToSave.length > 20) {
      const info = await extractSubjectFromText(contentToSave, filename, { privacyMode });
      subject = info.subject;
      isPyq = info.is_pyq;
      year = info.year;
    }

    if (isPyq) {
      console.log(`[noteHandler] Auto-detected PYQ for ${subject}! Handing off to pyqHandler...`);
      await safeReplyMarkdown(ctx, `Looks like this is a past paper for *${subject}*, saving it with the PYQs 👍`, {
        reply_to_message_id: replyMsgId
      });
      const { processPyqText } = require('./pyqHandler');
      return processPyqText(bot, ctx, subject, year, contentToSave);
    }

    // Embed the note for vector search (honoring privacyMode)
    const embedding = await embedText(`${subject}\n${contentToSave}`, 'document', { privacyMode });
    const uploaderUserId = msg?.from?.id || ctx.from?.id;
    const uploaderHash = hashUploaderId(chatId, uploaderUserId);
    const expiresAt = computeExpiryIso(settings.retention_days);

    const { error } = await insertNoteWithPrivacyFallback({
      chat_id: chatId,
      subject,
      content: contentToSave,
      content_hash: contentHash,
      uploader_hash: uploaderHash,
      expires_at: expiresAt,
      embedding,
    });

    if (error) {
      console.error('[noteHandler] Supabase insert error:', error);
    } else {
      console.log(`[noteHandler] Saved note for subject: ${subject}`);
      invalidateChatCag(chatId);
      const privacyTag = redactionCount > 0 ? ` (redacted ${redactionCount} PII item${redactionCount > 1 ? 's' : ''})` : '';
      await safeReplyMarkdown(ctx, `Saved notes for *${subject}*${privacyTag} 👍`, {
        reply_to_message_id: replyMsgId
      });
    }

  } catch (error) {
    if (error instanceof PrivacyBlockedError || error?.code === 'PRIVACY_CLOUD_BLOCKED') {
      return safeReplyMarkdown(
        ctx,
        '🔒 *Local AI is offline.* Because this group is in *Strict Local Only* mode, I refused to send this document to external cloud APIs. Admin can change mode via `/privacy`.',
        { reply_to_message_id: replyMsgId }
      );
    }
    console.error('[noteHandler] Error handling note:', error);
  }
}

module.exports = { handleNote, downloadTelegramFile };
