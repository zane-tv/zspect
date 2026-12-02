import { generateNonce } from './auth';
import { getEffectiveGoogleConfig } from './config';

export type PickerBridgeResult =
  | {
      status: 'picked';
      fileId: string;
      fileName: string;
      url?: string;
    }
  | {
      status: 'cancelled';
    };

export function buildPickerBridgeUrl(params: {
  bridgeBaseUrl: string;
  accessToken: string;
  apiKey?: string;
  appId?: string;
  state: string;
  extId?: string;
  locale?: 'en' | 'vi';
}): string {
  const base = params.bridgeBaseUrl.replace(/#.*$/, '');
  const hashParams = new URLSearchParams();
  hashParams.set('token', params.accessToken);
  if (params.apiKey) hashParams.set('apiKey', params.apiKey);
  if (params.appId) hashParams.set('appId', params.appId);
  hashParams.set('state', params.state);
  if (params.extId) hashParams.set('extId', params.extId);
  if (params.locale) hashParams.set('locale', params.locale);
  return `${base}#${hashParams.toString()}`;
}

function normalizeBridgePathname(pathname: string): string {
  return pathname.replace(/\/index\.html$/i, '').replace(/\/+$/, '') || '/';
}

type RawPickerBridgePayload = {
  state?: string;
  status?: string;
  fileId?: string;
  fileName?: string;
  url?: string;
  message?: string;
};

type ParsedPickerOutcome =
  | { ok: true; result: PickerBridgeResult }
  | { ok: false; error: string };

function validatePickerPayloadObject(
  parsed: RawPickerBridgePayload | null | undefined,
  expectedState: string,
): ParsedPickerOutcome {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Malformed Google Picker result payload.' };
  }

  if (parsed.state !== expectedState) {
    return { ok: false, error: 'Google Picker state verification failed.' };
  }

  if (parsed.status === 'cancelled') {
    return { ok: true, result: { status: 'cancelled' } };
  }

  if (parsed.status === 'error') {
    return { ok: false, error: parsed.message || 'Google Picker failed to load.' };
  }

  if (parsed.status === 'picked' && parsed.fileId) {
    return {
      ok: true,
      result: {
        status: 'picked',
        fileId: parsed.fileId,
        fileName: parsed.fileName || 'Untitled Spreadsheet',
        url: parsed.url,
      },
    };
  }

  return { ok: false, error: 'Unexpected Google Picker response.' };
}

function parsePickerPayloadJson(
  rawPayload: string,
  expectedState: string,
): ParsedPickerOutcome {
  try {
    const parsed = JSON.parse(rawPayload) as RawPickerBridgePayload;
    return validatePickerPayloadObject(parsed, expectedState);
  } catch {
    return { ok: false, error: 'Malformed Google Picker result payload.' };
  }
}

function isSameBridgePage(candidateUrl: string, bridgeBaseUrl: string): URL | null {
  let tabParsed: URL;
  let baseParsed: URL;
  try {
    tabParsed = new URL(candidateUrl);
    baseParsed = new URL(bridgeBaseUrl);
  } catch {
    return null;
  }

  if (tabParsed.origin !== baseParsed.origin) return null;
  if (normalizeBridgePathname(tabParsed.pathname) !== normalizeBridgePathname(baseParsed.pathname)) {
    return null;
  }
  return tabParsed;
}

export function parsePickerResultHash(
  tabUrl: string,
  bridgeBaseUrl: string,
  expectedState: string,
): ParsedPickerOutcome | null {
  const tabParsed = isSameBridgePage(tabUrl, bridgeBaseUrl);
  if (!tabParsed) return null;

  const hash = tabParsed.hash.startsWith('#') ? tabParsed.hash.slice(1) : tabParsed.hash;
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const rawPayload = params.get('zspect_result');
  if (!rawPayload) return null;

  return parsePickerPayloadJson(rawPayload, expectedState);
}

export function parsePickerDomSnapshot(
  snapshot: { href?: string; datasetResult?: string } | null | undefined,
  bridgeBaseUrl: string,
  expectedState: string,
): ParsedPickerOutcome | null {
  if (!snapshot?.href) return null;
  if (!isSameBridgePage(snapshot.href, bridgeBaseUrl)) return null;

  const fromHash = parsePickerResultHash(snapshot.href, bridgeBaseUrl, expectedState);
  if (fromHash) return fromHash;

  if (snapshot.datasetResult && snapshot.datasetResult.trim()) {
    return parsePickerPayloadJson(snapshot.datasetResult, expectedState);
  }
  return null;
}

interface PendingExternalPickerSession {
  bridgeBaseUrl: string;
  state: string;
  popupTabId: number;
  deliver: (outcome: ParsedPickerOutcome) => void;
}

const pendingExternalPickers = new Map<string, PendingExternalPickerSession>();

/**
 * Handles MV3 `chrome.runtime.onMessageExternal` messages from the static Picker Bridge page.
 * Works with ZERO host_permissions (`origins: []`) and ZERO `tabs` permission.
 */
