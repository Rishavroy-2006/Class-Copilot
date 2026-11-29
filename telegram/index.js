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
const { handlePyq, handlePyqSubjectCallback } = require('./handlers/pyqHandler');
const { safeReplyMarkdown } = require('./safeReply');
const { warmUpOllama } = require('../llmRouter');
const { warmAllTelegramCaches, loadAndWarmChatCag, getCagStats, invalidateChatCag } = require('./cagCache');
const { getGroupSettings, updateGroupSettings, hashUploaderId } = require('./groupSettings');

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

// Allow /start in private chats ONLY to launch verified group Mini App dashboards;
// enforce Group-Only Execution for all note/Q&A/bot features.
bot.use(async (ctx, next) => {
  const type = ctx.chat?.type;
  if (!type || (type !== 'group' && type !== 'supergroup')) {
    if (type === 'private') {
      const text = ctx.message?.text || '';
      const dashboardUrl = process.env.NEXT_PUBLIC_DASHBOARD_URL || process.env.WEBAPP_URL || 'https://classcopilot.vercel.app';
      const dashMatch = text.match(/^\/start(?:@\w+)?\s+dash_(-?\d+)/);
      if (dashMatch) {
        const targetChatId = dashMatch[1];
        try {
          const member = await bot.api.getChatMember(targetChatId, ctx.from.id);
          const allowed = ['creator', 'administrator', 'member', 'restricted'].includes(member?.status) && member?.is_member !== false;
          if (!allowed) {
            return ctx.reply('⛔ You are not currently a member of that Telegram group.');
          }
          const targetUrl = `${dashboardUrl.replace(/\/+$/, '')}/dashboard/notes?chat_id=${encodeURIComponent(targetChatId)}`;
          return ctx.reply(
            '🔐 *Verified Group Member*\n\nTap below to open your group dashboard securely via Telegram Mini App:',
            {
              parse_mode: 'Markdown',
              reply_markup: {
                inline_keyboard: [
                  [{ text: '🚀 Open Verified Group Dashboard', web_app: { url: targetUrl } }],
                  [{ text: '🧪 Open Public Interactive Demo (No DB)', url: `${dashboardUrl.replace(/\/+$/, '')}/demo` }],
                ],
              },
            }
          );
        } catch (err) {
          console.warn('[Telegram] Private /start membership check failed:', err.message);
          return ctx.reply('Could not verify your membership for that group. Please run /dashboard inside your group chat.');
        }
      }

      await ctx.reply(
        "👋 *Hey! Class Copilot is designed for college group chats.*\n\n" +
        "Add me to your class or study group (with BotFather Privacy Mode ON so I never see casual chat), then use `/save`, `/ask`, `/deadline`, or `@mention` me!",
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[
              { text: '🧪 Try Standalone Demo (No DB)', url: `${dashboardUrl.replace(/\/+$/, '')}/demo` },
            ]],
          },
        }
      );
    }
    return;
  }
  return next();
});

