import type { PinRecord, PinSeverity, PinStatus, PinType, ReferenceDNA } from '@/types/zspect';
import type { SyncedPinFields } from './types';

export const DEFAULT_MAIN_TAB_NAME = 'Feedback & Bug List';
export const DEFAULT_TECH_TAB_NAME = 'Technical Context';

export type SheetSemanticColumn =
  | 'id'
  | 'type'
  | 'severity'
  | 'status'
  | 'assignee'
  | 'page'
  | 'target'
  | 'note'
  | 'devNote'
  | 'diagnostics'
  | 'screenshot'
  | 'pinId'
  | 'updatedAt';

export const STANDARD_COLUMN_ORDER: readonly SheetSemanticColumn[] = [
  'id',
  'type',
  'severity',
  'status',
  'assignee',
  'page',
  'target',
  'note',
  'devNote',
  'diagnostics',
  'screenshot',
  'pinId',
  'updatedAt',
] as const;

export const STANDARD_HEADERS_EN: Record<SheetSemanticColumn, string> = {
  id: 'ID',
  type: 'Type',
  severity: 'Severity',
  status: 'Status',
  assignee: 'Assignee',
  page: 'Page URL & Viewport',
  target: 'Component / Selector',
  note: 'Note',
  devNote: 'Dev Note',
  diagnostics: 'Diff & Diagnostics',
  screenshot: 'Screenshot',
  pinId: '_pin_id',
  updatedAt: '_updated_at',
};

export const STANDARD_HEADERS_VI: Record<SheetSemanticColumn, string> = {
  id: 'Mã',
  type: 'Phân loại',
  severity: 'Mức độ',
  status: 'Trạng thái',
  assignee: 'Người xử lý',
  page: 'Trang & Màn hình',
  target: 'Component / Selector',
  note: 'Ghi chú / Feedback',
  devNote: 'Ghi chú Dev',
  diagnostics: 'Diff & Chẩn đoán',
  screenshot: 'Ảnh minh họa',
  pinId: '_pin_id',
  updatedAt: '_updated_at',
};

export const TECH_TAB_HEADERS = [
  'ID',
  'Source File',
  'Tailwind Hint',
  'Computed CSS',
  'Clean HTML',
  'Full Console & Network Logs',
  '_pin_id',
] as const;

export const REQUIRED_EXISTING_TAB_COLUMNS: readonly SheetSemanticColumn[] = [
  'type',
  'severity',
  'status',
  'assignee',
  'note',
  'devNote',
  'pinId',
  'updatedAt',
] as const;

const HEADER_ALIASES: Record<SheetSemanticColumn, string[]> = {
  id: ['id', '#', 'code', 'mã', 'pin', 'pin id'],
  type: ['type', 'category', 'kind', 'phân loại', 'loại'],
  severity: ['severity', 'priority', 'mức độ', 'ưu tiên'],
  status: ['status', 'state', 'trạng thái'],
  assignee: ['assignee', 'owner', 'assigned to', 'người xử lý', 'phụ trách'],
  page: ['page url & viewport', 'page url', 'url', 'page', 'trang & màn hình', 'trang'],
  target: ['component / selector', 'component', 'selector', 'target', 'element'],
  note: [
    'note',
    'notes',
    'feedback',
    'feedback & proposed changes',
    'description',
    'issue',
    'title',
    'summary',
    'ghi chú / feedback',
    'ghi chú',
    'mô tả',
    'nội dung feedback & đề xuất',
  ],
  devNote: ['dev note', 'dev notes', 'developer note', 'resolution', 'ghi chú dev', 'fix note'],
  diagnostics: [
    'diff & diagnostics',
    'diagnostics',
    'console / api / a11y',
    'steps & diagnostics',
    'details',
    'diff & chẩn đoán',
  ],
  screenshot: ['screenshot', 'image', 'thumbnail', 'ảnh minh họa', 'ảnh'],
  pinId: ['_pin_id', 'zspect_pin_id'],
  updatedAt: ['_updated_at', 'zspect_updated_at'],
};

export type SheetColumnMap = Partial<Record<SheetSemanticColumn, number>>;

export function colIndexToA1(zeroBasedIndex: number): string {
  let n = zeroBasedIndex + 1;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result || 'A';
}

