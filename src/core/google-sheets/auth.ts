import { getEffectiveGoogleConfig } from './config';
import { GOOGLE_DRIVE_FILE_SCOPE, type GoogleAuthState } from './types';

export const GOOGLE_AUTH_STORAGE_KEY = 'zspect_google_auth';

export class GoogleAuthError extends Error {
  readonly code:
    | 'MISSING_CLIENT_ID'
    | 'NOT_SIGNED_IN'
    | 'TOKEN_EXPIRED'
    | 'CANCELLED'
    | 'STATE_MISMATCH'
    | 'OAUTH_ERROR'
    | 'IDENTITY_UNAVAILABLE';

  constructor(code: GoogleAuthError['code'], message: string) {
    super(message);
    this.name = 'GoogleAuthError';
    this.code = code;
  }
}

export function generateNonce(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLength; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildGoogleAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  prompt?: 'consent' | 'select_account' | 'none';
  loginHint?: string;
}): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'token');
  url.searchParams.set('scope', GOOGLE_DRIVE_FILE_SCOPE);
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('state', params.state);
  if (params.prompt) {
    url.searchParams.set('prompt', params.prompt);
  }
  if (params.loginHint) {
    url.searchParams.set('login_hint', params.loginHint);
  }
  return url.toString();
}

export interface ParsedOAuthResult {
  accessToken: string;
  expiresInSec: number;
  scope: string;
  state: string;
}

export function parseOAuthRedirectFragment(
  redirectUrl: string,
  expectedState: string,
): ParsedOAuthResult {
  let parsed: URL;
  try {
    parsed = new URL(redirectUrl);
  } catch {
    throw new GoogleAuthError('OAUTH_ERROR', 'Invalid OAuth redirect URL returned by browser.');
  }

  const fragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  const searchFallback = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
  const params = new URLSearchParams(fragment || searchFallback);

  const oauthErr = params.get('error');
  if (oauthErr) {
    const desc = params.get('error_description') || oauthErr;
    if (oauthErr === 'access_denied') {
      throw new GoogleAuthError('CANCELLED', 'Google sign-in was cancelled or access was denied.');
    }
    throw new GoogleAuthError('OAUTH_ERROR', `Google OAuth error: ${desc}`);
  }

  const returnedState = params.get('state') ?? '';
  if (!returnedState || returnedState !== expectedState) {
    throw new GoogleAuthError(
      'STATE_MISMATCH',
      'OAuth state verification failed. Please retry signing in.',
    );
  }

  const accessToken = params.get('access_token') ?? '';
  if (!accessToken) {
    throw new GoogleAuthError('OAUTH_ERROR', 'No access token returned by Google OAuth.');
  }

  const expiresInRaw = parseInt(params.get('expires_in') ?? '3600', 10);
  const expiresInSec = Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 3600;
  const scope = params.get('scope') || GOOGLE_DRIVE_FILE_SCOPE;

  return {
    accessToken,
    expiresInSec,
    scope,
    state: returnedState,
  };
}

export async function loadStoredAuth(): Promise<GoogleAuthState | null> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const res = await chrome.storage.local.get(GOOGLE_AUTH_STORAGE_KEY);
    const saved = res[GOOGLE_AUTH_STORAGE_KEY] as GoogleAuthState | undefined;
    if (saved && typeof saved.accessToken === 'string' && saved.accessToken.length > 0) {
      return saved;
    }
  }
  return null;
}

export async function saveStoredAuth(state: GoogleAuthState | null): Promise<void> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    if (!state) {
      await chrome.storage.local.remove(GOOGLE_AUTH_STORAGE_KEY);
    } else {
      await chrome.storage.local.set({ [GOOGLE_AUTH_STORAGE_KEY]: state });
    }
  }
}

async function fetchDriveUserProfile(
  accessToken: string,
): Promise<{ email?: string; name?: string; picture?: string }> {
  try {
    const res = await fetch(
      'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink)',
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    );
    if (!res.ok) return {};
    const data = (await res.json()) as {
      user?: { displayName?: string; emailAddress?: string; photoLink?: string };
    };
    return {
      email: data.user?.emailAddress,
      name: data.user?.displayName,
      picture: data.user?.photoLink,
    };
  } catch {
    return {};
  }
}