// Command: /deadlines (view upcoming deadlines, or "/deadlines <text>" / reply to add one)
async function handleDeadlinesCommand(ctx) {
  const chatId = String(ctx.chat.id);
  const msg = ctx.message;
  const rawArg = (ctx.match || '').trim();

  // If user replied "/deadlines" to an announcement or passed deadline text ("/deadlines OS due Friday 5pm")
  if (msg?.reply_to_message) {
    const targetText = msg.reply_to_message.text || msg.reply_to_message.caption || rawArg || '';
    if (targetText.trim().length > 3 && !/^list$/i.test(rawArg)) {
      try { await ctx.react('⏰'); } catch (_) {}
      return handleDeadline(bot, ctx, targetText, chatId);
    }
  }
  if (rawArg && !/^(list|view|show)$/i.test(rawArg)) {
    const cleanText = rawArg.replace(/^add\s+/i, '').trim();
    if (cleanText.length >= 4) {
      try { await ctx.react('⏰'); } catch (_) {}
      return handleDeadline(bot, ctx, cleanText, chatId);
    }
  }

  const now = new Date().toISOString();
  const { data: deadlines, error } = await supabase
    .from('deadlines')
    .select('*')
    .eq('chat_id', chatId)
    .gt('due_date', now)
    .order('due_date', { ascending: true });

  if (error || !deadlines || deadlines.length === 0) {
    return safeReplyMarkdown(
      ctx,
      'No upcoming deadlines for this group right now 🎉\n\n_Add one anytime with `/deadlines OS Assignment due 5 Dec 5pm` or reply `/deadlines` to an announcement._',
      { reply_to_message_id: msg?.message_id }
    );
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
  out += '_Tip: Reply `/deadlines` to any announcement to schedule a reminder._';

  await safeReplyMarkdown(ctx, out.trim(), { reply_to_message_id: msg?.message_id });
}

bot.command('deadlines', handleDeadlinesCommand);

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

// Command: /predict (supports "/predict <subject>", "/predict" to list, or replying to a PDF)
bot.command('predict', async (ctx) => {
  const msg = ctx.message;
  const text = msg.text || msg.caption || '';
  if (msg.reply_to_message?.document) {
    const fakeCtx = Object.create(ctx);
    fakeCtx.message = { ...msg.reply_to_message, message_id: msg.message_id, caption: text };
    return handlePyq(bot, fakeCtx, text);
  }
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

// Pending two-step ForceReply prompts (for Privacy Mode ON & quick mobile slash taps)
const PROMPT_TTL_MS = 5 * 60 * 1000;
const pendingActionPrompts = new Map(); // `${chatId}:${userId}` -> { action, expiresAt }
const promptMsgActions = new Map(); // botMessageId -> { action, expiresAt }

function markPendingActionPrompt(chatId, userId, botMessageId, action = 'cag') {
  const expiresAt = Date.now() + PROMPT_TTL_MS;
  if (userId) pendingActionPrompts.set(`${chatId}:${userId}`, { action, expiresAt });
  if (botMessageId) promptMsgActions.set(botMessageId, { action, expiresAt });
}

function consumePendingActionPrompt(chatId, userId, replyToMessageId) {
  const now = Date.now();
  const userKey = userId ? `${chatId}:${userId}` : null;
  const userEntry = userKey ? pendingActionPrompts.get(userKey) : null;
  const msgEntry = replyToMessageId ? promptMsgActions.get(replyToMessageId) : null;

  let action = null;
  if (msgEntry && msgEntry.expiresAt > now) action = msgEntry.action;
  else if (userEntry && userEntry.expiresAt > now) action = userEntry.action;

  if (userKey) pendingActionPrompts.delete(userKey);
  if (replyToMessageId) promptMsgActions.delete(replyToMessageId);
  return action;
}

async function isGroupAdmin(ctx, chatId, userId) {
  if (ctx.chat?.type !== 'group' && ctx.chat?.type !== 'supergroup') return true;
  // Support Anonymous Group Admins & channel-linked group admins
  if (ctx.sender_chat && String(ctx.sender_chat.id) === String(chatId)) return true;
  if (userId === 1087968824) return true; // Telegram GroupAnonymousBot
  if (!userId) return false;
  try {
    const admins = await ctx.api.getChatAdministrators(chatId);
    return admins.some((a) => a.user.id === userId);
  } catch (err) {
    console.warn('[Telegram] Admin check failed:', err.message);
    return false;
  }
}

async function safeEditMarkdown(ctx, text, extra = {}) {
  try {
    return await ctx.editMessageText(text, { parse_mode: 'Markdown', ...extra });
  } catch (err) {
    const msg = String(err?.message || err?.description || '');
    if (/message is not modified/i.test(msg)) {
      return null;
    }
    if (/can't parse entities|parse/i.test(msg)) {
      const { parse_mode, ...plainExtra } = extra;
      return await ctx.editMessageText(text, plainExtra);
    }
    throw err;
  }
}

function formatPrivacySummary(settings, isAdmin = false) {
  const aiLabel =
    settings.llm_privacy_mode === 'local_only'
      ? '🔒 Strict Local Only (Fail-Closed, Zero Cloud)'
      : settings.llm_privacy_mode === 'cloud_fallback'
      ? '⚡ Hybrid (Local Ollama -> Cloud Fallback)'
      : '☁️ Cloud AI (Always-On for Mobile)';

  const captureLabel =
    settings.capture_mode === 'auto_capture'
      ? '🤖 Auto-Capture (Passive group classification)'
      : '🛡️ Privacy Strict (Commands, @mentions & replies only)';

  const piiLabel = settings.pii_redaction ? '🧹 ON (Auto-scrub phones, emails, IDs, secrets)' : '⚠️ OFF';

  const footer = isAdmin
    ? 'Tap buttons below to update group privacy settings. Use /forget to erase your own notes or wipe group data.'
    : 'View-only (only group admins can change these controls). Run /forget anytime to erase your own uploads.';

  return (
    `🔐 *Group Privacy & AI Controls*\n\n` +
    `• *AI Routing:* ${aiLabel}\n` +
    `• *Chat Visibility:* ${captureLabel}\n` +
    `• *PII Redaction:* ${piiLabel}\n` +
    `• *Auto-Expiry:* ${settings.retention_days} days\n\n` +
    footer
  );
}

function buildPrivacyKeyboard(chatId, settings) {
  return {
    inline_keyboard: [
      [
        {
          text: `${settings.llm_privacy_mode === 'cloud_only' ? '✅ ' : ''}☁️ Cloud AI`,
          callback_data: `priv_ai:${chatId}:cloud_only`,
        },
        {
          text: `${settings.llm_privacy_mode === 'cloud_fallback' ? '✅ ' : ''}⚡ Hybrid`,
          callback_data: `priv_ai:${chatId}:cloud_fallback`,
        },
        {
          text: `${settings.llm_privacy_mode === 'local_only' ? '✅ ' : ''}🔒 Local Only`,
          callback_data: `priv_ai:${chatId}:local_only`,
        },
      ],
      [
        {
          text: `${settings.capture_mode === 'privacy_strict' ? '✅ ' : ''}🛡️ Strict Commands`,
          callback_data: `priv_cap:${chatId}:privacy_strict`,
        },
        {
          text: `${settings.capture_mode === 'auto_capture' ? '✅ ' : ''}🤖 Auto-Capture`,
          callback_data: `priv_cap:${chatId}:auto_capture`,
        },
      ],
      [
        {
          text: settings.pii_redaction ? '🧹 PII Redaction: ON (Tap to Disable)' : '⚠️ PII Redaction: OFF (Tap to Enable)',
          callback_data: `priv_pii:${chatId}:${settings.pii_redaction ? 'off' : 'on'}`,
        },
      ],
    ],
  };
}

// Command: /ask & /cag (Tap to open ForceReply question box, or pass question directly)
async function handleCagOrAskCommand(ctx) {
  const chatId = String(ctx.chat.id);
  const userId = ctx.from?.id ? String(ctx.from.id) : null;
  const rawArg = (ctx.match || '').trim();
  const arg = rawArg.toLowerCase();

  // If the user passed a question (e.g. "/cag what is fluke?" or "/ask ..."), answer directly
  if (rawArg && arg !== 'refresh' && arg !== 'warm' && arg !== 'status') {
    return handleQuestion(bot, ctx, rawArg, chatId);
  }

  const settings = await getGroupSettings(chatId);

  if (arg === 'refresh' || arg === 'warm') {
    await ctx.reply('🔄 Rebuilding Telegram CAG cache...', {
      reply_to_message_id: ctx.message?.message_id,
    });
    await loadAndWarmChatCag(chatId, { warmModel: settings.llm_privacy_mode !== 'cloud_only' });
  }

  const stats = getCagStats(chatId);
  const askPrompt = arg === 'status'
    ? `_Ask with \`/ask <question>\`, \`/cag <question>\`, or tap either command and reply._`
    : `💬 *Reply with your question now* (works seamlessly with Telegram Privacy Mode ON):`;

  const msgText =
    `⚡ *Telegram CAG (${stats.mode} | ${settings.llm_privacy_mode})*\n` +
    `• Cached: *${stats.noteCount}* note(s), *${stats.deadlineCount}* deadline(s) (${stats.totalChars.toLocaleString()} / ${stats.maxChars.toLocaleString()} chars)\n` +
    `• Hits: *${stats.metrics.hits}*${settings.llm_privacy_mode !== 'cloud_only' ? ` | KV: *${stats.kvWarmed ? `Warm (${stats.warmMs}ms)` : 'On-demand'}*` : ''}\n\n` +
    askPrompt;

  const replyOpts = {
    reply_to_message_id: ctx.message?.message_id,
    ...(arg !== 'status'
      ? {
          reply_markup: {
            force_reply: true,
            selective: true,
            input_field_placeholder: 'Ask any question from your class notes...',
          },
        }
      : {}),
  };

  const sent = await safeReplyMarkdown(ctx, msgText, replyOpts);
  if (arg !== 'status') {
    markPendingActionPrompt(chatId, userId, sent?.message_id, 'cag');
  }
}

bot.command('cag', handleCagOrAskCommand);
bot.command('ask', handleCagOrAskCommand);

// Command: /save — Privacy-Mode-safe note/PDF capture
bot.command('save', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const userId = ctx.from?.id ? String(ctx.from.id) : null;
  const msg = ctx.message;
  const rawArg = (ctx.match || '').trim();

  // Case 1: Replied "/save" to an existing message or PDF/spreadsheet
  if (msg.reply_to_message) {
    const targetMsg = msg.reply_to_message;
    const targetText = targetMsg.text || targetMsg.caption || rawArg || '';
    try { await ctx.react('📝'); } catch (_) {}
    return handleNote(bot, ctx, targetText, chatId, targetMsg);
  }

  // Case 2: Attached document/file directly with "/save" caption, or inline text "/save ..."
  if (msg.document || rawArg.length >= 15) {
    try { await ctx.react('📝'); } catch (_) {}
    return handleNote(bot, ctx, rawArg || msg.caption || '', chatId, msg);
  }

  // Case 3: User tapped /save — open ForceReply box
  const sent = await safeReplyMarkdown(
    ctx,
    '📄 *Reply to this message with your note text or PDF/spreadsheet* to save & PII-scrub it for this group.',
    {
      reply_to_message_id: msg?.message_id,
      reply_markup: {
        force_reply: true,
        selective: true,
        input_field_placeholder: 'Paste note text or attach PDF/spreadsheet...',
      },
    }
  );
  markPendingActionPrompt(chatId, userId, sent?.message_id, 'save');
});

// Command: /deadline — Privacy-Mode-safe deadline creation
bot.command('deadline', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const userId = ctx.from?.id ? String(ctx.from.id) : null;
  const msg = ctx.message;
  const rawArg = (ctx.match || '').trim();

  if (msg.reply_to_message) {
    const targetText = msg.reply_to_message.text || msg.reply_to_message.caption || rawArg || '';
    if (targetText.trim().length > 3) {
      try { await ctx.react('⏰'); } catch (_) {}
      return handleDeadline(bot, ctx, targetText, chatId);
    }
  }

  if (rawArg.length >= 4) {
    try { await ctx.react('⏰'); } catch (_) {}
    return handleDeadline(bot, ctx, rawArg, chatId);
  }

  const sent = await safeReplyMarkdown(
    ctx,
    '⏰ *Reply to this message with the deadline announcement* (e.g., `"OS Assignment 1 due 5 Dec 11:59 PM"`).',
    {
      reply_to_message_id: msg?.message_id,
      reply_markup: {
        force_reply: true,
        selective: true,
        input_field_placeholder: 'e.g. OS Assignment due 5 Dec 5pm',
      },
    }
  );
  markPendingActionPrompt(chatId, userId, sent?.message_id, 'deadline');
});

// Command: /privacy — Group privacy & capture controls (everyone views; admins toggle)
bot.command('privacy', async (ctx) => {
  const chatId = String(ctx.chat.id);
  try {
    const settings = await getGroupSettings(chatId, { bypassCache: true });
    const isAdmin = await isGroupAdmin(ctx, chatId, ctx.from?.id);

    await safeReplyMarkdown(ctx, formatPrivacySummary(settings, isAdmin), {
      reply_to_message_id: ctx.message?.message_id,
      ...(isAdmin ? { reply_markup: buildPrivacyKeyboard(chatId, settings) } : {}),
    });
  } catch (err) {
    console.error('[privacy] Command error:', err);
    await ctx.reply('⚠️ Could not load group privacy settings right now. Please try again.', {
      reply_to_message_id: ctx.message?.message_id,
    });
  }
});

async function deleteUploaderNotes(chatId, userId) {
  const uploaderHash = hashUploaderId(chatId, userId);
  return supabase
    .from('notes')
    .delete()
    .eq('chat_id', chatId)
    .eq('uploader_hash', uploaderHash)
    .select('id');
}

// Hidden backward-compat alias (/cag_refresh)
bot.command('cag_refresh', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const settings = await getGroupSettings(chatId);
  await ctx.reply('🔄 Rebuilding Telegram CAG cache...', {
    reply_to_message_id: ctx.message?.message_id,
  });
  await loadAndWarmChatCag(chatId, { warmModel: settings.llm_privacy_mode !== 'cloud_only' });
  const stats = getCagStats(chatId);
  await safeReplyMarkdown(
    ctx,
    `✅ *CAG Refreshed* (${stats.mode} | ${settings.llm_privacy_mode}): *${stats.noteCount}* notes, *${stats.deadlineCount}* deadlines, *${stats.totalChars.toLocaleString()}* chars${stats.kvWarmed ? ` (KV warmed in ${stats.warmMs}ms)` : ''}.`,
    { reply_to_message_id: ctx.message?.message_id }
  );
});