export function escapeSheetTitle(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

export function buildCellRef(sheetName: string, rowNumber: number, colIndex: number): string {
  return `${escapeSheetTitle(sheetName)}!${colIndexToA1(colIndex)}${rowNumber}`;
}

export function buildStandardHeaders(locale: 'en' | 'vi' = 'en'): string[] {
  const dict = locale === 'vi' ? STANDARD_HEADERS_VI : STANDARD_HEADERS_EN;
  return STANDARD_COLUMN_ORDER.map((col) => dict[col]);
}

export function resolveSheetColumnMap(headerRow: unknown[]): SheetColumnMap {
  const map: SheetColumnMap = {};
  for (let idx = 0; idx < headerRow.length; idx++) {
    const raw = String(headerRow[idx] ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    if (!raw) continue;

    for (const colKey of STANDARD_COLUMN_ORDER) {
      if (map[colKey] !== undefined) continue;
      if (HEADER_ALIASES[colKey].includes(raw)) {
        map[colKey] = idx;
        break;
      }
    }
  }
  return map;
}

export function computeMissingColumnsForTab(
  headerRow: unknown[],
  locale: 'en' | 'vi' = 'en',
  minNextColumn = 0,
): {
  isEmptySheet: boolean;
  columnMap: SheetColumnMap;
  columnsToAppend: Array<{ key: SheetSemanticColumn; header: string; index: number }>;
  totalColumnCount: number;
} {
  const nonEmptyHeader = headerRow.some((cell) => String(cell ?? '').trim().length > 0);
  const dict = locale === 'vi' ? STANDARD_HEADERS_VI : STANDARD_HEADERS_EN;

  if (!nonEmptyHeader) {
    const columnMap: SheetColumnMap = {};
    const columnsToAppend: Array<{ key: SheetSemanticColumn; header: string; index: number }> = [];
    STANDARD_COLUMN_ORDER.forEach((key, index) => {
      columnMap[key] = index;
      columnsToAppend.push({ key, header: dict[key], index });
    });
    return {
      isEmptySheet: true,
      columnMap,
      columnsToAppend,
      totalColumnCount: STANDARD_COLUMN_ORDER.length,
    };
  }

  const columnMap = resolveSheetColumnMap(headerRow);
  let nextCol = Math.max(headerRow.length, minNextColumn);
  const columnsToAppend: Array<{ key: SheetSemanticColumn; header: string; index: number }> = [];

  for (const key of REQUIRED_EXISTING_TAB_COLUMNS) {
    if (columnMap[key] === undefined) {
      columnMap[key] = nextCol;
      columnsToAppend.push({ key, header: dict[key], index: nextCol });
      nextCol++;
    }
  }

  return {
    isEmptySheet: false,
    columnMap,
    columnsToAppend,
    totalColumnCount: nextCol,
  };
}

export function normalizePinStatus(raw: unknown, fallback: PinStatus = 'open'): PinStatus {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!val) return fallback;
  if (
    val === 'resolved' ||
    val === 'done' ||
    val === 'fixed' ||
    val === 'closed' ||
    val === 'complete' ||
    val === 'completed' ||
    val === 'xong' ||
    val === 'đã xong'
  ) {
    return 'resolved';
  }
  if (
    val === 'in-progress' ||
    val === 'in progress' ||
    val === 'wip' ||
    val === 'doing' ||
    val === 'fixing' ||
    val === 'đang làm'
  ) {
    return 'in-progress';
  }
  if (val === 'open' || val === 'todo' || val === 'to do' || val === 'new' || val === 'reopened') {
    return 'open';
  }
  return fallback;
}

export function normalizePinSeverity(raw: unknown, fallback: PinSeverity = 'medium'): PinSeverity {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!val) return fallback;
  if (val === 'critical' || val === 'p0' || val === 'blocker' || val === 'urgent') {
    return 'critical';
  }
  if (val === 'high' || val === 'p1' || val === 'major') {
    return 'high';
  }
  if (val === 'medium' || val === 'med' || val === 'p2' || val === 'normal') {
    return 'medium';
  }
  if (val === 'low' || val === 'p3' || val === 'minor' || val === 'trivial') {
    return 'low';
  }
  return fallback;
}

export function normalizePinType(raw: unknown, fallback: PinType = 'bug'): PinType {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!val) return fallback;
  if (val === 'bug' || val === 'lỗi' || val === 'bug / lỗi') return 'bug';
  if (val === 'ui-polish' || val === 'ui polish' || val === 'ui') return 'ui-polish';
  if (val === 'visual-tweak' || val === 'visbug diff' || val === 'visbug') return 'visual-tweak';
  if (val === 'copy' || val === 'copy / text' || val === 'text' || val === 'nội dung') return 'copy';
  if (val === 'a11y' || val === 'accessibility' || val === 'wcag') return 'a11y';
  if (val === 'design-diff' || val === 'design diff' || val === 'design') return 'design-diff';
  return fallback;
}

