'use client';

import React from 'react';
import Link from 'next/link';

export default function TelegramLockState({ message }: { message?: string | null }) {
  return (
    <div className="glass-panel border border-wa-green/20 p-8 sm:p-10 text-center max-w-xl mx-auto mt-10 rounded-2xl">
      <div className="w-14 h-14 mx-auto mb-5 rounded-2xl bg-wa-green/10 border border-wa-green/25 flex items-center justify-center text-2xl">
        🔐
      </div>
      <h2 className="font-display font-bold text-2xl text-text-primary mb-3">
        Telegram Group Verification Required
      </h2>
      <p className="text-sm text-text-secondary leading-relaxed mb-6">
        {message ||
          'Group notes, deadlines, and predictions are protected by Telegram Mini App HMAC verification and live group membership checks. Direct public database reads are disabled.'}
      </p>
      <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
        <Link
          href="/demo"
          className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-wa-green text-black font-semibold text-sm hover:opacity-90 transition-opacity"
        >
          Open Standalone Interactive Demo (Zero DB) →
        </Link>
        <Link
          href="/privacy"
          className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-border-subtle text-text-primary font-medium text-sm transition-colors"
        >
          Read Privacy Architecture
        </Link>
      </div>
      <p className="text-xs text-text-muted mt-5">
        Group member? Run <code className="text-wa-green font-mono">/dashboard</code> inside your Telegram study group to launch your verified view.
      </p>
    </div>
  );
}