// Hidden backward-compat alias (/forget_mine)
bot.command('forget_mine', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const userId = ctx.from?.id;
  if (!userId) return;

  const { data, error } = await deleteUploaderNotes(chatId, userId);
  if (error) {
    if (/uploader_hash/i.test(error.message || '')) {
      return ctx.reply(
        '⚠️ Per-user note deletion requires the latest SQL migration (uploader_hash). Admins can run /forget to wipe group data.',
        { reply_to_message_id: ctx.message?.message_id }
      );
    }
    console.error('[forget_mine] Delete error:', error);
    return ctx.reply('❌ Could not delete your notes right now. Please try again.', {
      reply_to_message_id: ctx.message?.message_id,
    });
  }

  const deletedCount = data?.length || 0;
  if (deletedCount > 0) invalidateChatCag(chatId, { rewarm: false });

  return safeReplyMarkdown(
    ctx,
    deletedCount > 0
      ? `✅ Permanently deleted *${deletedCount}* note(s) you uploaded in this group.`
      : 'You have no saved notes attributed to your account in this group.',
    { reply_to_message_id: ctx.message?.message_id }
  );
});

// Command: /forget — Unified Right-to-Erasure menu (My Uploads or Admin Group Wipe)
bot.command('forget', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const isAdmin = await isGroupAdmin(ctx, chatId, ctx.from?.id);

  const buttons = [
    [{ text: '🗑️ Delete Only My Uploaded Notes', callback_data: `forget_mine:${chatId}` }],
  ];
  if (isAdmin) {
    buttons.push([
      { text: '⚠️ Wipe Entire Group Data (Admin)', callback_data: `forget_ask_group:${chatId}` },
    ]);
  }
  buttons.push([{ text: '❌ Cancel', callback_data: 'forget_cancel' }]);

  await safeReplyMarkdown(
    ctx,
    '🗑️ *Data Erasure Options*\n\nChoose whether to delete only notes you personally uploaded or wipe all saved data for this group:',
    {
      reply_to_message_id: ctx.message?.message_id,
      reply_markup: { inline_keyboard: buttons },
    }
  );
});