export function normalizeTextCell(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function extractSyncedFieldsFromPin(pin: PinRecord): SyncedPinFields {
  return {
    type: pin.type,
    severity: pin.severity,
    status: pin.status,
    note: normalizeTextCell(pin.note),
    assignee: normalizeTextCell(pin.assignee ?? ''),
    devNote: normalizeTextCell(pin.devNote ?? ''),
  };
}

const VALID_DRIVE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

export function isValidDriveFileId(fileId: string | undefined): fileId is string {
  return typeof fileId === 'string' && VALID_DRIVE_ID_RE.test(fileId);
}

export function buildDriveViewUrl(fileId: string): string {
  return `https://drive.google.com/file/d/${fileId}/view`;
}

export function buildDriveImageUrl(fileId: string): string {
  return `https://lh3.googleusercontent.com/d/${fileId}`;
}

export function buildScreenshotFormula(
  driveFileId: string | undefined,
  inlineThumbnails: boolean,
): string {
  if (!isValidDriveFileId(driveFileId)) return '';
  if (inlineThumbnails) {
    return `=IMAGE("${buildDriveImageUrl(driveFileId)}")`;
  }
  return `=HYPERLINK("${buildDriveViewUrl(driveFileId)}", "View Screenshot")`;
}

export function isScreenshotFormulaCurrent(
  rawCellValue: string,
  driveFileId: string | undefined,
  inlineThumbnails: boolean,
): boolean {
  if (!isValidDriveFileId(driveFileId)) return false;
  const trimmed = rawCellValue.trim();
  if (!trimmed) return false;
  const upper = trimmed.toUpperCase();
  if (inlineThumbnails) {
    return upper.startsWith('=IMAGE(') && trimmed.includes(buildDriveImageUrl(driveFileId));
  }
  return upper.startsWith('=HYPERLINK(') && trimmed.includes(buildDriveViewUrl(driveFileId));
}

export function formatPinDiagnosticsCell(pin: PinRecord, refMap: Map<string, ReferenceDNA>): string {
  const parts: string[] = [];

  if (pin.selectedText) {
    parts.push(`[Text] "${pin.selectedText}"`);
  }

  if (pin.visualDiff) {
    const diffLines: string[] = ['[VisBug Diff]'];
    for (const sc of pin.visualDiff.styleChanges.slice(0, 6)) {
      diffLines.push(`• ${sc.property}: ${sc.before} → ${sc.after}`);
    }
    if (pin.visualDiff.textChange) {
      diffLines.push(
        `• Copy: "${pin.visualDiff.textChange.before}" → "${pin.visualDiff.textChange.after}"`,
      );
    }
    parts.push(diffLines.join('\n'));
  }

  if (pin.attachedRefIds.length > 0) {
    const aliases = pin.attachedRefIds
      .map((id) => refMap.get(id)?.alias)
      .filter(Boolean)
      .map((alias) => `@ref:${alias}`);
    if (aliases.length > 0) {
      parts.push(`[Refs] ${aliases.join(', ')}`);
    }
  }

  if (pin.a11yAudit && (pin.type === 'a11y' || pin.a11yAudit.issues.length > 0)) {
    parts.push(
      `[A11y] Contrast ${pin.a11yAudit.contrastRatio}:1 (${pin.a11yAudit.wcagAA ? 'AA Pass' : 'AA FAIL'})`,
    );
  }

  if (pin.flightCapsule) {
    for (const err of pin.flightCapsule.consoleErrors.slice(0, 2)) {
      parts.push(`[Console ${err.level}] ${err.message.slice(0, 110)}`);
    }
    for (const net of pin.flightCapsule.networkIssues.slice(0, 2)) {
      parts.push(`[API ${net.status}] ${net.method} ${net.url} (${net.durationMs}ms)`);
    }
  }

  return parts.join('\n').slice(0, 4000);
}

export function formatPinTargetCell(pin: PinRecord): string {
  if (pin.isUnpinned && (!pin.selector || pin.selector === 'unpinned-sheet-row')) {
    return '';
  }
  const compLine = pin.frameworkMeta.componentName
    ? `<${pin.frameworkMeta.componentName}> (${pin.frameworkMeta.framework})`
    : '';
  const srcLine = pin.frameworkMeta.sourceLocation
    ? `${pin.frameworkMeta.sourceLocation.filePath}:${pin.frameworkMeta.sourceLocation.line}`
    : '';
  return [compLine, srcLine, pin.selector].filter(Boolean).join('\n');
}

export function formatPinPageCell(pin: PinRecord): string {
  if (!pin.pageUrl) return '';
  if (pin.viewport.width > 0 && pin.viewport.height > 0) {
    return `${pin.pageUrl}\n(${pin.viewport.width}×${pin.viewport.height} @${pin.viewport.dpr}x)`;
  }
  return pin.pageUrl;
}

export interface ParsedSheetRow {
  rowNumber: number; // 1-based row number in Google Sheet (>= 2)
  pinId?: string;
  updatedAt?: string;
  idDisplay?: string;
  fields: SyncedPinFields;
  rawPageUrl: string;
  rawTarget: string;
  rawScreenshot: string;
}

export function parseRemoteSheetRows(
  values: unknown[][],
  columnMap: SheetColumnMap,
): ParsedSheetRow[] {
  const result: ParsedSheetRow[] = [];

  for (let i = 1; i < values.length; i++) {
    const row = values[i] ?? [];
    const getCell = (key: SheetSemanticColumn): string => {
      const col = columnMap[key];
      if (col === undefined) return '';
      return normalizeTextCell(row[col]);
    };

    const pinId = getCell('pinId') || undefined;
    const note = getCell('note');
    const assignee = getCell('assignee');
    const devNote = getCell('devNote');
    const rawType = getCell('type');
    const rawSeverity = getCell('severity');
    const rawStatus = getCell('status');
    const rawPage = getCell('page');
    const rawTarget = getCell('target');
    const rawScreenshot = getCell('screenshot');
    const idDisplay = getCell('id') || undefined;
    const updatedAt = getCell('updatedAt') || undefined;

    const hasAnyContent = Boolean(
      pinId ||
        note ||
        assignee ||
        devNote ||
        rawType ||
        rawSeverity ||
        rawStatus ||
        rawPage ||
        rawTarget ||
        rawScreenshot,
    );

    if (!hasAnyContent) continue;

    // Ignore ExcelJS-style summary footer rows if someone imported an .xlsx file
    if (!pinId && !note && rawType.startsWith('Session:') && rawSeverity.startsWith('Total:')) {
      continue;
    }

    const firstPageLine = rawPage.split('\n')[0]?.trim() ?? '';

    result.push({
      rowNumber: i + 1,
      pinId,
      updatedAt,
      idDisplay,
      fields: {
        type: normalizePinType(rawType, 'bug'),
        severity: normalizePinSeverity(rawSeverity, 'medium'),
        status: normalizePinStatus(rawStatus, 'open'),
        note,
        assignee,
        devNote,
      },
      rawPageUrl: firstPageLine,
      rawTarget,
      rawScreenshot,
    });
  }

  return result;
}

export function buildPinSheetCellMap(
  pin: PinRecord,
  refMap: Map<string, ReferenceDNA>,
  inlineThumbnails: boolean,
  updatedIso: string,
): {
  rawValues: Partial<Record<SheetSemanticColumn, string>>;
  screenshotFormula?: string;
} {
  const rawValues: Partial<Record<SheetSemanticColumn, string>> = {
    id: `#${pin.orderIndex}`,
    type: pin.type,
    severity: pin.severity.toUpperCase(),
    status: pin.status,
    assignee: normalizeTextCell(pin.assignee ?? ''),
    page: formatPinPageCell(pin),
    target: formatPinTargetCell(pin),
    note: normalizeTextCell(pin.note),
    devNote: normalizeTextCell(pin.devNote ?? ''),
    diagnostics: formatPinDiagnosticsCell(pin, refMap),
    pinId: pin.id,
    updatedAt: updatedIso,
  };

  const formula = buildScreenshotFormula(pin.driveImageFileId, inlineThumbnails);
  if (!formula) {
    rawValues.screenshot = '';
  }

  return {
    rawValues,
    screenshotFormula: formula || undefined,
  };
}

export function buildTechnicalContextRow(pin: PinRecord): string[] {
  const srcLine = pin.frameworkMeta.sourceLocation
    ? `${pin.frameworkMeta.sourceLocation.filePath}:${pin.frameworkMeta.sourceLocation.line}`
    : '(N/A)';

  const fullLogs: string[] = [];
  if (pin.flightCapsule) {
    for (const c of pin.flightCapsule.consoleErrors) {
      fullLogs.push(`[${c.level.toUpperCase()}] ${c.message}${c.stack ? `\n${c.stack}` : ''}`);
    }
    for (const n of pin.flightCapsule.networkIssues) {
      fullLogs.push(
        `[${n.method} ${n.url}] -> ${n.status} (${n.durationMs}ms)${n.responseSnippet ? `\n${n.responseSnippet}` : ''}`,
      );
    }
  }

  const computedCss = Object.entries(pin.computedStyles)
    .map(([k, v]) => `${k}: ${v};`)
    .join('\n')
    .slice(0, 6000);

  return [
    `#${pin.orderIndex}`,
    srcLine,
    pin.tailwindHint || '(N/A)',
    computedCss,
    (pin.cleanHtml || '').slice(0, 6000),
    fullLogs.join('\n\n').slice(0, 8000) || '(None)',
    pin.id,
  ];
}
