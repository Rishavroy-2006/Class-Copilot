// handlers/deadlineHandler.js
const schedule = require('node-schedule');
const supabase = require('../../supabaseClient');
const { fastExtractJson, PrivacyBlockedError } = require('../../llmRouter');
const { safeReplyMarkdown, safeSendMarkdown } = require('../safeReply');
const { invalidateChatCag } = require('../cagCache');
const { redactPii, guardUntrustedInput } = require('../securityGuard');
const { getGroupSettings } = require('../groupSettings');

async function extractDeadlineInfo(text, { privacyMode = 'cloud_fallback' } = {}) {
  const today = new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
  const prompt = `Analyze the following text and extract the deadline and description.
Today's date and time is ${today} in IST (Asia/Kolkata).
Return only a JSON object in this format: 
{"due_date": "YYYY-MM-DDTHH:MM:SS+05:30", "description": "Short description of the deadline"}

Text snippet:
${text}
`;

  try {
    const result = await fastExtractJson(prompt, { privacyMode });
    return {
      due_date: result.due_date || null,
      description: result.description || text
    };
  } catch (error) {
    if (error instanceof PrivacyBlockedError || error?.code === 'PRIVACY_CLOUD_BLOCKED') {
      throw error;
    }
    console.error('[deadlineHandler] Failed to extract deadline:', error);
    return { due_date: null, description: text };
  }
}

function scheduleReminder(bot, chatId, dueDateStr, description, deadlineId) {
  const dueDate = new Date(dueDateStr);
  if (isNaN(dueDate.getTime()) || dueDate < new Date()) {
    console.log(`[deadlineHandler] Invalid or past date for scheduling: ${dueDateStr}`);
    return;
  }

  // Schedule a reminder 24 hours before the deadline
  const reminderTime = new Date(dueDate.getTime() - (24 * 60 * 60 * 1000));

  if (reminderTime > new Date()) {
    schedule.scheduleJob(reminderTime, async () => {
      try {
        await safeSendMarkdown(bot, chatId, `Heads up, *${description}* is due in 24 hours ⏰`);
        if (deadlineId) {
          await supabase.from('deadlines').update({ reminder_sent: true }).eq('id', deadlineId);
        }
      } catch (err) {
        console.error('[deadlineHandler] Failed to send reminder:', err);
      }
    });
    console.log(`[deadlineHandler] Scheduled reminder for ${reminderTime.toISOString()}`);
  } else if (dueDate > new Date()) {
    console.log(`[deadlineHandler] Reminder time already passed, firing immediately for: ${description}`);
    try {
      safeSendMarkdown(bot, chatId, `Quick reminder — *${description}* is coming up soon ⏰`).then(async () => {
        if (deadlineId) {
          await supabase.from('deadlines').update({ reminder_sent: true }).eq('id', deadlineId);
        }
      }).catch(e => console.error('[deadlineHandler] Immediate alert failed:', e.message));
    } catch (err) {
      console.error('[deadlineHandler] Failed to send immediate reminder:', err);
    }
  }
}

async function handleDeadline(bot, ctx, text, chatId) {
  try {
    const settings = await getGroupSettings(chatId);
    const privacyMode = settings.llm_privacy_mode;
    const allowCloudGuard = privacyMode !== 'local_only';

    const guard = await guardUntrustedInput(text, { allowCloudGuard, threshold: 0.75 });
    if (guard.blocked) {
      return ctx.reply('🛡️ Suspicious prompt-injection content blocked. Deadline was not saved.', {
        reply_to_message_id: ctx.message?.message_id
      });
    }

    const sanitizedText = settings.pii_redaction ? redactPii(text).sanitizedText : text;
    const { due_date, description } = await extractDeadlineInfo(sanitizedText, { privacyMode });
    const cleanDescription = settings.pii_redaction ? redactPii(description).sanitizedText : description;

    const { data, error } = await supabase
      .from('deadlines')
      .insert([
        { 
          chat_id: chatId, 
          due_date: due_date, 
          description: cleanDescription,
          original_text: sanitizedText
        }
      ])
      .select();

    if (error) {
      console.error('[deadlineHandler] Supabase insert error:', error);
    } else {
      console.log(`[deadlineHandler] Saved deadline: ${cleanDescription} due at ${due_date}`);
      
      const deadlineId = data && data.length > 0 ? data[0].id : null;

      if (due_date) {
        scheduleReminder(bot, chatId, due_date, cleanDescription, deadlineId);
      }

      invalidateChatCag(chatId);

      const formattedDate = due_date
        ? new Date(due_date).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
        : 'soon';

      await safeReplyMarkdown(ctx, `Got it — added deadline for *${cleanDescription}* (${formattedDate}) ⏰`, {
        reply_to_message_id: ctx.message?.message_id
      });
    }
  } catch (err) {
    if (err instanceof PrivacyBlockedError || err?.code === 'PRIVACY_CLOUD_BLOCKED') {
      return safeReplyMarkdown(
        ctx,
        '🔒 *Local AI is offline.* Under *Strict Local Only* mode, deadline extraction refused to send text to cloud APIs. Admin can change mode via `/privacy`.',
        { reply_to_message_id: ctx.message?.message_id }
      );
    }
    console.error('[deadlineHandler] Error handling deadline:', err);
  }
}

async function loadAndScheduleExistingDeadlines(bot) {
  try {
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('deadlines')
      .select('*')
      .gt('due_date', now)
      .eq('reminder_sent', false);

    if (error) {
      console.error('[deadlineHandler] Failed to load existing deadlines:', error);
      return;
    }

    if (data && data.length > 0) {
      console.log(`[deadlineHandler] Rehydrating ${data.length} pending deadlines...`);
      for (const deadline of data) {
        scheduleReminder(bot, deadline.chat_id, deadline.due_date, deadline.description, deadline.id);
      }
    }
  } catch (err) {
    console.error('[deadlineHandler] Error rehydrating deadlines:', err);
  }
}

module.exports = { handleDeadline, loadAndScheduleExistingDeadlines };
