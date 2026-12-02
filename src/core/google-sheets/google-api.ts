import {
  buildCellRef,
  buildStandardHeaders,
  colIndexToA1,
  computeMissingColumnsForTab,
  DEFAULT_MAIN_TAB_NAME,
  DEFAULT_TECH_TAB_NAME,
  escapeSheetTitle,
  TECH_TAB_HEADERS,
  type SheetColumnMap,
} from './sheet-mapper';
import type { SpreadsheetInfo, SpreadsheetTabInfo } from './types';

export class GoogleApiError extends Error {
  readonly status: number;
  readonly apiStatus?: string;
  readonly isAuthError: boolean;
  readonly isForbidden: boolean;
  readonly isNotFound: boolean;
  readonly isRateLimit: boolean;
  readonly isServerError: boolean;
  readonly isNetworkError: boolean;

  constructor(status: number, message: string, apiStatus?: string) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
    this.apiStatus = apiStatus;
    this.isNetworkError = status === 0;
    this.isAuthError = status === 401;
    this.isForbidden = status === 403;
    this.isNotFound = status === 404;
    this.isRateLimit = status === 429;
    this.isServerError = status >= 500;
  }
}

async function googleFetchJson<T>(
  url: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${accessToken}`);
  if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new GoogleApiError(0, `Network error: ${msg}`);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    const errObj = (parsed as { error?: { message?: string; status?: string } } | undefined)?.error;
    const msg = errObj?.message || `Google API request failed (${response.status})`;
    throw new GoogleApiError(response.status, msg, errObj?.status);
  }

  return parsed as T;
}

// ============================================================================
// Google Drive API v3 (drive.file scope)
// ============================================================================

export interface DriveFileMeta {
  id: string;
  name?: string;
  version?: string;
  modifiedTime?: string;
  trashed?: boolean;
}

export async function getDriveFileMeta(
  accessToken: string,
  fileId: string,
): Promise<DriveFileMeta> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,version,modifiedTime,trashed`;
  return googleFetchJson<DriveFileMeta>(url, accessToken, { method: 'GET' });
}

