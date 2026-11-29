// index.js — Unified launcher for WhatsApp and Telegram bots
const path = require('path');
const { fork } = require('child_process');
require('dotenv').config({ path: path.resolve(__dirname, '.env'), quiet: true });

const args = process.argv.slice(2);
const runWhatsappOnly = args.includes('--whatsapp');
const runBoth = args.includes('--both');

const children = new Set();
let isShuttingDown = false;

function launchBot(name, scriptPath, extraEnv = {}, crashTimestamps = []) {
  if (isShuttingDown) return null;

  const child = fork(path.resolve(__dirname, scriptPath), [], {
    cwd: __dirname,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
  });

  children.add(child);

  child.on('exit', (code, signal) => {
    children.delete(child);
    console.log(`[launcher] ${name} exited (code=${code}, signal=${signal})`);

    if (!isShuttingDown && code !== 0) {
      const now = Date.now();
      const recentCrashes = crashTimestamps.filter((ts) => now - ts < 60000);
      recentCrashes.push(now);

      if (recentCrashes.length >= 5) {
        console.error(`[launcher] ${name} crashed ${recentCrashes.length} times within 60s — not restarting.`);
        return;
      }

      const delayMs = recentCrashes.length > 1 ? 5000 : 3000;
      console.log(`[launcher] Restarting ${name} in ${delayMs / 1000}s...`);
      setTimeout(() => launchBot(name, scriptPath, extraEnv, recentCrashes), delayMs);
    }
  });

  return child;
}

if (runWhatsappOnly) {
  console.log('[launcher] Starting archived WhatsApp bot (--whatsapp)...');
  launchBot('WhatsApp', 'whatsapp/index.js');
} else if (runBoth) {
  console.log('[launcher] Starting both Telegram and archived WhatsApp bots...');
  if (process.env.TELEGRAM_BOT_TOKEN) {
    launchBot('Telegram', 'telegram/index.js', {
      TELEGRAM_PORT: process.env.TELEGRAM_PORT || '10001',
    });
  }
  launchBot('WhatsApp', 'whatsapp/index.js');
} else {
  console.log('[launcher] Starting Class Copilot Telegram Bot (WhatsApp bridge isolated in whatsapp/)...');
  if (process.env.TELEGRAM_BOT_TOKEN) {
    launchBot('Telegram', 'telegram/index.js', {
      TELEGRAM_PORT: process.env.TELEGRAM_PORT || '10001',
    });
  } else {
    console.error('[launcher] TELEGRAM_BOT_TOKEN not set in .env!');
    process.exit(1);
  }
}

function shutdownAll() {
  isShuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGINT');
    }
  }
  setTimeout(() => process.exit(0), 3500);
}

process.on('SIGINT', shutdownAll);
process.on('SIGTERM', shutdownAll);
