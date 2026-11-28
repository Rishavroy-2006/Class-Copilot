// telegram/index.js
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env'), quiet: true });
const { Bot } = require('grammy');
const http = require('http');
const https = require('https');
const supabase = require('../supabaseClient');
const { classifyMessage } = require('./classifier');
const { handleNote } = require('./handlers/noteHandler');
const { handleDeadline, loadAndScheduleExistingDeadlines } = require('./handlers/deadlineHandler');
const { handleQuestion } = require('./handlers/questionHandler');
const { handleSummary } = require('./handlers/summaryHandler');
const { handlePyq } = require('./handlers/pyqHandler');
const { safeReplyMarkdown } = require('./safeReply');
const { warmUpOllama } = require('../llmRouter');
const { warmAllTelegramCaches, loadAndWarmChatCag, getCagStats } = require('./cagCache');

if (!process.env.TELEGRAM_BOT_TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN is missing in .env!');
  process.exit(1);
}

// Enable Happy Eyeballs (IPv4 + IPv6 fallback) with keep-alive so macOS/Node
// doesn't stall on a single unreachable Telegram IP during startup or polling.
const telegramHttpsAgent = new https.Agent({
  keepAlive: true,
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: 1000,
  timeout: 15000,
});

const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN, {
  client: {
    baseFetchConfig: {
      agent: telegramHttpsAgent,
      compress: true,
    },
  },
});

// Enforce Group-Only Execution
bot.use(async (ctx, next) => {
  const type = ctx.chat?.type;
  if (!type || (type !== 'group' && type !== 'supergroup')) {
    if (type === 'private') {
      await ctx.reply(
        "👋 *Hey! Class Copilot is designed for college group chats.*\n\n" +
        "Add me to your class or study group and make me an admin so I can save notes, track deadlines, answer questions from class materials, and predict exam topics.",
        { parse_mode: 'Markdown' }
      );
    }
    return;
  }
  return next();
});

// Command: /deadlines
bot.command('deadlines', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const now = new Date().toISOString();
  const { data: deadlines, error } = await supabase
    .from('deadlines')
    .select('*')
    .eq('chat_id', chatId)
    .gt('due_date', now)
    .order('due_date', { ascending: true });

  if (error || !deadlines || deadlines.length === 0) {
    return ctx.reply("No upcoming deadlines for this group right now 🎉", { reply_to_message_id: ctx.message?.message_id });
  }

  let out = "📅 *Upcoming Deadlines:*\n\n";
  deadlines.forEach((d, i) => {
    const formatted = new Date(d.due_date).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short'
    });
    out += `${i + 1}. *${d.description}*\n⏰ Due: \`${formatted} IST\`\n\n`;
  });

  await ctx.reply(out.trim(), { parse_mode: 'Markdown', reply_to_message_id: ctx.message?.message_id });
});

// Command: /notes
bot.command('notes', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const { data: notes, error } = await supabase
    .from('notes')
    .select('subject, created_at')
    .eq('chat_id', chatId)
    .order('id', { ascending: false });

  if (error || !notes || notes.length === 0) {
    return ctx.reply("No notes saved for this group yet — upload a PDF anytime to start!", {
      reply_to_message_id: ctx.message?.message_id
    });
  }

  const subjectCounts = {};
  for (const n of notes) {
    subjectCounts[n.subject] = (subjectCounts[n.subject] || 0) + 1;
  }

  let out = `📚 *Saved Subjects (${notes.length} notes total):*\n\n`;
  for (const [subj, count] of Object.entries(subjectCounts)) {
    out += `• *${subj}*: ${count} note(s)\n`;
  }
  out += `\n_Tag me and ask any question from these!_`;

  await ctx.reply(out.trim(), { parse_mode: 'Markdown', reply_to_message_id: ctx.message?.message_id });
});

// Command: /predict
bot.command('predict', async (ctx) => {
  const text = ctx.message.text || '';
  await handlePyq(bot, ctx, text);
});