export const ZSPECT_DRIVE_ROOT_FOLDER_NAME = 'ZSpect';
export const ZSPECT_DRIVE_SCREENSHOTS_FOLDER_NAME = 'Screenshots';

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function createDriveFolder(
  accessToken: string,
  folderName: string,
  parentFolderId?: string,
): Promise<{ id: string; name: string; webViewLink?: string }> {
  const payload: Record<string, unknown> = {
    name: folderName,
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentFolderId) {
    payload.parents = [parentFolderId];
  }
  return googleFetchJson<{ id: string; name: string; webViewLink?: string }>(
    'https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink',
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export async function findDriveFolder(
  accessToken: string,
  folderName: string,
  parentFolderId?: string,
): Promise<{ id: string; name: string; webViewLink?: string } | null> {
  const clauses = [
    `name = '${escapeDriveQueryLiteral(folderName)}'`,
    `mimeType = 'application/vnd.google-apps.folder'`,
    'trashed = false',
  ];
  if (parentFolderId) {
    clauses.push(`'${escapeDriveQueryLiteral(parentFolderId)}' in parents`);
  } else {
    clauses.push(`'root' in parents`);
  }
  const q = encodeURIComponent(clauses.join(' and '));
  const url =
    `https://www.googleapis.com/drive/v3/files?q=${q}` +
    '&fields=files(id,name,webViewLink)&orderBy=createdTime%20asc&pageSize=1';
  const res = await googleFetchJson<{
    files?: Array<{ id: string; name: string; webViewLink?: string }>;
  }>(url, accessToken, { method: 'GET' });
  return res.files?.[0] ?? null;
}

export async function findOrCreateDriveFolder(
  accessToken: string,
  folderName: string,
  parentFolderId?: string,
): Promise<{ id: string; name: string; webViewLink?: string }> {
  try {
    const existing = await findDriveFolder(accessToken, folderName, parentFolderId);
    if (existing?.id) return existing;
  } catch {
    // Fall back to creating folder directly if list query isn't available
  }
  return createDriveFolder(accessToken, folderName, parentFolderId);
}

export async function ensureZSpectDriveRootFolder(
  accessToken: string,
): Promise<{ id: string; name: string; webViewLink?: string }> {
  return findOrCreateDriveFolder(accessToken, ZSPECT_DRIVE_ROOT_FOLDER_NAME);
}

export async function ensureZSpectSessionScreenshotsFolder(
  accessToken: string,
  sessionTitle: string,
): Promise<{ id: string; name: string; rootFolderId: string }> {
  const rootFolder = await ensureZSpectDriveRootFolder(accessToken);
  const screenshotsParent = await findOrCreateDriveFolder(
    accessToken,
    ZSPECT_DRIVE_SCREENSHOTS_FOLDER_NAME,
    rootFolder.id,
  );
  const safeSessionFolderName = (sessionTitle || 'Session').trim().slice(0, 80);
  const sessionFolder = await findOrCreateDriveFolder(
    accessToken,
    safeSessionFolderName,
    screenshotsParent.id,
  );
  return {
    id: sessionFolder.id,
    name: sessionFolder.name,
    rootFolderId: rootFolder.id,
  };
}

export async function moveDriveFileToFolder(
  accessToken: string,
  fileId: string,
  targetFolderId: string,
): Promise<void> {
  const encodedId = encodeURIComponent(fileId);
  let previousParents: string[] = [];
  try {
    const meta = await googleFetchJson<{ parents?: string[] }>(
      `https://www.googleapis.com/drive/v3/files/${encodedId}?fields=parents`,
      accessToken,
      { method: 'GET' },
    );
    previousParents = (meta.parents ?? []).filter((p) => p && p !== targetFolderId);
  } catch {
    previousParents = ['root'];
  }

  const removeParam =
    previousParents.length > 0
      ? `&removeParents=${encodeURIComponent(previousParents.join(','))}`
      : '';
  await googleFetchJson(
    `https://www.googleapis.com/drive/v3/files/${encodedId}?addParents=${encodeURIComponent(targetFolderId)}${removeParam}&fields=id,parents`,
    accessToken,
    { method: 'PATCH', body: JSON.stringify({}) },
  );
}

export async function uploadPngToDrive(
  accessToken: string,
  params: {
    fileName: string;
    folderId?: string;
    pngBlob: Blob;
  },
): Promise<{ id: string; webViewLink?: string }> {
  const boundary = `zspect_boundary_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const metadata: Record<string, unknown> = {
    name: params.fileName,
    mimeType: 'image/png',
  };
  if (params.folderId) {
    metadata.parents = [params.folderId];
  }

  const preamble =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: image/png\r\n\r\n`;
  const closing = `\r\n--${boundary}--`;

  const body = new Blob([preamble, params.pngBlob, closing], {
    type: `multipart/related; boundary=${boundary}`,
  });

  return googleFetchJson<{ id: string; webViewLink?: string }>(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
    accessToken,
    {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    },
  );
}

export async function setDriveFileAnyoneReader(
  accessToken: string,
  fileId: string,
): Promise<void> {
  await googleFetchJson(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?fields=id`,
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({
        role: 'reader',
        type: 'anyone',
      }),
    },
  );
}

export async function revokeDriveFileAnyoneReader(
  accessToken: string,
  fileId: string,
): Promise<void> {
  const encodedId = encodeURIComponent(fileId);
  let anyonePermissionIds: string[] = [];

  try {
    const listed = await googleFetchJson<{
      permissions?: Array<{ id?: string; type?: string }>;
    }>(
      `https://www.googleapis.com/drive/v3/files/${encodedId}/permissions?fields=permissions(id,type)`,
      accessToken,
      { method: 'GET' },
    );
    anyonePermissionIds = (listed.permissions ?? [])
      .filter((p) => p.type === 'anyone' && typeof p.id === 'string' && p.id.length > 0)
      .map((p) => p.id!);
  } catch (err) {
    // If listing permissions isn't permitted or fails with 404, fall back to the well-known anyoneWithLink ID
    if (err instanceof GoogleApiError && err.isNotFound) {
      return;
    }
    anyonePermissionIds = ['anyoneWithLink'];
  }

  for (const permId of anyonePermissionIds) {
    try {
      await googleFetchJson(
        `https://www.googleapis.com/drive/v3/files/${encodedId}/permissions/${encodeURIComponent(permId)}`,
        accessToken,
        { method: 'DELETE' },
      );
    } catch (err) {
      if (err instanceof GoogleApiError && err.isNotFound) {
        continue;
      }
      throw err;
    }
  }
}

// ============================================================================
// Google Sheets API v4
// ============================================================================

type RgbColor = { red: number; green: number; blue: number };

function rgb(hex: string): RgbColor {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  return {
    red: Math.round((((num >> 16) & 255) / 255) * 1000) / 1000,
    green: Math.round((((num >> 8) & 255) / 255) * 1000) / 1000,
    blue: Math.round(((num & 255) / 255) * 1000) / 1000,
  };
}

const STANDARD_COLUMN_MAP: SheetColumnMap = {
  id: 0,
  type: 1,
  severity: 2,
  status: 3,
  assignee: 4,
  page: 5,
  target: 6,
  note: 7,
  devNote: 8,
  diagnostics: 9,
  screenshot: 10,
  pinId: 11,
  updatedAt: 12,
};

const ZSPECT_FILTER_VIEW_PREFIXES = ['⚡ ', '📋 ', '🔴 ', '🔵 ', '🟢 '] as const;

export function buildStatusFilterViewRequests(params: {
  sheetId: number;
  visibleColumnCount: number;
  rowEndIndex: number;
  statusColIndex?: number;
  severityColIndex?: number;
  locale?: 'en' | 'vi';
}): unknown[] {
  const { sheetId, visibleColumnCount, rowEndIndex, statusColIndex, severityColIndex } = params;
  if (statusColIndex === undefined) return [];
  const isVi = params.locale === 'vi';
  const statusColLetter = colIndexToA1(statusColIndex);
  const range = {
    sheetId,
    startRowIndex: 0,
    endRowIndex: rowEndIndex,
    startColumnIndex: 0,
    endColumnIndex: visibleColumnCount,
  };

  const sortSpecs: Array<{ dimensionIndex: number; sortOrder: 'ASCENDING' | 'DESCENDING' }> = [
    { dimensionIndex: statusColIndex, sortOrder: 'ASCENDING' },
  ];
  if (severityColIndex !== undefined) {
    sortSpecs.push({ dimensionIndex: severityColIndex, sortOrder: 'ASCENDING' });
  }

  return [
    // Group all same-status rows together (sorted by Status, then Severity; hides empty rows)
    {
      addFilterView: {
        filter: {
          title: isVi ? '⚡ Nhóm theo trạng thái' : '⚡ Group by Status',
          range,
          sortSpecs,
          filterSpecs: [
            {
              columnIndex: statusColIndex,
              filterCriteria: {
                condition: { type: 'NOT_BLANK' },
              },
            },
          ],
        },
      },
    },
    // Active items only (Open + In Progress)
    {
      addFilterView: {
        filter: {
          title: isVi ? '📋 Chưa xong (Open + In Progress)' : '📋 Active (Open + In Progress)',
          range,
          sortSpecs,
          filterSpecs: [
            {
              columnIndex: statusColIndex,
              filterCriteria: {
                condition: {
                  type: 'CUSTOM_FORMULA',
                  values: [
                    {
                      userEnteredValue: `=OR(LOWER($${statusColLetter}2)="open",LOWER($${statusColLetter}2)="in-progress")`,
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
    // Open only
    {
      addFilterView: {
        filter: {
          title: isVi ? '🔴 Đang mở (Open)' : '🔴 Open Only',
          range,
          filterSpecs: [
            {
              columnIndex: statusColIndex,
              filterCriteria: {
                condition: {
                  type: 'TEXT_EQ',
                  values: [{ userEnteredValue: 'open' }],
                },
              },
            },
          ],
        },
      },
    },
    // In Progress only
    {
      addFilterView: {
        filter: {
          title: isVi ? '🔵 Đang xử lý (In Progress)' : '🔵 In Progress',
          range,
          filterSpecs: [
            {
              columnIndex: statusColIndex,
              filterCriteria: {
                condition: {
                  type: 'TEXT_EQ',
                  values: [{ userEnteredValue: 'in-progress' }],
                },
              },
            },
          ],
        },
      },
    },
    // Resolved only
    {
      addFilterView: {
        filter: {
          title: isVi ? '🟢 Đã xử lý (Resolved)' : '🟢 Resolved / Done',
          range,
          filterSpecs: [
            {
              columnIndex: statusColIndex,
              filterCriteria: {
                condition: {
                  type: 'TEXT_EQ',
                  values: [{ userEnteredValue: 'resolved' }],
                },
              },
            },
          ],
        },
      },
    },
  ];
}

export function buildZSpectMainSheetFormattingRequests(params: {
  sheetId: number;
  columnMap?: SheetColumnMap;
  visibleColumnCount?: number;
  totalColumnCount?: number;
  rowCount?: number;
  locale?: 'en' | 'vi';
  applyColumnWidths?: boolean;
  includeBanding?: boolean;
  includeFilterViews?: boolean;
}): unknown[] {
  const sheetId = params.sheetId;
  const colMap = params.columnMap ?? STANDARD_COLUMN_MAP;
  const visibleColumnCount = Math.max(1, params.visibleColumnCount ?? 11);
  const totalColumnCount = Math.max(visibleColumnCount, params.totalColumnCount ?? 13);
  const rowEndIndex = Math.max(2, Math.min(500, params.rowCount ?? 500));
  const locale = params.locale ?? 'en';
  const applyColumnWidths = params.applyColumnWidths ?? true;
  const includeBanding = params.includeBanding ?? true;
  const includeFilterViews = params.includeFilterViews ?? true;

  const requests: unknown[] = [];

  // 1. Freeze row 1 + ZSpect signature blue tab accent color
  requests.push({
    updateSheetProperties: {
      properties: {
        sheetId,
        tabColorStyle: { rgbColor: rgb('#0071E3') },
        gridProperties: { frozenRowCount: 1 },
      },
      fields: 'tabColorStyle,gridProperties.frozenRowCount',
    },
  });

  // 2. Crisp executive header row (#EEF2F7 fill, #0F172A bold Inter 10pt, 2px #0071E3 accent bottom border)
  requests.push({
    repeatCell: {
      range: {
        sheetId,
        startRowIndex: 0,
        endRowIndex: 1,
        startColumnIndex: 0,
        endColumnIndex: totalColumnCount,
      },
      cell: {
        userEnteredFormat: {
          backgroundColor: rgb('#EEF2F7'),
          textFormat: {
            fontFamily: 'Inter',
            bold: true,
            fontSize: 10,
            foregroundColor: rgb('#0F172A'),
          },
          horizontalAlignment: 'LEFT',
          verticalAlignment: 'MIDDLE',
          wrapStrategy: 'WRAP',
          padding: { top: 6, bottom: 6, left: 8, right: 8 },
          borders: {
            top: { style: 'SOLID', color: rgb('#CBD5E1') },
            bottom: { style: 'SOLID_MEDIUM', color: rgb('#0071E3') },
            left: { style: 'SOLID', color: rgb('#E2E8F0') },
            right: { style: 'SOLID', color: rgb('#E2E8F0') },
          },
        },
      },
      fields:
        'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,wrapStrategy,padding,borders)',
    },
  });

  // Center header text on compact pill columns
  const centeredColIndices = [
    colMap.id,
    colMap.type,
    colMap.severity,
    colMap.status,
    colMap.screenshot,
  ].filter((idx): idx is number => idx !== undefined && idx < visibleColumnCount);

  for (const colIdx of centeredColIndices) {
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: colIdx,
          endColumnIndex: colIdx + 1,
        },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: 'CENTER',
          },
        },
        fields: 'userEnteredFormat.horizontalAlignment',
      },
    });
  }

  // Header row height (38px) + generous default body row height (40px)
  requests.push(
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 },
        properties: { pixelSize: 38 },
        fields: 'pixelSize',
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: 'ROWS', startIndex: 1, endIndex: Math.min(200, rowEndIndex) },
        properties: { pixelSize: 40 },
        fields: 'pixelSize',
      },
    },
  );

  // 3. Body cell typography, comfortable padding, soft hairline borders & wrap
  requests.push({
    repeatCell: {
      range: {
        sheetId,
        startRowIndex: 1,
        endRowIndex: rowEndIndex,
        startColumnIndex: 0,
        endColumnIndex: visibleColumnCount,
      },
      cell: {
        userEnteredFormat: {
          textFormat: {
            fontFamily: 'Inter',
            fontSize: 10,
            foregroundColor: rgb('#1D1D1F'),
          },
          verticalAlignment: 'TOP',
          wrapStrategy: 'WRAP',
          padding: { top: 6, bottom: 6, left: 8, right: 8 },
          borders: {
            top: { style: 'SOLID', color: rgb('#E5E7EB') },
            bottom: { style: 'SOLID', color: rgb('#E5E7EB') },
            left: { style: 'SOLID', color: rgb('#F1F5F9') },
            right: { style: 'SOLID', color: rgb('#F1F5F9') },
          },
        },
      },
      fields: 'userEnteredFormat(textFormat,verticalAlignment,wrapStrategy,padding,borders)',
    },
  });

  // Middle + Center alignment for compact columns (ID, Type, Severity, Status, Screenshot)
  for (const colIdx of centeredColIndices) {
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: rowEndIndex,
          startColumnIndex: colIdx,
          endColumnIndex: colIdx + 1,
        },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: 'CENTER',
            verticalAlignment: 'MIDDLE',
          },
        },
        fields: 'userEnteredFormat(horizontalAlignment,verticalAlignment)',
      },
    });
  }

  // Distinct bold blue styling for ID column
  if (colMap.id !== undefined && colMap.id < visibleColumnCount) {
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: rowEndIndex,
          startColumnIndex: colMap.id,
          endColumnIndex: colMap.id + 1,
        },
        cell: {
          userEnteredFormat: {
            textFormat: {
              fontFamily: 'Roboto Mono',
              bold: true,
              fontSize: 10,
              foregroundColor: rgb('#0071E3'),
            },
          },
        },
        fields: 'userEnteredFormat.textFormat',
      },
    });
  }

  // Middle vertical alignment for Assignee
  if (colMap.assignee !== undefined && colMap.assignee < visibleColumnCount) {
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: rowEndIndex,
          startColumnIndex: colMap.assignee,
          endColumnIndex: colMap.assignee + 1,
        },
        cell: {
          userEnteredFormat: {
            verticalAlignment: 'MIDDLE',
          },
        },
        fields: 'userEnteredFormat.verticalAlignment',
      },
    });
  }

  // Subtle muted monospace styling for Component / Selector & Diff / Diagnostics columns
  for (const codeCol of [colMap.target, colMap.diagnostics]) {
    if (codeCol !== undefined && codeCol < visibleColumnCount) {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: 1,
            endRowIndex: rowEndIndex,
            startColumnIndex: codeCol,
            endColumnIndex: codeCol + 1,
          },
          cell: {
            userEnteredFormat: {
              textFormat: {
                fontFamily: 'Roboto Mono',
                fontSize: 9,
                foregroundColor: rgb('#334155'),
              },
            },
          },
          fields: 'userEnteredFormat.textFormat',
        },
      });
    }
  }

  // 4. Clean zebra banded rows across visible data area
  if (includeBanding) {
    requests.push({
      addBanding: {
        bandedRange: {
          range: {
            sheetId,
            startRowIndex: 1,
            endRowIndex: rowEndIndex,
            startColumnIndex: 0,
            endColumnIndex: visibleColumnCount,
          },
          rowProperties: {
            firstBandColor: rgb('#FFFFFF'),
            secondBandColor: rgb('#F8FAFC'),
          },
        },
      },
    });
  }

  // 5. Well-proportioned column widths
  if (applyColumnWidths) {
    const semanticWidths: Partial<Record<keyof SheetColumnMap, number>> = {
      id: 68,
      type: 122,
      severity: 102,
      status: 124,
      assignee: 140,
      page: 245,
      target: 235,
      note: 340,
      devNote: 260,
      diagnostics: 280,
      screenshot: 210,
      pinId: 120,
      updatedAt: 120,
    };
    for (const [key, width] of Object.entries(semanticWidths)) {
      const colIdx = colMap[key as keyof SheetColumnMap];
      if (colIdx !== undefined && width !== undefined) {
        requests.push({
          updateDimensionProperties: {
            range: {
              sheetId,
              dimension: 'COLUMNS',
              startIndex: colIdx,
              endIndex: colIdx + 1,
            },
            properties: { pixelSize: width },
            fields: 'pixelSize',
          },
        });
      }
    }
  }

  // 6. Basic filter across all visible columns (with 1-click Status/Severity/Type filtering)
  requests.push({
    setBasicFilter: {
      filter: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: rowEndIndex,
          startColumnIndex: 0,
          endColumnIndex: visibleColumnCount,
        },
      },
    },
  });

  // 7. Pre-built Status Filter Views ("filter cùng trạng thái")
  if (includeFilterViews) {
    requests.push(
      ...buildStatusFilterViewRequests({
        sheetId,
        visibleColumnCount,
        rowEndIndex,
        statusColIndex: colMap.status,
        severityColIndex: colMap.severity,
        locale,
      }),
    );
  }

  // 8. Data validation dropdowns (modern Google Sheets chip UI)
  if (colMap.type !== undefined) {
    requests.push({
      setDataValidation: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: rowEndIndex,
          startColumnIndex: colMap.type,
          endColumnIndex: colMap.type + 1,
        },
        rule: {
          condition: {
            type: 'ONE_OF_LIST',
            values: [
              { userEnteredValue: 'bug' },
              { userEnteredValue: 'ui-polish' },
              { userEnteredValue: 'visual-tweak' },
              { userEnteredValue: 'copy' },
              { userEnteredValue: 'a11y' },
              { userEnteredValue: 'design-diff' },
            ],
          },
          showCustomUi: true,
          strict: false,
        },
      },
    });
  }

  if (colMap.severity !== undefined) {
    requests.push({
      setDataValidation: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: rowEndIndex,
          startColumnIndex: colMap.severity,
          endColumnIndex: colMap.severity + 1,
        },
        rule: {
          condition: {
            type: 'ONE_OF_LIST',
            values: [
              { userEnteredValue: 'CRITICAL' },
              { userEnteredValue: 'HIGH' },
              { userEnteredValue: 'MEDIUM' },
              { userEnteredValue: 'LOW' },
            ],
          },
          showCustomUi: true,
          strict: false,
        },
      },
    });
  }

  if (colMap.status !== undefined) {
    requests.push({
      setDataValidation: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: rowEndIndex,
          startColumnIndex: colMap.status,
          endColumnIndex: colMap.status + 1,
        },
        rule: {
          condition: {
            type: 'ONE_OF_LIST',
            values: [
              { userEnteredValue: 'open' },
              { userEnteredValue: 'in-progress' },
              { userEnteredValue: 'resolved' },
            ],
          },
          showCustomUi: true,
          strict: false,
        },
      },
    });
  }

  // 9. Rich color-coded Conditional Formatting rules (pill colors + resolved row highlight)
  let ruleIndex = 0;
  const pushRule = (rule: Record<string, unknown>) => {
    requests.push({
      addConditionalFormatRule: {
        index: ruleIndex++,
        rule,
      },
    });
  };

  if (colMap.status !== undefined) {
    const statusCol = colMap.status;
    const statusColLetter = colIndexToA1(statusCol);
    const statusCellRange = {
      sheetId,
      startRowIndex: 1,
      endRowIndex: rowEndIndex,
      startColumnIndex: statusCol,
      endColumnIndex: statusCol + 1,
    };

    // Status pill colors (higher priority than full-row tint)
    pushRule({
      ranges: [statusCellRange],
      booleanRule: {
        condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: 'open' }] },
        format: {
          backgroundColor: rgb('#FEE2E2'),
          textFormat: { bold: true, foregroundColor: rgb('#B91C1C') },
        },
      },
    });
    pushRule({
      ranges: [statusCellRange],
      booleanRule: {
        condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: 'in-progress' }] },
        format: {
          backgroundColor: rgb('#DBEAFE'),
          textFormat: { bold: true, foregroundColor: rgb('#1D4ED8') },
        },
      },
    });
    pushRule({
      ranges: [statusCellRange],
      booleanRule: {
        condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: 'resolved' }] },
        format: {
          backgroundColor: rgb('#DCFCE7'),
          textFormat: { bold: true, foregroundColor: rgb('#15803D') },
        },
      },
    });

    // Subtle emerald row tint across visible columns when Status = resolved
    pushRule({
      ranges: [
        {
          sheetId,
          startRowIndex: 1,
          endRowIndex: rowEndIndex,
          startColumnIndex: 0,
          endColumnIndex: visibleColumnCount,
        },
      ],
      booleanRule: {
        condition: {
          type: 'CUSTOM_FORMULA',
          values: [{ userEnteredValue: `=LOWER($${statusColLetter}2)="resolved"` }],
        },
        format: {
          backgroundColor: rgb('#F0FDF4'),
          textFormat: { foregroundColor: rgb('#4B5563') },
        },
      },
    });
  }

  if (colMap.severity !== undefined) {
    const sevRange = {
      sheetId,
      startRowIndex: 1,
      endRowIndex: rowEndIndex,
      startColumnIndex: colMap.severity,
      endColumnIndex: colMap.severity + 1,
    };
    const sevColLetter = colIndexToA1(colMap.severity);

    pushRule({
      ranges: [sevRange],
      booleanRule: {
        condition: {
          type: 'CUSTOM_FORMULA',
          values: [{ userEnteredValue: `=UPPER(${sevColLetter}2)="CRITICAL"` }],
        },
        format: {
          backgroundColor: rgb('#FECACA'),
          textFormat: { bold: true, foregroundColor: rgb('#991B1B') },
        },
      },
    });
    pushRule({
      ranges: [sevRange],
      booleanRule: {
        condition: {
          type: 'CUSTOM_FORMULA',
          values: [{ userEnteredValue: `=UPPER(${sevColLetter}2)="HIGH"` }],
        },
        format: {
          backgroundColor: rgb('#FFEDD5'),
          textFormat: { bold: true, foregroundColor: rgb('#C2410C') },
        },
      },
    });
    pushRule({
      ranges: [sevRange],
      booleanRule: {
        condition: {
          type: 'CUSTOM_FORMULA',
          values: [{ userEnteredValue: `=UPPER(${sevColLetter}2)="MEDIUM"` }],
        },
        format: {
          backgroundColor: rgb('#FEF3C7'),
          textFormat: { bold: true, foregroundColor: rgb('#A16207') },
        },
      },
    });
    pushRule({
      ranges: [sevRange],
      booleanRule: {
        condition: {
          type: 'CUSTOM_FORMULA',
          values: [{ userEnteredValue: `=UPPER(${sevColLetter}2)="LOW"` }],
        },
        format: {
          backgroundColor: rgb('#F1F5F9'),
          textFormat: { bold: true, foregroundColor: rgb('#475569') },
        },
      },
    });
  }

  if (colMap.type !== undefined) {
    const typeRange = {
      sheetId,
      startRowIndex: 1,
      endRowIndex: rowEndIndex,
      startColumnIndex: colMap.type,
      endColumnIndex: colMap.type + 1,
    };
    const typeColLetter = colIndexToA1(colMap.type);

    pushRule({
      ranges: [typeRange],
      booleanRule: {
        condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: 'bug' }] },
        format: {
          backgroundColor: rgb('#FEF2F2'),
          textFormat: { bold: true, foregroundColor: rgb('#B91C1C') },
        },
      },
    });
    pushRule({
      ranges: [typeRange],
      booleanRule: {
        condition: {
          type: 'CUSTOM_FORMULA',
          values: [
            {
              userEnteredValue: `=OR(LOWER(${typeColLetter}2)="ui-polish",LOWER(${typeColLetter}2)="visual-tweak",LOWER(${typeColLetter}2)="design-diff")`,
            },
          ],
        },
        format: {
          backgroundColor: rgb('#EEF2FF'),
          textFormat: { bold: true, foregroundColor: rgb('#4338CA') },
        },
      },
    });
    pushRule({
      ranges: [typeRange],
      booleanRule: {
        condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: 'copy' }] },
        format: {
          backgroundColor: rgb('#F0FDFA'),
          textFormat: { bold: true, foregroundColor: rgb('#0F766E') },
        },
      },
    });
    pushRule({
      ranges: [typeRange],
      booleanRule: {
        condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: 'a11y' }] },
        format: {
          backgroundColor: rgb('#FAF5FF'),
          textFormat: { bold: true, foregroundColor: rgb('#7E22CE') },
        },
      },
    });
  }

  // 10. Hide metadata columns (_pin_id, _updated_at)
  for (const metaCol of [colMap.pinId, colMap.updatedAt]) {
    if (metaCol !== undefined) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'COLUMNS',
            startIndex: metaCol,
            endIndex: metaCol + 1,
          },
          properties: { hiddenByUser: true },
          fields: 'hiddenByUser',
        },
      });
    }
  }

  return requests;
}

