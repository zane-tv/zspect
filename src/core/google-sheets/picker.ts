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
  locale?: 'en' | 'vi';
}): string {
  const base = params.bridgeBaseUrl.replace(/#.*$/, '');
  const hashParams = new URLSearchParams();
  hashParams.set('token', params.accessToken);
  if (params.apiKey) hashParams.set('apiKey', params.apiKey);
  if (params.appId) hashParams.set('appId', params.appId);
  hashParams.set('state', params.state);
  if (params.locale) hashParams.set('locale', params.locale);
  return `${base}#${hashParams.toString()}`;
}

function normalizeBridgePathname(pathname: string): string {
  return pathname.replace(/\/index\.html$/i, '').replace(/\/+$/, '') || '/';
}

export function parsePickerResultHash(
  tabUrl: string,
  bridgeBaseUrl: string,
  expectedState: string,
): ({ ok: true; result: PickerBridgeResult } | { ok: false; error: string }) | null {
  let tabParsed: URL;
  let baseParsed: URL;
  try {
    tabParsed = new URL(tabUrl);
    baseParsed = new URL(bridgeBaseUrl);
  } catch {
    return null;
  }

  if (tabParsed.origin !== baseParsed.origin) return null;
  if (normalizeBridgePathname(tabParsed.pathname) !== normalizeBridgePathname(baseParsed.pathname)) {
    return null;
  }

  const hash = tabParsed.hash.startsWith('#') ? tabParsed.hash.slice(1) : tabParsed.hash;
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const rawPayload = params.get('zspect_result');
  if (!rawPayload) return null;

  try {
    const parsed = JSON.parse(rawPayload) as {
      state?: string;
      status?: string;
      fileId?: string;
      fileName?: string;
      url?: string;
      message?: string;
    };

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
  } catch {
    return { ok: false, error: 'Malformed Google Picker result payload.' };
  }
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
  const pickerUrl = buildPickerBridgeUrl({
    bridgeBaseUrl: config.pickerBridgeUrl,
    accessToken,
    apiKey: config.apiKey,
    appId: config.appId,
    state,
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

    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onTabUpdated);
      chrome.windows.onRemoved.removeListener(onWindowRemoved);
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

    const onTabUpdated = (
      tabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab: chrome.tabs.Tab,
    ) => {
      if (tabId !== popupTabId) return;
      const candidateUrl = changeInfo.url || tab.url;
      if (!candidateUrl) return;

      const parsed = parsePickerResultHash(candidateUrl, config.pickerBridgeUrl, state);
      if (!parsed) return;

      if (parsed.ok) {
        finish(() => resolve(parsed.result), true);
      } else {
        finish(() => reject(new Error(parsed.error)), true);
      }
    };

    const onWindowRemoved = (windowId: number) => {
      if (windowId !== popupWindowId) return;
      finish(() => resolve({ status: 'cancelled' }), false);
    };

    const timeoutId = setTimeout(() => {
      finish(() => reject(new Error('Google Picker timed out. Please try again.')), true);
    }, 5 * 60 * 1000);

    chrome.tabs.onUpdated.addListener(onTabUpdated);
    chrome.windows.onRemoved.addListener(onWindowRemoved);

    // Check current tab URL immediately in case the bridge emitted a result before listener attached
    chrome.tabs
      .get(popupTabId)
      .then((tab) => {
        if (tab?.url) {
          onTabUpdated(popupTabId, { url: tab.url }, tab);
        }
      })
      .catch(() => {});
  });
}