// Command: /summarize
bot.command('summarize', async (ctx) => {
  const msg = ctx.message;
  if (!msg.reply_to_message) {
    return ctx.reply("Reply to any announcement or lecture message with `/summarize` to get the key points.", {
      parse_mode: 'Markdown',
      reply_to_message_id: msg?.message_id
    });
  }

  const target = msg.reply_to_message.text || msg.reply_to_message.caption || '';
  if (!target || target.trim().length < 10) {
    return ctx.reply("That message doesn't have enough text to summarize.", {
      reply_to_message_id: msg?.message_id
    });
  }

  await handleSummary(bot, ctx, target);
});

// Pending two-step /cag prompts (when user taps /cag and Telegram sends it immediately)
const CAG_PROMPT_TTL_MS = 5 * 60 * 1000;
const pendingCagQuestions = new Map(); // `${chatId}:${userId}` -> expiresAt
const cagPromptMsgIds = new Map(); // botMessageId -> expiresAt

function markPendingCagPrompt(chatId, userId, botMessageId) {
  const expiresAt = Date.now() + CAG_PROMPT_TTL_MS;
  if (userId) pendingCagQuestions.set(`${chatId}:${userId}`, expiresAt);
  if (botMessageId) cagPromptMsgIds.set(botMessageId, expiresAt);
}

function consumePendingCagPrompt(chatId, userId, replyToMessageId) {
  const now = Date.now();
  const userKey = userId ? `${chatId}:${userId}` : null;
  const userExp = userKey ? pendingCagQuestions.get(userKey) : null;
  const msgExp = replyToMessageId ? cagPromptMsgIds.get(replyToMessageId) : null;

  const matched = Boolean((userExp && userExp > now) || (msgExp && msgExp > now));
  if (userKey) pendingCagQuestions.delete(userKey);
  if (replyToMessageId) cagPromptMsgIds.delete(replyToMessageId);
  return matched;
}

// Command: /cag (Tap /cag to open ForceReply question box + show status, or /cag <question>)
bot.command('cag', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const userId = ctx.from?.id ? String(ctx.from.id) : null;
  const rawArg = (ctx.match || '').trim();
  const arg = rawArg.toLowerCase();

  // If the user passed a question (e.g. "/cag what is fluke?"), answer it via CAG directly
  if (rawArg && arg !== 'refresh' && arg !== 'warm' && arg !== 'status') {
    return handleQuestion(bot, ctx, rawArg, chatId);
  }

  if (arg === 'refresh' || arg === 'warm') {
    await ctx.reply('🔄 Rebuilding & warming Telegram CAG cache...', {
      reply_to_message_id: ctx.message?.message_id,
    });
    await loadAndWarmChatCag(chatId, { warmModel: true });
  }

  const stats = getCagStats(chatId);
  const askPrompt = arg === 'status'
    ? `_Ask with \`/cag <question>\`, or tap \`/cag\` and reply with your question._`
    : `💬 *Reply with your question now* (this next message goes straight to CAG):`;

  const msgText =
    `⚡ *Telegram CAG (${stats.mode})*\n` +
    `• Cached: *${stats.noteCount}* note(s), *${stats.deadlineCount}* deadline(s) (${stats.totalChars.toLocaleString()} / ${stats.maxChars.toLocaleString()} chars)\n` +
    `• KV Cache: *${stats.kvWarmed ? `Warm (${stats.warmMs}ms)` : 'Ready on 1st question'}* | Hits: *${stats.metrics.hits}*\n\n` +
    askPrompt;

  const replyOpts = {
    reply_to_message_id: ctx.message?.message_id,
    ...(arg !== 'status'
      ? {
          reply_markup: {
            force_reply: true,
            selective: true,
            input_field_placeholder: 'Ask any question from your notes...',
          },
        }
      : {}),
  };

  const sent = await safeReplyMarkdown(ctx, msgText, replyOpts);
  if (arg !== 'status') {
    markPendingCagPrompt(chatId, userId, sent?.message_id);
  }
});

