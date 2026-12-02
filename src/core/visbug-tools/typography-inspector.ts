import { parseCssColor } from './a11y-inspector';

export interface TypographySnapshot {
  tag: string;
  fontFamily: string;
  fontStack: string;
  fontSize: string;
  lineHeight: string;
  fontWeight: string;
  fontWeightLabel: string;
  letterSpacing: string;
  colorHex: string;
  colorCss: string;
  colorOpacity?: number;
  textAlign: string;
  textTransform: string;
  charCount: number;
  wordCount: number;
}

const FONT_WEIGHT_LABELS: Record<number, string> = {
  100: 'Thin',
  200: 'ExtraLight',
  300: 'Light',
  400: 'Regular',
  500: 'Medium',
  600: 'SemiBold',
  700: 'Bold',
  800: 'ExtraBold',
  900: 'Black',
};

function formatPxValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'normal' || trimmed === 'none') return trimmed || 'normal';
  const pxMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)px$/i);
  if (pxMatch) {
    const num = Math.round(parseFloat(pxMatch[1]!) * 100) / 100;
    return `${num}px`;
  }
  return trimmed;
}

function formatLineHeight(rawLineHeight: string, rawFontSize: string): string {
  const lh = rawLineHeight.trim();
  if (!lh || lh === 'normal') return 'normal';
  const lhPx = parseFloat(lh);
  const fsPx = parseFloat(rawFontSize);
  if (Number.isFinite(lhPx) && lh.endsWith('px') && Number.isFinite(fsPx) && fsPx > 0) {
    const roundedPx = Math.round(lhPx * 100) / 100;
    const ratio = Math.round((lhPx / fsPx) * 100) / 100;
    return `${roundedPx}px (${ratio})`;
  }
  return formatPxValue(lh);
}

function formatFontWeight(raw: string): { weight: string; label: string } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'normal') return { weight: '400', label: 'Regular' };
  if (trimmed === 'bold') return { weight: '700', label: 'Bold' };
  const parsed = parseInt(trimmed, 10);
  if (Number.isFinite(parsed)) {
    const bucket = Math.min(900, Math.max(100, Math.round(parsed / 100) * 100));
    return {
      weight: String(parsed),
      label: FONT_WEIGHT_LABELS[bucket] ?? '',
    };
  }
  return { weight: trimmed || '400', label: '' };
}

function extractPrimaryFontFamily(fontStack: string): string {
  const first = fontStack.split(',')[0]?.trim() ?? '';
  return first.replace(/^["']|["']$/g, '') || 'system-ui';
}

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function inspectElementTypography(el: Element): TypographySnapshot {
  const cs = window.getComputedStyle(el);
  const fontStack = (cs.fontFamily || '').trim();
  const fontFamily = extractPrimaryFontFamily(fontStack);
  const fontSize = formatPxValue(cs.fontSize || '16px');
  const lineHeight = formatLineHeight(cs.lineHeight || 'normal', cs.fontSize || '16px');
  const { weight: fontWeight, label: fontWeightLabel } = formatFontWeight(cs.fontWeight || '400');

  const rawLetterSpacing = (cs.letterSpacing || 'normal').trim();
  const letterSpacing =
    rawLetterSpacing === '0px' || rawLetterSpacing === 'normal'
      ? 'normal'
      : formatPxValue(rawLetterSpacing);

  const colorCss = (cs.color || '#1d1d1f').trim();
  const parsedColor = parseCssColor(colorCss);
  const colorHex = parsedColor ? toHex(parsedColor.r, parsedColor.g, parsedColor.b) : colorCss;
  const colorOpacity =
    parsedColor && parsedColor.a < 0.995 ? Math.round(parsedColor.a * 100) : undefined;

  const textAlign = (cs.textAlign || 'start').trim();
  const textTransform = (cs.textTransform || 'none').trim();

  let rawText = '';
  if (el instanceof HTMLInputElement) {
    // Never measure or expose password field contents
    rawText = el.type === 'password' ? '' : el.value || el.placeholder || '';
  } else if (el instanceof HTMLTextAreaElement) {
    rawText = el.value || el.placeholder || '';
  } else if (el instanceof HTMLElement && typeof el.innerText === 'string' && el.innerText.length > 0) {
    rawText = el.innerText;
  } else {
    rawText = el.textContent ?? '';
  }
  const normalizedText = rawText.replace(/\s+/g, ' ').trim();
  const charCount = normalizedText.length;
  const wordCount = normalizedText ? normalizedText.split(/\s+/).length : 0;

  return {
    tag: el.tagName.toLowerCase(),
    fontFamily,
    fontStack: fontStack || fontFamily,
    fontSize,
    lineHeight,
    fontWeight,
    fontWeightLabel,
    letterSpacing,
    colorHex,
    colorCss,
    colorOpacity,
    textAlign,
    textTransform,
    charCount,
    wordCount,
  };
}
