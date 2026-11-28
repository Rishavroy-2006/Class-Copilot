// handlers/questionHandler.js
const supabase = require('../../supabaseClient');
const { checkPromptGuard, generateAnswer, generateCagAnswer } = require('../../llmRouter');
const { retrieveRelevantNotes, formatNotesForPrompt, formatTimeAgo } = require('../../ragRetrieval');
const { getOrLoadChatCag, TELEGRAM_CAG_SYSTEM_PROMPT } = require('../cagCache');
const { safeReplyMarkdown } = require('../safeReply');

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
    // --- Troll Shield ---
    const { isTroll, score } = await checkPromptGuard(cleanText);
    if (isTroll) {
      console.log(`[questionHandler] Troll Shield (Score: ${score.toFixed(3)}) activated: "${cleanText}"`);
      lastAnsweredAt.set(chatId, Date.now());
      return ctx.reply("Haha nice try, ask something from class or notes only 😉", { reply_to_message_id: ctx.message?.message_id });
    }

    let rawAnswer = '';
    const tStart = Date.now();

    // Load cached Telegram corpus (CAG primary; falls back to Hybrid RAG only on overflow)
    const cagEntry = await getOrLoadChatCag(chatId);

    if (!cagEntry.overflowed) {
      console.log(
        `[questionHandler] Using Telegram CAG (cacheHit=${cagEntry.cacheHit}, notes=${cagEntry.noteCount}, deadlines=${cagEntry.deadlineCount}, corpusChars=${cagEntry.totalChars})`
      );
      rawAnswer = await generateCagAnswer({
        systemPrompt: TELEGRAM_CAG_SYSTEM_PROMPT,
        cachedCorpus: cagEntry.corpus,
        question: cleanText,
      });
      console.log(`[questionHandler] CAG generateCagAnswer returned in ${Date.now() - tStart}ms: "${String(rawAnswer).substring(0, 80)}..." (length: ${rawAnswer?.length})`);
    } else {
      console.warn(
        `[questionHandler] Corpus (${cagEntry.totalChars} chars) exceeds CAG budget; falling back to Hybrid RAG for ${chatId}`
      );
      let contextText = '';
      try {
        const { data: deadlines } = await supabase
          .from('deadlines')
          .select('description, due_date, original_text, created_at')
          .eq('chat_id', chatId)
          .order('id', { ascending: false })
          .limit(5);

        const notes = await retrieveRelevantNotes(chatId, cleanText);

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
      rawAnswer = await generateAnswer(userPrompt, contextText.length, TELEGRAM_CAG_SYSTEM_PROMPT);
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
    console.error('[questionHandler] Failed to answer question:', err);
    await ctx.reply("Couldn't pull that up right now, ask again in a sec.", {
      reply_to_message_id: ctx.message?.message_id
    });
  } finally {
    inFlightChats.delete(chatId);
  }
}

module.exports = { handleQuestion };