// Command: /cag_refresh (One-tap cache rebuild & KV warm-up)
bot.command('cag_refresh', async (ctx) => {
  const chatId = String(ctx.chat.id);
  await ctx.reply('🔄 Rebuilding & warming Telegram CAG cache...', {
    reply_to_message_id: ctx.message?.message_id,
  });
  await loadAndWarmChatCag(chatId, { warmModel: true });
  const stats = getCagStats(chatId);
  await safeReplyMarkdown(
    ctx,
    `✅ *CAG Refreshed* (${stats.mode}): *${stats.noteCount}* notes, *${stats.deadlineCount}* deadlines, *${stats.totalChars.toLocaleString()}* chars${stats.kvWarmed ? ` (KV warmed in ${stats.warmMs}ms)` : ''}.`,
    { reply_to_message_id: ctx.message?.message_id }
  );
});

// Command: /dashboard (Telegram Mini App)
bot.command('dashboard', async (ctx) => {
  const dashboardUrl = process.env.NEXT_PUBLIC_DASHBOARD_URL || process.env.WEBAPP_URL || "https://classcopilot.vercel.app";
  await ctx.reply(
    "📊 *Class Copilot Hub:*\n\n" +
    "Access all saved notes, deadlines, exam predictions, and the Socratic challenge arena below:",
    {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [[
          { text: "🚀 Open WebApp Dashboard", web_app: { url: dashboardUrl } }
        ]]
      }
    }
  );
});

// Central Message Pipeline
bot.on('message', async (ctx) => {
  const msg = ctx.message;
  const chatId = String(ctx.chat.id);
  const text = msg.text || msg.caption || '';
  const botUser = ctx.me?.username || '';
  const isMentioned = botUser ? text.includes(`@${botUser}`) : false;
  const isReplyToBot = msg.reply_to_message?.from?.id === ctx.me?.id;
  const hasDoc = Boolean(msg.document || msg.photo);
  const userId = ctx.from?.id ? String(ctx.from.id) : null;

  // Check if the user tapped /cag and is now sending their follow-up question
  if (!hasDoc && text.trim().length > 0 && consumePendingCagPrompt(chatId, userId, msg.reply_to_message?.message_id)) {
    console.log(`[Class Copilot] ${ctx.from?.first_name || 'User'}: QUESTION via /cag ForceReply`);
    return handleQuestion(bot, ctx, text, chatId);
  }

  // Check for in-text reply summarization
  if (text.toLowerCase().includes('summarize') && msg.reply_to_message) {
    const target = msg.reply_to_message.text || msg.reply_to_message.caption || '';
    if (target.length > 20) {
      return handleSummary(bot, ctx, target);
    }
  }

  if (hasDoc) {
    try { await ctx.react('⏳'); } catch (_) {}
  }

  const { category, method } = await classifyMessage(text, msg);
  console.log(`[Class Copilot] ${ctx.from?.first_name || 'User'}: ${category} via ${method}`);

  if (category === 'NOTE') {
    try { await ctx.react('📝'); } catch (_) {}
    await handleNote(bot, ctx, text, chatId);
  } else if (category === 'DEADLINE') {
    try { await ctx.react('⏰'); } catch (_) {}
    await handleDeadline(bot, ctx, text, chatId);
  } else if (category === 'PYQ') {
    await handlePyq(bot, ctx, text);
  } else if (category === 'QUESTION') {
    // Answer ALL academic questions in the group — the whole point of Class Copilot
    // is to respond to what students are asking about their class materials.
    // For high-volume groups, rate limiting in questionHandler prevents spam.
    await handleQuestion(bot, ctx, text, chatId);
  }
});

// Error handling
bot.catch((err) => {
  console.error('[grammY] Bot error:', err);
});

// Health Check Server & Bot Initialization
const PORT = process.env.TELEGRAM_PORT || process.env.PORT || 10001;
let ctxMeUsername = 'ClassCopilotBot';
let isTelegramConnected = false;
let deadlinesRehydrated = false;
let cagWarmupStarted = false;

