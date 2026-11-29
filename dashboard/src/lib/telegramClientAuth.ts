'use client';

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        initData?: string;
        initDataUnsafe?: {
          start_param?: string;
          user?: { id?: number; username?: string; first_name?: string };
          chat?: { id?: number };
        };
        ready?: () => void;
        expand?: () => void;
      };
    };
  }
}

const SESSION_STORAGE_KEY = 'cc_tg_bearer';

export interface DashboardAuthResult {
  authenticated: boolean;
  chatId?: string;
  token?: string;
  error?: string;
}

/**
 * Authenticates the Telegram Mini App against /api/telegram/auth using signed
 * window.Telegram.WebApp.initData, or reuses an active signed session token.
 * Zero direct Supabase client credentials are ever used in the browser.
 */
export async function ensureTelegramDashboardSession(): Promise<DashboardAuthResult> {
  try {
    const webApp = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
    webApp?.ready?.();
    webApp?.expand?.();

    const storedToken = typeof window !== 'undefined' ? window.sessionStorage.getItem(SESSION_STORAGE_KEY) : null;
    const initData = webApp?.initData || '';
    const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const queryChatId = urlParams?.get('chat_id') || null;
    const startParam = webApp?.initDataUnsafe?.start_param || '';
    const startMatch = startParam.match(/^(?:dash_)?(-?\d+)$/);
    const resolvedChatId = queryChatId || (startMatch ? startMatch[1] : null);

    if (initData) {
      const authRes = await fetch('/api/telegram/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData, chatId: resolvedChatId }),
      });
      const data = await authRes.json();
      if (authRes.ok && data.authenticated) {
        if (data.sessionToken) {
          window.sessionStorage.setItem(SESSION_STORAGE_KEY, data.sessionToken);
        }
        return { authenticated: true, chatId: data.chatId, token: data.sessionToken };
      }
      return { authenticated: false, error: data.error || 'Telegram group verification failed.' };
    }

    // Fallback: verify existing signed cookie or sessionStorage token
    const headers: Record<string, string> = {};
    if (storedToken) headers.Authorization = `Bearer ${storedToken}`;
    const checkRes = await fetch('/api/telegram/auth', { headers });
    if (checkRes.ok) {
      const data = await checkRes.json();
      if (data.authenticated) {
        return { authenticated: true, chatId: data.chatId, token: storedToken || undefined };
      }
    }

    return {
      authenticated: false,
      error: 'Telegram group verification is required. Open /dashboard inside your Telegram group, or launch the zero-DB Interactive Demo.',
    };
  } catch (err: unknown) {
    return {
      authenticated: false,
      error: err instanceof Error ? err.message : 'Unable to verify Telegram session.',
    };
  }
}

export async function fetchAuthenticatedDashboardData<T>(endpoint: string, token?: string): Promise<T> {
  const activeToken =
    token || (typeof window !== 'undefined' ? window.sessionStorage.getItem(SESSION_STORAGE_KEY) : null);
  const headers: Record<string, string> = {};
  if (activeToken) headers.Authorization = `Bearer ${activeToken}`;

  const res = await fetch(endpoint, { headers, cache: 'no-store' });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}
