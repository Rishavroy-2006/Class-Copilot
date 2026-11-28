// index.js — Unified launcher for WhatsApp and Telegram bots
const path = require('path');
const { fork } = require('child_process');
require('dotenv').config({ path: path.resolve(__dirname, '.env'), quiet: true });

const args = process.argv.slice(2);
const runWhatsappOnly = args.includes('--whatsapp');
const runTelegramOnly = args.includes('--telegram');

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
  launchBot('WhatsApp', 'whatsapp/index.js');
} else if (runTelegramOnly) {
  launchBot('Telegram', 'telegram/index.js');
} else {
  console.log('[launcher] Starting both WhatsApp and Telegram bots...');
  launchBot('WhatsApp', 'whatsapp/index.js');
  if (process.env.TELEGRAM_BOT_TOKEN) {
    launchBot('Telegram', 'telegram/index.js', {
      TELEGRAM_PORT: process.env.TELEGRAM_PORT || '10001',
    });
  } else {
    console.warn('[launcher] TELEGRAM_BOT_TOKEN not set — skipping Telegram bot.');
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