function buildStandardMainSheetFormattingRequests(
  sheetId: number,
  locale: 'en' | 'vi' = 'en',
): unknown[] {
  return buildZSpectMainSheetFormattingRequests({
    sheetId,
    columnMap: STANDARD_COLUMN_MAP,
    visibleColumnCount: 11,
    totalColumnCount: 13,
    rowCount: 500,
    locale,
    applyColumnWidths: true,
    includeBanding: true,
    includeFilterViews: true,
  });
}

function buildTechSheetFormattingRequests(techSheetId: number): unknown[] {
  const widths = [68, 250, 250, 310, 350, 380, 120];
  return [
    {
      updateSheetProperties: {
        properties: {
          sheetId: techSheetId,
          tabColorStyle: { rgbColor: rgb('#3A3A3C') },
          gridProperties: { frozenRowCount: 1 },
        },
        fields: 'tabColorStyle,gridProperties.frozenRowCount',
      },
    },
    {
      repeatCell: {
        range: {
          sheetId: techSheetId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: 0,
          endColumnIndex: 7,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: rgb('#EEF2F7'),
            textFormat: {
              fontFamily: 'Inter',
              bold: true,
              fontSize: 10,
              foregroundColor: rgb('#0F172A'),
            },
            verticalAlignment: 'MIDDLE',
            padding: { top: 6, bottom: 6, left: 8, right: 8 },
            borders: {
              top: { style: 'SOLID', color: rgb('#CBD5E1') },
              bottom: { style: 'SOLID_MEDIUM', color: rgb('#3A3A3C') },
              left: { style: 'SOLID', color: rgb('#E2E8F0') },
              right: { style: 'SOLID', color: rgb('#E2E8F0') },
            },
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,verticalAlignment,padding,borders)',
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId: techSheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 },
        properties: { pixelSize: 36 },
        fields: 'pixelSize',
      },
    },
    {
      repeatCell: {
        range: {
          sheetId: techSheetId,
          startRowIndex: 1,
          endRowIndex: 500,
          startColumnIndex: 0,
          endColumnIndex: 6,
        },
        cell: {
          userEnteredFormat: {
            textFormat: {
              fontFamily: 'Roboto Mono',
              fontSize: 9,
              foregroundColor: rgb('#1E293B'),
            },
            verticalAlignment: 'TOP',
            wrapStrategy: 'WRAP',
            padding: { top: 6, bottom: 6, left: 8, right: 8 },
            borders: {
              top: { style: 'SOLID', color: rgb('#E5E7EB') },
              bottom: { style: 'SOLID', color: rgb('#E5E7EB') },
              left: { style: 'SOLID', color: rgb('#F1F5F9') },
              right: { style: 'SOLID', color: rgb('#F1F5F9') },
            },
          },
        },
        fields: 'userEnteredFormat(textFormat,verticalAlignment,wrapStrategy,padding,borders)',
      },
    },
    {
      addBanding: {
        bandedRange: {
          range: {
            sheetId: techSheetId,
            startRowIndex: 1,
            endRowIndex: 500,
            startColumnIndex: 0,
            endColumnIndex: 6,
          },
          rowProperties: {
            firstBandColor: rgb('#FFFFFF'),
            secondBandColor: rgb('#F8FAFC'),
          },
        },
      },
    },
    {
      setBasicFilter: {
        filter: {
          range: {
            sheetId: techSheetId,
            startRowIndex: 0,
            endRowIndex: 500,
            startColumnIndex: 0,
            endColumnIndex: 6,
          },
        },
      },
    },
    ...widths.map((pixelSize, index) => ({
      updateDimensionProperties: {
        range: {
          sheetId: techSheetId,
          dimension: 'COLUMNS',
          startIndex: index,
          endIndex: index + 1,
        },
        properties: { pixelSize },
        fields: 'pixelSize',
      },
    })),
    // Hide _pin_id (col 6)
    {
      updateDimensionProperties: {
        range: {
          sheetId: techSheetId,
          dimension: 'COLUMNS',
          startIndex: 6,
          endIndex: 7,
        },
        properties: { hiddenByUser: true },
        fields: 'hiddenByUser',
      },
    },
  ];
}

