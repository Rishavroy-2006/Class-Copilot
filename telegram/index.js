// telegram/index.js
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env'), quiet: true });
const { Bot } = require('grammy');
const http = require('http');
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

const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN);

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

// Command: /cag (Cache-Augmented Generation status & manual re-warm)
bot.command('cag', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const arg = (ctx.match || '').trim().toLowerCase();

  if (arg === 'refresh' || arg === 'warm') {
    await ctx.reply('🔄 Rebuilding & warming Telegram CAG cache...', {
      reply_to_message_id: ctx.message?.message_id,
    });
    await loadAndWarmChatCag(chatId, { warmModel: true });
  }

  const stats = getCagStats(chatId);
  const msgText =
    `⚡ *Telegram CAG Status*\n\n` +
    `• Mode: *${stats.mode}*\n` +
    `• Cached Notes: *${stats.noteCount}* | Deadlines: *${stats.deadlineCount}*\n` +
    `• Corpus Size: *${stats.totalChars.toLocaleString()}* / ${stats.maxChars.toLocaleString()} chars\n` +
    `• Ollama Context: *${stats.numCtx}*\n` +
    `• KV Prefix Warmed: *${stats.kvWarmed ? `Yes (${stats.warmMs}ms)` : 'Not yet'}*\n` +
    `• Hits / Misses / Invalidations: *${stats.metrics.hits}* / *${stats.metrics.misses}* / *${stats.metrics.invalidations}*\n\n` +
    `_Run \`/cag refresh\` to force rebuild & re-warm._`;

  await safeReplyMarkdown(ctx, msgText, {
    reply_to_message_id: ctx.message?.message_id,
  });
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

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'healthy', platform: 'telegram', bot: ctxMeUsername }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

server.listen(PORT, async () => {
  console.log(`[system] Health check server listening on port ${PORT}`);
  try {
    const me = await bot.api.getMe();
    ctxMeUsername = me.username;
    console.log(`🤖 Logged in as @${me.username} (${me.first_name})`);
    
    // Rehydrate unexpired deadlines from Supabase
    await loadAndScheduleExistingDeadlines(bot);

    // Start long-polling
    bot.start({
      onStart: () => {
        console.log("🚀 Class Copilot Telegram Bot is live and polling!");
        warmAllTelegramCaches().then((warmedCount) => {
          if (!warmedCount) warmUpOllama();
        });
      },
    }).catch((err) => {
      if (err?.error_code === 409) {
        console.error("❌ [Telegram] 409 Conflict — another Telegram bot instance is already polling with this TELEGRAM_BOT_TOKEN!");
      } else {
        console.error("❌ [Telegram] Polling error:", err);
      }
    });
  } catch (err) {
    console.error("❌ Failed to start Telegram Bot:", err);
  }
});