export function handleExternalPickerMessage(
  message: unknown,
  sender: { url?: string; origin?: string; tab?: { id?: number } },
  sendResponse: (response?: unknown) => void,
): boolean {
  if (!message || typeof message !== 'object') return false;
  const msg = message as { type?: string; payload?: RawPickerBridgePayload };
  if (msg.type !== 'ZSPECT_PICKER_BRIDGE_RESULT' || !msg.payload) return false;

  const state = typeof msg.payload.state === 'string' ? msg.payload.state : '';
  const pending = pendingExternalPickers.get(state);
  if (!pending) {
    sendResponse({ ok: false, error: 'No active picker session for state.' });
    return false;
  }

  const senderUrl = sender.url || '';
  if (!senderUrl || !isSameBridgePage(senderUrl, pending.bridgeBaseUrl)) {
    sendResponse({ ok: false, error: 'Unauthorized picker sender.' });
    return false;
  }

  if (sender.tab?.id !== undefined && sender.tab.id !== pending.popupTabId) {
    sendResponse({ ok: false, error: 'Unexpected picker tab.' });
    return false;
  }

  const outcome = validatePickerPayloadObject(msg.payload, pending.state);
  pending.deliver(outcome);
  sendResponse({ ok: true });
  return false;
}

export async function openGoogleSpreadsheetPicker(
  accessToken: string,
  locale: 'en' | 'vi' = 'en',
): Promise<PickerBridgeResult> {
  if (typeof chrome === 'undefined' || !chrome.windows?.create) {
    throw new Error('Browser windows API is unavailable.');
  }

  const config = await getEffectiveGoogleConfig();
  const state = generateNonce(16);
  const extId = chrome.runtime?.id;
  const bridgeUrlWithCacheKey = (() => {
    try {
      const u = new URL(config.pickerBridgeUrl);
      u.searchParams.set('v', '2');
      return u.toString();
    } catch {
      return config.pickerBridgeUrl;
    }
  })();

  const pickerUrl = buildPickerBridgeUrl({
    bridgeBaseUrl: bridgeUrlWithCacheKey,
    accessToken,
    apiKey: config.apiKey,
    appId: config.appId,
    state,
    extId,
    locale,
  });

  const createdWin = await chrome.windows.create({
    url: pickerUrl,
    type: 'popup',
    width: 940,
    height: 680,
    focused: true,
  });

  const popupWindowId = createdWin?.id;
  const popupTabId = createdWin?.tabs?.[0]?.id;

  if (popupWindowId === undefined || popupTabId === undefined) {
    throw new Error('Could not open Google Picker popup window.');
  }

  return new Promise<PickerBridgeResult>((resolve, reject) => {
    let settled = false;
    let pollInFlight = false;

    const cleanup = () => {
      pendingExternalPickers.delete(state);
      chrome.tabs?.onUpdated?.removeListener(onTabUpdated);
      chrome.windows?.onRemoved?.removeListener(onWindowRemoved);
      clearInterval(pollTimer);
      clearTimeout(timeoutId);
    };

    const finish = (cb: () => void, closePopup = true) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (closePopup) {
        chrome.windows.remove(popupWindowId).catch(() => {});
      }
      cb();
    };

    const handleParsed = (parsed: ParsedPickerOutcome | null): boolean => {
      if (!parsed) return false;
      if (parsed.ok) {
        finish(() => resolve(parsed.result), true);
      } else {
        finish(() => reject(new Error(parsed.error)), true);
      }
      return true;
    };

    pendingExternalPickers.set(state, {
      bridgeBaseUrl: config.pickerBridgeUrl,
      state,
      popupTabId,
      deliver: (outcome) => {
        handleParsed(outcome);
      },
    });

    const onTabUpdated = (
      tabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab: chrome.tabs.Tab,
    ) => {
      if (settled || tabId !== popupTabId) return;
      const candidateUrl = changeInfo.url || tab.url;
      if (!candidateUrl) return;
      handleParsed(parsePickerResultHash(candidateUrl, config.pickerBridgeUrl, state));
    };

    const onWindowRemoved = (windowId: number) => {
      if (windowId !== popupWindowId) return;
      finish(() => resolve({ status: 'cancelled' }), false);
    };

    const pollPopup = async () => {
      if (settled || pollInFlight) return;
      pollInFlight = true;
      try {
        if (chrome.tabs?.get) {
          let tab: chrome.tabs.Tab | undefined;
          try {
            tab = await chrome.tabs.get(popupTabId);
          } catch {
            // Popup tab/window was closed before onWindowRemoved arrived
            finish(() => resolve({ status: 'cancelled' }), false);
            return;
          }
          if (tab?.url && handleParsed(parsePickerResultHash(tab.url, config.pickerBridgeUrl, state))) {
            return;
          }
        }

        // Reliable MV3 fallback: Chromium does not always fire chrome.tabs.onUpdated for
        // same-document location.hash mutations inside popups, so read location.href and
        // data-zspect-result directly from the bridge tab while keeping the SW awake.
        if (chrome.scripting?.executeScript) {
          try {
            const injected = await chrome.scripting.executeScript({
              target: { tabId: popupTabId },
              func: () => ({
                href: window.location.href,
                datasetResult: document.documentElement?.getAttribute('data-zspect-result') || '',
              }),
            });
            const snapshot = injected?.[0]?.result as
              | { href?: string; datasetResult?: string }
              | undefined;
            handleParsed(parsePickerDomSnapshot(snapshot, config.pickerBridgeUrl, state));
          } catch {
            // Tab may still be loading or navigating; retry on next poll tick
          }
        }
      } finally {
        pollInFlight = false;
      }
    };

    const timeoutId = setTimeout(() => {
      finish(() => reject(new Error('Google Picker timed out. Please try again.')), true);
    }, 5 * 60 * 1000);

    chrome.tabs?.onUpdated?.addListener(onTabUpdated);
    chrome.windows?.onRemoved?.addListener(onWindowRemoved);
    const pollTimer = setInterval(() => {
      void pollPopup();
    }, 350);

    // Run one immediate check in case result was emitted before listeners attached
    void pollPopup();
  });
}
