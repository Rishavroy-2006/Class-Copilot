// handlers/questionHandler.js
const supabase = require('../../supabaseClient');
const { generateAnswer, generateCagAnswer, embedText, PrivacyBlockedError } = require('../../llmRouter');
const { retrieveRelevantNotes, formatNotesForPrompt, formatTimeAgo } = require('../../ragRetrieval');
const { getOrLoadChatCag, TELEGRAM_CAG_SYSTEM_PROMPT } = require('../cagCache');
const { safeReplyMarkdown } = require('../safeReply');
const { guardUntrustedInput } = require('../securityGuard');
const { getGroupSettings } = require('../groupSettings');

// --- Per-chat rate limiting ---
const ANSWER_COOLDOWN_MS = 10 * 1000; // max 1 answer per chat per 10s
const lastAnsweredAt = new Map();
const inFlightChats = new Set();

function isRateLimited(chatId) {
  const last = lastAnsweredAt.get(chatId) || 0;
  return Date.now() - last < ANSWER_COOLDOWN_MS;
}

function formatChatReply(text) {
  return text
    .trim()
    .replace(/^["']|["']$/g, '')
    // Convert markdown headings (### Title) to bold
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    // Convert markdown **bold** to single *bold*
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    // Convert bullets to clean dashes
    .replace(/^[\t ]*[*•]\s+/gm, '- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function handleQuestion(bot, ctx, text, chatId) {
  // Strip @mention tags so they don't bleed into LLM prompt
  const cleanText = text.replace(/@\w+/g, '').trim();

  if (inFlightChats.has(chatId)) {
    console.log(`[questionHandler] Request already in progress in ${chatId}`);
    return ctx.reply("Still checking the notes for your last question, one sec ⏳", { reply_to_message_id: ctx.message?.message_id });
  }

  if (isRateLimited(chatId)) {
    console.log(`[questionHandler] Rate limited in ${chatId}`);
    return ctx.reply("Wait a few secs, sending too fast 😅", { reply_to_message_id: ctx.message?.message_id });
  }

  inFlightChats.add(chatId);
  try { await ctx.react('👀'); } catch (_) {}
  try { await ctx.replyWithChatAction('typing'); } catch (_) {}

  try {
    const settings = await getGroupSettings(chatId);
    const privacyMode = settings.llm_privacy_mode;
    const allowCloudGuard = privacyMode !== 'local_only';

    // --- Guardrail: Multi-language Prompt Injection Shield ---
    const guard = await guardUntrustedInput(cleanText, { allowCloudGuard, threshold: 0.75 });
    if (guard.blocked) {
      console.log(`[questionHandler] Prompt Guard blocked (${guard.source}, score=${guard.score.toFixed(3)}): "${cleanText}"`);
      lastAnsweredAt.set(chatId, Date.now());
      return ctx.reply("Haha nice try, ask something from class or notes only 😉", { reply_to_message_id: ctx.message?.message_id });
    }

    let rawAnswer = '';
    const tStart = Date.now();

    // Load cached Telegram corpus (CAG primary; falls back to Hybrid RAG only on overflow)
    const cagEntry = await getOrLoadChatCag(chatId);

    if (!cagEntry.overflowed) {
      console.log(
        `[questionHandler] Using Telegram CAG (privacy=${privacyMode}, cacheHit=${cagEntry.cacheHit}, notes=${cagEntry.noteCount}, deadlines=${cagEntry.deadlineCount}, corpusChars=${cagEntry.totalChars})`
      );
      rawAnswer = await generateCagAnswer({
        systemPrompt: TELEGRAM_CAG_SYSTEM_PROMPT,
        cachedCorpus: cagEntry.corpus,
        question: cleanText,
        privacyMode,
      });
      console.log(`[questionHandler] CAG generateCagAnswer returned in ${Date.now() - tStart}ms: "${String(rawAnswer).substring(0, 80)}..." (length: ${rawAnswer?.length})`);
    } else {
      console.warn(
        `[questionHandler] Corpus (${cagEntry.totalChars} chars) exceeds CAG budget; falling back to privacy-aware RAG for ${chatId}`
      );
      let contextText = '';
      try {
        const { data: deadlines } = await supabase
          .from('deadlines')
          .select('description, due_date, original_text, created_at')
          .eq('chat_id', chatId)
          .order('id', { ascending: false })
          .limit(5);

        const byId = new Map();
        const qVec = await embedText(cleanText, 'query', { privacyMode });
        if (qVec) {
          const { data: matched } = await supabase.rpc('match_notes', {
            query_embedding: qVec,
            match_chat_id: chatId,
            match_threshold: 0.25,
            match_count: 8,
          });
          for (const row of matched || []) {
            byId.set(row.id, { ...row, _score: (row.similarity || 0.3) * 10 });
          }
        }

        // Always merge keyword/subject matches across group notes so mixed embedding
        // models (e.g. Ollama + Gemini) never hide relevant subjects or documents
        const keywords = cleanText
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'about', 'tell', 'what', 'when', 'where', 'how', 'details', 'explain'].includes(w));

        const { data: allGroupNotes } = await supabase
          .from('notes')
          .select('id, subject, content, created_at')
          .eq('chat_id', chatId)
          .order('created_at', { ascending: false })
          .limit(30);

        for (const row of allGroupNotes || []) {
          const haySubject = (row.subject || '').toLowerCase();
          const hayBody = (row.content || '').toLowerCase();
          let kwScore = 0;
          for (const kw of keywords) {
            if (haySubject.includes(kw)) kwScore += 5;
            if (hayBody.includes(kw)) kwScore += 2;
          }
          if (kwScore > 0 || byId.size === 0) {
            const prev = byId.get(row.id);
            byId.set(row.id, {
              ...row,
              _score: (prev?._score || 0) + kwScore,
            });
          }
        }

        let notes = Array.from(byId.values())
          .sort((a, b) => (b._score || 0) - (a._score || 0))
          .slice(0, 6);

        if (notes.length === 0 && privacyMode === 'cloud_fallback') {
          notes = await retrieveRelevantNotes(chatId, cleanText);
        }

        if (deadlines && deadlines.length > 0) {
          contextText += '\nStored Group Deadlines/Announcements:\n' +
            deadlines.map(d => `- Announcement (Source: Group Deadline, shared ${formatTimeAgo(d.created_at)}):\n  "${(d.original_text || d.description).substring(0, 1000)}..."`).join('\n\n');
        }

        contextText += formatNotesForPrompt(notes, cleanText);
        console.log(`[questionHandler] Overflow RAG context built: ${deadlines?.length || 0} deadline(s), ${notes?.length || 0} note(s), total chars: ${contextText.length}`);
      } catch (err) {
        console.error('[questionHandler] Error fetching overflow RAG context from Supabase:', err);
      }

      const userPrompt = `<notes>\n${contextText || 'No notes or announcements saved yet.'}\n</notes>\n\nQUESTION:\n${cleanText}`;
      rawAnswer = await generateAnswer(userPrompt, contextText.length, TELEGRAM_CAG_SYSTEM_PROMPT, { privacyMode });
      console.log(`[questionHandler] Overflow RAG generateAnswer returned in ${Date.now() - tStart}ms: "${String(rawAnswer).substring(0, 80)}..." (length: ${rawAnswer?.length})`);
    }

    if (rawAnswer && rawAnswer.trim().length > 0) {
      const formatted = formatChatReply(rawAnswer);
      lastAnsweredAt.set(chatId, Date.now());
      await safeReplyMarkdown(ctx, formatted, {
        reply_to_message_id: ctx.message?.message_id
      });
      try { await ctx.react('👍'); } catch (_) {}
      console.log('[questionHandler] Successfully replied to question.');
    } else {
      console.error('[questionHandler] generateAnswer returned empty/null — LLM output was empty!');
      await ctx.reply("Hmm, couldn't get a good answer right now. Try asking again 🙏", {
        reply_to_message_id: ctx.message?.message_id
      });
    }
  } catch (err) {
    if (err instanceof PrivacyBlockedError || err?.code === 'PRIVACY_CLOUD_BLOCKED') {
      return safeReplyMarkdown(
        ctx,
        '🔒 *Local AI is offline.* Because this group is in *Strict Local Only* mode, I refused to send your question or notes to external cloud APIs. An admin can change mode via `/privacy`.',
        { reply_to_message_id: ctx.message?.message_id }
      );
    }
    console.error('[questionHandler] Failed to answer question:', err);
    await ctx.reply("Couldn't pull that up right now, ask again in a sec.", {
      reply_to_message_id: ctx.message?.message_id
    });
  } finally {
    inFlightChats.delete(chatId);
  }
}

module.exports = { handleQuestion };