function isTransientNetworkError(err) {
  if (!err) return false;
  const code = err.code || err.error?.code || err.cause?.code || '';
  const name = err.name || err.error?.name || '';
  const msg = String(err.message || '');
  return (
    ['ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) ||
    ['AbortError', 'TimeoutError', 'FetchError'].includes(name) ||
    /ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|network request.*failed|timed?\s*out/i.test(msg)
  );
}

let commandsRegistered = false;

const TELEGRAM_COMMANDS = [
  { command: 'cag', description: 'Ask a question via CAG (tap to reply) or view cache status' },
  { command: 'cag_refresh', description: 'Rebuild and re-warm Telegram CAG cache' },
  { command: 'notes', description: 'List saved subjects and notes in this group' },
  { command: 'deadlines', description: 'Show upcoming class deadlines' },
  { command: 'predict', description: 'Predict important exam topics from PYQs' },
  { command: 'summarize', description: 'Reply to a message to summarize key points' },
  { command: 'dashboard', description: 'Open Class Copilot web dashboard' },
];

async function registerTelegramCommands() {
  if (commandsRegistered) return;
  try {
    await bot.api.setMyCommands(TELEGRAM_COMMANDS);
    await bot.api.setMyCommands(TELEGRAM_COMMANDS, { scope: { type: 'all_group_chats' } });
    commandsRegistered = true;
    console.log('✅ [Telegram] Registered slash commands (/cag, /notes, /deadlines, /predict, /summarize, /dashboard)');
  } catch (err) {
    console.warn('⚠️ [Telegram] Could not register slash commands:', err.message);
  }
}

function triggerInitialCagWarmup() {
  if (cagWarmupStarted) return;
  cagWarmupStarted = true;
  warmAllTelegramCaches().then((warmedCount) => {
    if (!warmedCount) warmUpOllama();
  });
}

async function connectAndStartTelegram(attempt = 1) {
  try {
    const me = await bot.api.getMe(AbortSignal.timeout(15000));
    ctxMeUsername = me.username;
    isTelegramConnected = true;
    console.log(`🤖 Logged in as @${me.username} (${me.first_name})`);

    await registerTelegramCommands();

    if (!deadlinesRehydrated) {
      deadlinesRehydrated = true;
      await loadAndScheduleExistingDeadlines(bot);
    }

    bot.start({
      onStart: () => {
        console.log("🚀 Class Copilot Telegram Bot is live and polling!");
        triggerInitialCagWarmup();
      },
    }).catch((err) => {
      isTelegramConnected = false;
      if (err?.error_code === 409) {
        console.error("❌ [Telegram] 409 Conflict — another Telegram bot instance is already polling with this TELEGRAM_BOT_TOKEN!");
      } else if (isTransientNetworkError(err)) {
        console.warn(`⚠️ [Telegram] Polling dropped (${err.message}). Reconnecting in 5s...`);
        setTimeout(() => connectAndStartTelegram(1), 5000);
      } else {
        console.error("❌ [Telegram] Polling error:", err);
      }
    });
  } catch (err) {
    isTelegramConnected = false;
    if (isTransientNetworkError(err)) {
      const delayMs = Math.min(30000, 3000 * attempt);
      console.warn(
        `⚠️ [Telegram] getMe attempt #${attempt} failed (${err.error?.code || err.message}). Retrying in ${Math.round(delayMs / 1000)}s...`
      );
      setTimeout(() => connectAndStartTelegram(attempt + 1), delayMs);
    } else {
      console.error("❌ Failed to start Telegram Bot:", err);
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: isTelegramConnected ? 'healthy' : 'connecting',
      platform: 'telegram',
      bot: ctxMeUsername,
    }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

server.listen(PORT, () => {
  console.log(`[system] Health check server listening on port ${PORT}`);
  connectAndStartTelegram(1);
});