export async function applyZSpectFormattingToSheet(
  accessToken: string,
  params: {
    spreadsheetId: string;
    sheetId: number;
    columnMap: SheetColumnMap;
    locale?: 'en' | 'vi';
  },
): Promise<void> {
  const metaUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
    '?fields=sheets(properties(sheetId,gridProperties(rowCount,columnCount)),bandedRanges(bandedRangeId),conditionalFormats,filterViews(filterViewId,title))';

  const meta = await googleFetchJson<{
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        gridProperties?: { rowCount?: number; columnCount?: number };
      };
      bandedRanges?: Array<{ bandedRangeId?: number }>;
      conditionalFormats?: unknown[];
      filterViews?: Array<{ filterViewId?: number; title?: string }>;
    }>;
  }>(metaUrl, accessToken, { method: 'GET' });

  const sheetMeta = (meta.sheets ?? []).find((s) => s.properties?.sheetId === params.sheetId);
  const rowCount = sheetMeta?.properties?.gridProperties?.rowCount ?? 200;
  const totalCols = sheetMeta?.properties?.gridProperties?.columnCount ?? 13;

  const metaCols = new Set(
    [params.columnMap.pinId, params.columnMap.updatedAt].filter(
      (idx): idx is number => idx !== undefined,
    ),
  );
  const highestVisibleIdx = Object.entries(params.columnMap)
    .filter(([k]) => k !== 'pinId' && k !== 'updatedAt')
    .reduce((max, [, idx]) => (typeof idx === 'number' ? Math.max(max, idx) : max), 0);
  const visibleColumnCount = Math.min(
    totalCols,
    Math.max(
      highestVisibleIdx + 1,
      metaCols.size > 0 ? Math.min(...Array.from(metaCols)) : totalCols,
    ),
  );

  const cleanupRequests: unknown[] = [];

  for (const br of sheetMeta?.bandedRanges ?? []) {
    if (br.bandedRangeId !== undefined) {
      cleanupRequests.push({ deleteBanding: { bandedRangeId: br.bandedRangeId } });
    }
  }

  const cfCount = sheetMeta?.conditionalFormats?.length ?? 0;
  for (let i = cfCount - 1; i >= 0; i--) {
    cleanupRequests.push({
      deleteConditionalFormatRule: {
        sheetId: params.sheetId,
        index: i,
      },
    });
  }

  for (const fv of sheetMeta?.filterViews ?? []) {
    if (
      fv.filterViewId !== undefined &&
      fv.title &&
      ZSPECT_FILTER_VIEW_PREFIXES.some((prefix) => fv.title!.startsWith(prefix))
    ) {
      cleanupRequests.push({ deleteFilterView: { filterId: fv.filterViewId } });
    }
  }

  const formatRequests = buildZSpectMainSheetFormattingRequests({
    sheetId: params.sheetId,
    columnMap: params.columnMap,
    visibleColumnCount,
    totalColumnCount: totalCols,
    rowCount,
    locale: params.locale ?? 'en',
    applyColumnWidths: true,
    includeBanding: true,
    includeFilterViews: true,
  });

  await sheetsBatchUpdate(accessToken, params.spreadsheetId, [
    ...cleanupRequests,
    ...formatRequests,
  ]);
}

