import {
  DEFAULT_PICKER_BRIDGE_URL,
  type EffectiveGoogleConfig,
} from './types';

function readBuildGoogleDefaults(): {
  clientId: string;
  apiKey: string;
  appId: string;
  pickerUrl: string;
} {
  // Static dot-access ensures Vite inlines only these explicit VITE_* variables at build time
  const clientId = String(import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '').trim();
  const apiKey = String(import.meta.env.VITE_GOOGLE_API_KEY ?? '').trim();
  const appId = String(import.meta.env.VITE_GOOGLE_APP_ID ?? '').trim();
  const pickerUrl = String(import.meta.env.VITE_GOOGLE_PICKER_URL ?? '').trim();
  return { clientId, apiKey, appId, pickerUrl };
}

export function extractAppIdFromClientId(clientId: string): string {
  const trimmed = clientId.trim();
  const match = trimmed.match(/^(\d{6,20})-/);
  return match?.[1] ?? '';
}

export function getExtensionRedirectUri(): string {
  if (typeof chrome !== 'undefined' && chrome.identity?.getRedirectURL) {
    return chrome.identity.getRedirectURL();
  }
  return 'https://<extension-id>.chromiumapp.org/';
}

export async function getEffectiveGoogleConfig(): Promise<EffectiveGoogleConfig> {
  const buildDefaults = readBuildGoogleDefaults();
  const clientId = buildDefaults.clientId;
  const apiKey = buildDefaults.apiKey;
  const appId = buildDefaults.appId || extractAppIdFromClientId(clientId);

  return {
    clientId,
    apiKey,
    appId,
    pickerBridgeUrl: buildDefaults.pickerUrl || DEFAULT_PICKER_BRIDGE_URL,
    configured: Boolean(clientId),
    redirectUri: getExtensionRedirectUri(),
  };
}