async function launchWebAuthFlowAsync(options: {
  url: string;
  interactive: boolean;
}): Promise<string> {
  if (typeof chrome === 'undefined' || !chrome.identity?.launchWebAuthFlow) {
    throw new GoogleAuthError(
      'IDENTITY_UNAVAILABLE',
      'chrome.identity API is unavailable in this browser context.',
    );
  }

  return new Promise<string>((resolve, reject) => {
    chrome.identity.launchWebAuthFlow(options, (responseUrl) => {
      const lastErr = chrome.runtime.lastError;
      if (lastErr) {
        const msg = lastErr.message || 'OAuth flow failed';
        if (
          msg.toLowerCase().includes('canceled') ||
          msg.toLowerCase().includes('cancelled') ||
          msg.toLowerCase().includes('user did not approve')
        ) {
          reject(new GoogleAuthError('CANCELLED', 'Google sign-in was cancelled.'));
          return;
        }
        reject(new GoogleAuthError('OAUTH_ERROR', msg));
        return;
      }
      if (!responseUrl) {
        reject(new GoogleAuthError('CANCELLED', 'Google sign-in returned no response.'));
        return;
      }
      resolve(responseUrl);
    });
  });
}

export async function signInWithGoogle(options?: {
  interactive?: boolean;
  loginHint?: string;
}): Promise<GoogleAuthState> {
  const interactive = options?.interactive ?? true;
  const config = await getEffectiveGoogleConfig();
  if (!config.clientId) {
    throw new GoogleAuthError(
      'MISSING_CLIENT_ID',
      'Google OAuth is not configured in this build. Set VITE_GOOGLE_CLIENT_ID in .env and rebuild.',
    );
  }

  const stateNonce = generateNonce(16);
  const authUrl = buildGoogleAuthUrl({
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    state: stateNonce,
    prompt: interactive ? 'select_account' : 'none',
    loginHint: options?.loginHint,
  });

  const redirectUrl = await launchWebAuthFlowAsync({
    url: authUrl,
    interactive,
  });

  const parsed = parseOAuthRedirectFragment(redirectUrl, stateNonce);
  const existing = await loadStoredAuth();
  const profile = await fetchDriveUserProfile(parsed.accessToken);

  const nextState: GoogleAuthState = {
    accessToken: parsed.accessToken,
    expiresAt: Date.now() + parsed.expiresInSec * 1000,
    scope: parsed.scope,
    clientIdUsed: config.clientId,
    email: profile.email ?? existing?.email,
    name: profile.name ?? existing?.name,
    picture: profile.picture ?? existing?.picture,
  };

  await saveStoredAuth(nextState);
  return nextState;
}

let inFlightSilentRefresh: Promise<GoogleAuthState> | null = null;

export async function getValidAccessToken(options?: {
  forceRefresh?: boolean;
  allowSilentRefresh?: boolean;
}): Promise<string> {
  const config = await getEffectiveGoogleConfig();
  const stored = await loadStoredAuth();

  if (!stored) {
    throw new GoogleAuthError('NOT_SIGNED_IN', 'Not signed in to Google.');
  }

  if (config.clientId && stored.clientIdUsed && stored.clientIdUsed !== config.clientId) {
    throw new GoogleAuthError(
      'TOKEN_EXPIRED',
      'Google OAuth Client ID changed. Please sign in again.',
    );
  }

  const bufferMs = 120_000;
  const stillValid = !options?.forceRefresh && stored.expiresAt - Date.now() > bufferMs;
  if (stillValid) {
    return stored.accessToken;
  }

  if (options?.allowSilentRefresh === false) {
    throw new GoogleAuthError('TOKEN_EXPIRED', 'Google session expired. Please reconnect.');
  }

  if (!inFlightSilentRefresh) {
    inFlightSilentRefresh = signInWithGoogle({
      interactive: false,
      loginHint: stored.email,
    }).finally(() => {
      inFlightSilentRefresh = null;
    });
  }

  try {
    const refreshed = await inFlightSilentRefresh;
    return refreshed.accessToken;
  } catch {
    throw new GoogleAuthError('TOKEN_EXPIRED', 'Google session expired. Please sign in again.');
  }
}

export async function signOutGoogle(): Promise<void> {
  const stored = await loadStoredAuth();
  await saveStoredAuth(null);
  if (stored?.accessToken) {
    try {
      await fetch(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(stored.accessToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        },
      );
    } catch {
      // Best-effort revocation; local session is already cleared
    }
  }
}