export async function createZSpectSpreadsheet(
  accessToken: string,
  params: { title: string; locale?: 'en' | 'vi'; folderId?: string },
): Promise<{
  spreadsheetId: string;
  spreadsheetUrl: string;
  title: string;
  mainSheetName: string;
  mainSheetId: number;
  techSheetName: string;
  techSheetId: number;
  folderId?: string;
}> {
  const created = await googleFetchJson<{
    spreadsheetId: string;
    spreadsheetUrl: string;
    properties: { title: string };
    sheets: Array<{ properties: { sheetId: number; title: string } }>;
  }>('https://sheets.googleapis.com/v4/spreadsheets', accessToken, {
    method: 'POST',
    body: JSON.stringify({
      properties: {
        title: params.title,
      },
      sheets: [
        {
          properties: {
            title: DEFAULT_MAIN_TAB_NAME,
            gridProperties: {
              rowCount: 500,
              columnCount: 13,
              frozenRowCount: 1,
            },
          },
        },
        {
          properties: {
            title: DEFAULT_TECH_TAB_NAME,
            gridProperties: {
              rowCount: 500,
              columnCount: 7,
              frozenRowCount: 1,
            },
          },
        },
      ],
    }),
  });

  // Move the newly created spreadsheet into the dedicated ZSpect Google Drive folder
  let resolvedFolderId = params.folderId;
  try {
    if (!resolvedFolderId) {
      const rootFolder = await ensureZSpectDriveRootFolder(accessToken);
      resolvedFolderId = rootFolder.id;
    }
    if (resolvedFolderId) {
      await moveDriveFileToFolder(accessToken, created.spreadsheetId, resolvedFolderId);
    }
  } catch {
    // Non-fatal: spreadsheet was created successfully even if folder move fails
  }

  const mainSheetId = created.sheets[0]?.properties.sheetId ?? 0;
  const techSheetId = created.sheets[1]?.properties.sheetId ?? 1;

  // Populate headers on both tabs
  await batchUpdateValues(
    accessToken,
    created.spreadsheetId,
    [
      {
        range: `${escapeSheetTitle(DEFAULT_MAIN_TAB_NAME)}!A1:M1`,
        values: [buildStandardHeaders(params.locale ?? 'en')],
      },
      {
        range: `${escapeSheetTitle(DEFAULT_TECH_TAB_NAME)}!A1:G1`,
        values: [[...TECH_TAB_HEADERS]],
      },
    ],
    'RAW',
  );

  // Format sheets beautifully, add Status Filter Views, dropdowns, and hide metadata columns
  await sheetsBatchUpdate(accessToken, created.spreadsheetId, [
    ...buildStandardMainSheetFormattingRequests(mainSheetId, params.locale ?? 'en'),
    ...buildTechSheetFormattingRequests(techSheetId),
  ]);

  return {
    spreadsheetId: created.spreadsheetId,
    spreadsheetUrl: created.spreadsheetUrl,
    title: created.properties.title,
    mainSheetName: DEFAULT_MAIN_TAB_NAME,
    mainSheetId,
    techSheetName: DEFAULT_TECH_TAB_NAME,
    techSheetId,
    folderId: resolvedFolderId,
  };
}