// Inline keyboard callbacks (/forget + /privacy controls)
bot.on('callback_query', async (ctx) => {
  const data = ctx.callbackQuery?.data || '';

  try {
    if (data === 'forget_cancel') {
      await ctx.answerCallbackQuery({ text: 'Cancelled. No data was deleted.' });
      await safeEditMarkdown(ctx, '❌ Deletion cancelled.');
      return;
    }

    if (data.startsWith('forget_mine:')) {
      const chatId = data.split(':')[1];
      const userId = ctx.from?.id;
      if (!userId) return;

      await ctx.answerCallbackQuery({ text: 'Deleting your uploaded notes...' });
      const { data: deleted, error } = await deleteUploaderNotes(chatId, userId);
      if (error) {
        console.error('[forget_mine] Callback delete error:', error);
        await safeEditMarkdown(ctx, '❌ Could not delete your notes right now. Please try again.');
        return;
      }
      const count = deleted?.length || 0;
      if (count > 0) invalidateChatCag(chatId, { rewarm: false });
      await safeEditMarkdown(
        ctx,
        count > 0
          ? `✅ Deleted *${count}* note(s) uploaded by you in this group.`
          : 'No saved notes attributed to your account were found in this group.'
      );
      return;
    }

    if (data.startsWith('forget_ask_group:')) {
      const chatId = data.split(':')[1];
      const isAdmin = await isGroupAdmin(ctx, chatId, ctx.from?.id);
      if (!isAdmin) {
        await ctx.answerCallbackQuery({ text: 'Only group admins can wipe all group data.', show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery();
      await safeEditMarkdown(
        ctx,
        '⚠️ *Confirm Full Group Wipe?*\n\nThis will permanently delete *all notes, deadlines, past papers, and exam predictions* saved for this group.\n\nThis cannot be undone.',
        {
          reply_markup: {
            inline_keyboard: [[
              { text: '🗑️ Yes, wipe everything', callback_data: `forget_confirm:${chatId}` },
              { text: '❌ Cancel', callback_data: 'forget_cancel' },
            ]],
          },
        }
      );
      return;
    }

    if (data.startsWith('forget_confirm:')) {
      const chatId = data.split(':')[1];
      const isAdmin = await isGroupAdmin(ctx, chatId, ctx.from?.id);
      if (!isAdmin) {
        await ctx.answerCallbackQuery({ text: 'Only group admins can confirm deletion.', show_alert: true });
        return;
      }

      await ctx.answerCallbackQuery({ text: 'Deleting...' });
      await safeEditMarkdown(ctx, '🗑️ Deleting all notes, deadlines, past papers, and predictions for this group...');

      const [notesRes, dlRes, pyqRes, predRes] = await Promise.all([
        supabase.from('notes').delete().eq('chat_id', chatId),
        supabase.from('deadlines').delete().eq('chat_id', chatId),
        supabase.from('past_papers').delete().eq('chat_id', chatId),
        supabase.from('predictions').delete().eq('chat_id', chatId),
      ]);
      invalidateChatCag(chatId, { rewarm: false });

      const anyErr = notesRes.error || dlRes.error || pyqRes.error || predRes.error;
      if (anyErr) {
        console.error('[forget] Delete error:', anyErr);
        await ctx.reply('❌ Something went wrong during deletion. Please try again.');
      } else {
        console.log(`[forget] Deleted all group data for chat ${chatId}`);
        await safeReplyMarkdown(
          ctx,
          '✅ *Done.* All notes, deadlines, past papers, and predictions for this group have been permanently deleted.'
        );
      }
      return;
    }

    if (data.startsWith('pred_pick:')) {
      const paperId = parseInt(data.split(':')[1], 10);
      if (!Number.isFinite(paperId)) return;
      await handlePyqSubjectCallback(bot, ctx, paperId);
      return;
    }

    if (data.startsWith('priv_ai:') || data.startsWith('priv_cap:') || data.startsWith('priv_pii:')) {
      const [prefix, chatId, value] = data.split(':');
      const isAdmin = await isGroupAdmin(ctx, chatId, ctx.from?.id);
      if (!isAdmin) {
        await ctx.answerCallbackQuery({ text: 'Only group admins can change privacy controls.', show_alert: true });
        return;
      }

      const patch = {};
      if (prefix === 'priv_ai') patch.llm_privacy_mode = value;
      if (prefix === 'priv_cap') patch.capture_mode = value;
      if (prefix === 'priv_pii') patch.pii_redaction = value === 'on';

      const { settings } = await updateGroupSettings(chatId, patch, ctx.from?.id);
      if (prefix === 'priv_ai' && value !== 'cloud_only') {
        loadAndWarmChatCag(chatId, { warmModel: true }).catch(() => {});
      }

      await ctx.answerCallbackQuery({ text: 'Privacy settings updated ✅' });
      await safeEditMarkdown(ctx, formatPrivacySummary(settings, true), {
        reply_markup: buildPrivacyKeyboard(chatId, settings),
      });
      return;
    }
  } catch (err) {
    console.error('[callback_query] Handler error:', err);
    try {
      await ctx.answerCallbackQuery({ text: 'Action failed — check logs.', show_alert: false });
    } catch (_) {}
  }
});

// Consent notice when bot is added to a group
bot.on('my_chat_member', async (ctx) => {
  const update = ctx.myChatMember;
  if (!update) return;
  const newStatus = update.new_chat_member?.status;
  const chatType = ctx.chat?.type;
  if ((newStatus === 'member' || newStatus === 'administrator') && (chatType === 'group' || chatType === 'supergroup')) {
    try {
      const chatId = String(ctx.chat.id);
      const settings = await getGroupSettings(chatId);
      const modeText =
        settings.llm_privacy_mode === 'local_only'
          ? 'Strict Local AI (zero external cloud calls)'
          : 'Cloud AI (always-on for mobile; admin can switch to Strict Local via `/privacy`)';

      await safeReplyMarkdown(
        ctx,
        "👋 *Class Copilot is now active in this group!*\n\n" +
        "🔒 *Privacy-First Defaults:*\n" +
        "• *Strict Commands Mode:* Casual group banter is ignored — I only respond to `/ask`, `/save`, `/deadlines`, `@mentions`, and replies.\n" +
        `• *AI Routing:* ${modeText}\n` +
        "• *PII Scrubbing & Injection Shield:* Emails, phone numbers, IDs, and suspicious prompt injections are blocked/masked before storage.\n" +
        "• *Control Your Data:* Run `/forget` anytime to delete your own uploads (or wipe group data as admin), and `/privacy` to adjust controls.\n\n" +
        "Full policy: https://classcopilot.vercel.app/privacy"
      );
    } catch (e) {
      console.warn('[consent] Could not send consent message:', e.message);
    }
  }
});

// Command: /dashboard (Telegram Mini App — group-safe deep link + standalone Demo link)
bot.command('dashboard', async (ctx) => {
  const chatId = String(ctx.chat.id);
  const dashboardUrl = (process.env.NEXT_PUBLIC_DASHBOARD_URL || process.env.WEBAPP_URL || 'https://classcopilot.vercel.app').replace(/\/+$/, '');
  const deepLinkUrl = `https://t.me/${ctxMeUsername}?start=dash_${encodeURIComponent(chatId)}`;

  await ctx.reply(
    "📊 *Class Copilot Hub (Group-Verified):*\n\n" +
    "Dashboard access verifies your Telegram group membership via `initData` HMAC before loading notes, deadlines, or predictions.",
    {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔐 Verify & Open Group Dashboard', url: deepLinkUrl }],
          [{ text: '🧪 Open Interactive Demo (No DB)', url: `${dashboardUrl}/demo` }],
        ]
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

  // 1. Check active ForceReply prompts (/cag, /ask, /save, /deadline)
  const pendingAction = consumePendingActionPrompt(chatId, userId, msg.reply_to_message?.message_id);
  if (pendingAction === 'cag' && !hasDoc && text.trim().length > 0) {
    console.log(`[Class Copilot] ${ctx.from?.first_name || 'User'}: QUESTION via ForceReply`);
    return handleQuestion(bot, ctx, text, chatId);
  }
  if (pendingAction === 'save') {
    console.log(`[Class Copilot] ${ctx.from?.first_name || 'User'}: NOTE via /save ForceReply`);
    try { await ctx.react('📝'); } catch (_) {}
    return handleNote(bot, ctx, text, chatId, msg);
  }
  if (pendingAction === 'deadline' && text.trim().length > 3) {
    console.log(`[Class Copilot] ${ctx.from?.first_name || 'User'}: DEADLINE via /deadline ForceReply`);
    try { await ctx.react('⏰'); } catch (_) {}
    return handleDeadline(bot, ctx, text, chatId);
  }

  // 2. Enforce Privacy-Strict Capture Gate (ignore un-targeted group banter)
  const settings = await getGroupSettings(chatId);
  const isExplicitInvocation = Boolean(isMentioned || isReplyToBot || /^\/(save|ask|cag|deadline|predict|summarize)/i.test(text.trim()));
  if (settings.capture_mode === 'privacy_strict' && !isExplicitInvocation) {
    return;
  }

  // 3. Check for explicit reply summarization
  if (text.toLowerCase().includes('summarize') && msg.reply_to_message) {
    const target = msg.reply_to_message.text || msg.reply_to_message.caption || '';
    if (target.length > 20) {
      return handleSummary(bot, ctx, target);
    }
  }

  if (hasDoc) {
    try { await ctx.react('⏳'); } catch (_) {}
  }

  const { category, method } = await classifyMessage(text, msg, { privacyMode: settings.llm_privacy_mode });
  console.log(`[Class Copilot] ${ctx.from?.first_name || 'User'}: ${category} via ${method}`);

  if (category === 'NOTE') {
    try { await ctx.react('📝'); } catch (_) {}
    await handleNote(bot, ctx, text, chatId, msg);
  } else if (category === 'DEADLINE') {
    try { await ctx.react('⏰'); } catch (_) {}
    await handleDeadline(bot, ctx, text, chatId);
  } else if (category === 'PYQ') {
    await handlePyq(bot, ctx, text);
  } else if (category === 'QUESTION') {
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
  { command: 'ask', description: 'Ask AI a question from saved class notes' },
  { command: 'save', description: 'Save a PDF, spreadsheet, or note (PII-scrubbed)' },
  { command: 'notes', description: 'View saved subjects and note counts' },
  { command: 'deadlines', description: 'View upcoming deadlines or add a new one' },
  { command: 'predict', description: 'Predict important exam topics from past papers' },
  { command: 'privacy', description: 'Manage AI mode, chat capture & PII shield' },
  { command: 'forget', description: 'Delete your uploaded notes or wipe group data' },
  { command: 'dashboard', description: 'Open verified group dashboard or interactive demo' },
];

async function registerTelegramCommands() {
  if (commandsRegistered) return;
  try {
    await Promise.all([
      bot.api.setMyCommands(TELEGRAM_COMMANDS),
      bot.api.setMyCommands(TELEGRAM_COMMANDS, { scope: { type: 'all_group_chats' } }),
      bot.api.setMyCommands(TELEGRAM_COMMANDS, { scope: { type: 'all_chat_administrators' } }),
    ]);
    commandsRegistered = true;
    console.log('✅ [Telegram] Registered 8 organized commands (/ask, /save, /notes, /deadlines, /predict, /privacy, /forget, /dashboard)');
  } catch (err) {
    console.warn('⚠️ [Telegram] Could not register slash commands:', err.message);
  }
}

function triggerInitialCagWarmup() {
  if (cagWarmupStarted) return;
  cagWarmupStarted = true;
  const { DEFAULT_LLM_PRIVACY_MODE } = require('./groupSettings');
  warmAllTelegramCaches().then((warmedCount) => {
    if (!warmedCount && DEFAULT_LLM_PRIVACY_MODE !== 'cloud_only') {
      warmUpOllama();
    }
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
