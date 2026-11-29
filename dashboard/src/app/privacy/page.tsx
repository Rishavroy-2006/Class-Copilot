import React from 'react';
import Link from 'next/link';

export default function PrivacyPolicyPage() {
  return (
    <main className="flex-1 max-w-4xl w-full mx-auto px-4 py-10 space-y-8">
      <div className="glass-panel p-8 rounded-2xl border border-border-subtle space-y-6">
        <div className="space-y-2 border-b border-border-subtle pb-5">
          <span className="inline-block text-xs font-bold uppercase tracking-wider px-3 py-1 rounded-full bg-wa-green/10 text-wa-green border border-wa-green/20">
            Privacy & Security Architecture
          </span>
          <h1 className="font-display font-extrabold text-3xl text-text-primary">
            Class Copilot Privacy Policy
          </h1>
          <p className="text-sm text-text-secondary">
            Telegram-first design built around zero passive eavesdropping, PII scrubbing, group isolation, and instant erasure.
          </p>
        </div>

        <section className="space-y-2">
          <h2 className="font-display font-bold text-lg text-text-primary">1. Zero Passive Eavesdropping</h2>
          <p className="text-sm text-text-secondary leading-relaxed">
            Class Copilot operates in Telegram BotFather Privacy Mode and defaults every group to Strict Commands Mode. Casual group conversations never leave Telegram&apos;s servers unless an admin explicitly opts into Auto-Capture or a member invokes <code className="text-wa-green">/save</code>, <code className="text-wa-green">/ask</code>, <code className="text-wa-green">/cag</code>, <code className="text-wa-green">/deadline</code>, or mentions the bot.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="font-display font-bold text-lg text-text-primary">2. Pre-Storage PII Scrubbing & Injection Defense</h2>
          <p className="text-sm text-text-secondary leading-relaxed">
            Before any uploaded PDF, spreadsheet, or note is indexed or sent to an LLM, Class Copilot strips emails, phone numbers, Aadhaar/PAN IDs, and API tokens, and scans for indirect prompt-injection payloads (English &amp; Hinglish). Raw PDF binaries are never saved.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="font-display font-bold text-lg text-text-primary">3. AI Routing Controls (/privacy)</h2>
          <p className="text-sm text-text-secondary leading-relaxed">
            Groups default to always-on Cloud AI (Gemini / Groq) for seamless mobile usage. Group admins can run <code className="text-wa-green">/privacy</code> anytime to switch to Hybrid mode or Strict Local-Only fail-closed mode when connected to private local inference.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="font-display font-bold text-lg text-text-primary">4. Group-Scoped Isolation & Right to Erasure</h2>
          <p className="text-sm text-text-secondary leading-relaxed">
            Every record is strictly partitioned by <code className="text-wa-green">chat_id</code>. Direct anonymous database reads are disabled via Row Level Security; web dashboard access requires cryptographic Telegram Mini App <code className="text-wa-green">initData</code> verification and live <code className="text-wa-green">getChatMember</code> membership checks. Members can erase their own notes via <code className="text-wa-green">/forget_mine</code>, and admins can wipe all group data via <code className="text-wa-green">/forget</code>. Notes carry a default 120-day semester retention TTL.
          </p>
        </section>

        <div className="pt-4 border-t border-border-subtle flex flex-wrap gap-3">
          <Link
            href="/demo"
            className="px-4 py-2 rounded-xl bg-wa-green text-black font-semibold text-sm hover:opacity-90 transition-opacity"
          >
            Try Zero-DB Interactive Demo
          </Link>
          <Link
            href="/dashboard/notes"
            className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-border-subtle text-sm font-medium text-text-primary transition-colors"
          >
            Verified Group Dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