export async function getSpreadsheetInfo(
  accessToken: string,
  spreadsheetId: string,
): Promise<SpreadsheetInfo> {
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}` +
    '?fields=spreadsheetId,spreadsheetUrl,properties.title,sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))';
  const data = await googleFetchJson<{
    spreadsheetId: string;
    spreadsheetUrl: string;
    properties?: { title?: string };
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        index?: number;
        gridProperties?: { rowCount?: number; columnCount?: number };
      };
    }>;
  }>(url, accessToken, { method: 'GET' });

  const sheets: SpreadsheetTabInfo[] = (data.sheets ?? []).map((s, idx) => ({
    sheetId: s.properties?.sheetId ?? idx,
    title: s.properties?.title ?? `Sheet${idx + 1}`,
    index: s.properties?.index ?? idx,
    rowCount: s.properties?.gridProperties?.rowCount,
    columnCount: s.properties?.gridProperties?.columnCount,
  }));

  return {
    spreadsheetId: data.spreadsheetId,
    title: data.properties?.title || 'Untitled Spreadsheet',
    spreadsheetUrl:
      data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${data.spreadsheetId}/edit`,
    sheets,
  };
}

export async function createTabInSpreadsheet(
  accessToken: string,
  spreadsheetId: string,
  tabTitle: string,
  locale: 'en' | 'vi' = 'en',
): Promise<SpreadsheetTabInfo> {
  const res = await sheetsBatchUpdate<{
    replies?: Array<{ addSheet?: { properties?: { sheetId?: number; title?: string; index?: number } } }>;
  }>(accessToken, spreadsheetId, [
    {
      addSheet: {
        properties: {
          title: tabTitle,
          gridProperties: {
            rowCount: 500,
            columnCount: 13,
            frozenRowCount: 1,
          },
        },
      },
    },
  ]);

  const props = res.replies?.[0]?.addSheet?.properties;
  const sheetId = props?.sheetId ?? 0;
  const finalTitle = props?.title ?? tabTitle;

  await batchUpdateValues(
    accessToken,
    spreadsheetId,
    [
      {
        range: `${escapeSheetTitle(finalTitle)}!A1:M1`,
        values: [buildStandardHeaders(locale)],
      },
    ],
    'RAW',
  );

  await sheetsBatchUpdate(
    accessToken,
    spreadsheetId,
    buildStandardMainSheetFormattingRequests(sheetId, locale),
  );

  return {
    sheetId,
    title: finalTitle,
    index: props?.index ?? 0,
    rowCount: 500,
    columnCount: 13,
  };
}

export async function readSheetValues(
  accessToken: string,
  spreadsheetId: string,
  sheetName: string,
): Promise<unknown[][]> {
  const range = encodeURIComponent(escapeSheetTitle(sheetName));
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}?valueRenderOption=FORMULA`;
  const data = await googleFetchJson<{ values?: unknown[][] }>(url, accessToken, {
    method: 'GET',
  });
  return data.values ?? [];
}

export async function ensureHeaderColumnsAndHideMeta(
  accessToken: string,
  params: {
    spreadsheetId: string;
    sheetId: number;
    sheetName: string;
    currentColumnCount?: number;
    headerRow: unknown[];
    minNextColumn?: number;
    locale?: 'en' | 'vi';
  },
): Promise<SheetColumnMap> {
  const { isEmptySheet, columnMap, columnsToAppend, totalColumnCount } =
    computeMissingColumnsForTab(params.headerRow, params.locale ?? 'en', params.minNextColumn ?? 0);

  if (params.currentColumnCount !== undefined && totalColumnCount > params.currentColumnCount) {
    await sheetsBatchUpdate(accessToken, params.spreadsheetId, [
      {
        appendDimension: {
          sheetId: params.sheetId,
          dimension: 'COLUMNS',
          length: totalColumnCount - params.currentColumnCount,
        },
      },
    ]);
  }

  if (columnsToAppend.length > 0) {
    const headerWrites = columnsToAppend.map((col) => ({
      range: buildCellRef(params.sheetName, 1, col.index),
      values: [[col.header]],
    }));
    await batchUpdateValues(accessToken, params.spreadsheetId, headerWrites, 'RAW');
  }

  if (isEmptySheet) {
    await applyZSpectFormattingToSheet(accessToken, {
      spreadsheetId: params.spreadsheetId,
      sheetId: params.sheetId,
      columnMap,
      locale: params.locale ?? 'en',
    });
  } else {
    // Hide _pin_id and _updated_at columns cleanly without touching user columns
    const hideRequests: unknown[] = [];
    for (const metaKey of ['pinId', 'updatedAt'] as const) {
      const colIdx = columnMap[metaKey];
      if (colIdx !== undefined) {
        hideRequests.push({
          updateDimensionProperties: {
            range: {
              sheetId: params.sheetId,
              dimension: 'COLUMNS',
              startIndex: colIdx,
              endIndex: colIdx + 1,
            },
            properties: { hiddenByUser: true },
            fields: 'hiddenByUser',
          },
        });
      }
    }
    if (hideRequests.length > 0) {
      await sheetsBatchUpdate(accessToken, params.spreadsheetId, hideRequests);
    }
  }

  return columnMap;
}

export async function batchUpdateValues(
  accessToken: string,
  spreadsheetId: string,
  data: Array<{ range: string; values: unknown[][] }>,
  valueInputOption: 'RAW' | 'USER_ENTERED' = 'RAW',
): Promise<void> {
  if (data.length === 0) return;
  await googleFetchJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption,
        data,
      }),
    },
  );
}

export function parseStartRowFromA1Range(a1Range: string | undefined): number | null {
  if (!a1Range) return null;
  const bangIdx = a1Range.lastIndexOf('!');
  const rangePart = bangIdx >= 0 ? a1Range.slice(bangIdx + 1) : a1Range;
  const match = rangePart.match(/[A-Za-z]+(\d+)/);
  if (!match) return null;
  const row = parseInt(match[1]!, 10);
  return Number.isFinite(row) ? row : null;
}

export async function appendSheetRows(
  accessToken: string,
  spreadsheetId: string,
  sheetName: string,
  rows: unknown[][],
  valueInputOption: 'RAW' | 'USER_ENTERED' = 'RAW',
  maxColumnIndex = 12,
): Promise<{ startRowNumber: number | null }> {
  if (rows.length === 0) return { startRowNumber: null };
  const range = encodeURIComponent(`${escapeSheetTitle(sheetName)}!A1:${colIndexToA1(maxColumnIndex)}1`);
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}:append` +
    `?valueInputOption=${valueInputOption}&insertDataOption=INSERT_ROWS&includeValuesInResponse=false`;

  const res = await googleFetchJson<{ updates?: { updatedRange?: string } }>(url, accessToken, {
    method: 'POST',
    body: JSON.stringify({ values: rows }),
  });

  return {
    startRowNumber: parseStartRowFromA1Range(res.updates?.updatedRange),
  };
}

export async function sheetsBatchUpdate<T = unknown>(
  accessToken: string,
  spreadsheetId: string,
  requests: unknown[],
): Promise<T> {
  if (requests.length === 0) return {} as T;
  return googleFetchJson<T>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({ requests }),
    },
  );
}

export async function deleteSheetRowsDescending(
  accessToken: string,
  spreadsheetId: string,
  sheetId: number,
  rowNumbers: number[],
): Promise<void> {
  const uniqueDescending = Array.from(new Set(rowNumbers.filter((r) => r >= 2))).sort(
    (a, b) => b - a,
  );
  if (uniqueDescending.length === 0) return;

  const requests = uniqueDescending.map((rowNumber) => ({
    deleteDimension: {
      range: {
        sheetId,
        dimension: 'ROWS',
        startIndex: rowNumber - 1,
        endIndex: rowNumber,
      },
    },
  }));

  try {
    await sheetsBatchUpdate(accessToken, spreadsheetId, requests);
  } catch (err) {
    // Compact existing tabs may have rowCount === deletedCount + frozenRowCount; append 1 buffer row and retry
    if (
      err instanceof GoogleApiError &&
      err.status === 400 &&
      /frozen/i.test(err.message)
    ) {
      await sheetsBatchUpdate(accessToken, spreadsheetId, [
        {
          appendDimension: {
            sheetId,
            dimension: 'ROWS',
            length: 1,
          },
        },
        ...requests,
      ]);
      return;
    }
    throw err;
  }
}

export async function updateSheetRowHeights(
  accessToken: string,
  spreadsheetId: string,
  sheetId: number,
  rowNumbers: number[],
  pixelSize: number,
): Promise<void> {
  const uniqueRows = Array.from(new Set(rowNumbers.filter((r) => r >= 2))).sort((a, b) => a - b);
  if (uniqueRows.length === 0) return;

  const requests = uniqueRows.map((rowNumber) => ({
    updateDimensionProperties: {
      range: {
        sheetId,
        dimension: 'ROWS',
        startIndex: rowNumber - 1,
        endIndex: rowNumber,
      },
      properties: { pixelSize },
      fields: 'pixelSize',
    },
  }));

  await sheetsBatchUpdate(accessToken, spreadsheetId, requests);
}
