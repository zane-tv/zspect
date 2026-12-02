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

export async function createDriveFolder(
  accessToken: string,
  folderName: string,
): Promise<{ id: string; name: string; webViewLink?: string }> {
  return googleFetchJson<{ id: string; name: string; webViewLink?: string }>(
    'https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink',
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({
        name: folderName,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    },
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

function buildStandardMainSheetFormattingRequests(sheetId: number): unknown[] {
  const columnWidths = [64, 118, 96, 118, 132, 240, 230, 320, 240, 270, 210, 120, 120];
  const widthRequests = columnWidths.map((pixelSize, index) => ({
    updateDimensionProperties: {
      range: {
        sheetId,
        dimension: 'COLUMNS',
        startIndex: index,
        endIndex: index + 1,
      },
      properties: { pixelSize },
      fields: 'pixelSize',
    },
  }));

  return [
    // Freeze row 1
    {
      updateSheetProperties: {
        properties: {
          sheetId,
          gridProperties: { frozenRowCount: 1 },
        },
        fields: 'gridProperties.frozenRowCount',
      },
    },
    // Style header row (#F5F5F7 fill, #1D1D1F bold, hairline bottom border)
    {
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: 0,
          endColumnIndex: 13,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.961, green: 0.961, blue: 0.969 },
            textFormat: {
              bold: true,
              fontSize: 10,
              foregroundColor: { red: 0.114, green: 0.114, blue: 0.122 },
            },
            verticalAlignment: 'MIDDLE',
            wrapStrategy: 'WRAP',
            borders: {
              bottom: {
                style: 'SOLID',
                color: { red: 0.839, green: 0.839, blue: 0.839 },
              },
            },
          },
        },
        fields:
          'userEnteredFormat(backgroundColor,textFormat,verticalAlignment,wrapStrategy,borders)',
      },
    },
    // Header row height
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 },
        properties: { pixelSize: 32 },
        fields: 'pixelSize',
      },
    },
    // Default text wrapping & top vertical alignment on body rows
    {
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: 500,
          startColumnIndex: 0,
          endColumnIndex: 11,
        },
        cell: {
          userEnteredFormat: {
            verticalAlignment: 'TOP',
            wrapStrategy: 'WRAP',
          },
        },
        fields: 'userEnteredFormat(verticalAlignment,wrapStrategy)',
      },
    },
    ...widthRequests,
    // Basic filter across visible columns (A..K)
    {
      setBasicFilter: {
        filter: {
          range: {
            sheetId,
            startRowIndex: 0,
            startColumnIndex: 0,
            endColumnIndex: 11,
          },
        },
      },
    },
    // Data validation dropdown: Type (col B = 1)
    {
      setDataValidation: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: 500,
          startColumnIndex: 1,
          endColumnIndex: 2,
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
    },
    // Data validation dropdown: Severity (col C = 2)
    {
      setDataValidation: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: 500,
          startColumnIndex: 2,
          endColumnIndex: 3,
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
    },
    // Data validation dropdown: Status (col D = 3)
    {
      setDataValidation: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: 500,
          startColumnIndex: 3,
          endColumnIndex: 4,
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
    },
    // Conditional formatting: subtle green tint when Status = resolved
    {
      addConditionalFormatRule: {
        index: 0,
        rule: {
          ranges: [
            {
              sheetId,
              startRowIndex: 1,
              endRowIndex: 500,
              startColumnIndex: 0,
              endColumnIndex: 11,
            },
          ],
          booleanRule: {
            condition: {
              type: 'CUSTOM_FORMULA',
              values: [{ userEnteredValue: '=LOWER($D2)="resolved"' }],
            },
            format: {
              backgroundColor: { red: 0.922, green: 0.973, blue: 0.933 },
            },
          },
        },
      },
    },
    // Conditional formatting: orange bold text for CRITICAL / HIGH severity
    {
      addConditionalFormatRule: {
        index: 1,
        rule: {
          ranges: [
            {
              sheetId,
              startRowIndex: 1,
              endRowIndex: 500,
              startColumnIndex: 2,
              endColumnIndex: 3,
            },
          ],
          booleanRule: {
            condition: {
              type: 'CUSTOM_FORMULA',
              values: [{ userEnteredValue: '=OR(UPPER(C2)="CRITICAL",UPPER(C2)="HIGH")' }],
            },
            format: {
              textFormat: {
                bold: true,
                foregroundColor: { red: 0.714, green: 0.267, blue: 0 },
              },
            },
          },
        },
      },
    },
    // Hide _pin_id (col 11) and _updated_at (col 12)
    {
      updateDimensionProperties: {
        range: {
          sheetId,
          dimension: 'COLUMNS',
          startIndex: 11,
          endIndex: 13,
        },
        properties: { hiddenByUser: true },
        fields: 'hiddenByUser',
      },
    },
  ];
}

function buildTechSheetFormattingRequests(techSheetId: number): unknown[] {
  const widths = [64, 240, 240, 300, 340, 360, 120];
  return [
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
            backgroundColor: { red: 0.961, green: 0.961, blue: 0.969 },
            textFormat: {
              bold: true,
              fontSize: 10,
              foregroundColor: { red: 0.114, green: 0.114, blue: 0.122 },
            },
            verticalAlignment: 'MIDDLE',
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,verticalAlignment)',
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

export async function createZSpectSpreadsheet(
  accessToken: string,
  params: { title: string; locale?: 'en' | 'vi' },
): Promise<{
  spreadsheetId: string;
  spreadsheetUrl: string;
  title: string;
  mainSheetName: string;
  mainSheetId: number;
  techSheetName: string;
  techSheetId: number;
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
              rowCount: 200,
              columnCount: 13,
              frozenRowCount: 1,
            },
          },
        },
        {
          properties: {
            title: DEFAULT_TECH_TAB_NAME,
            gridProperties: {
              rowCount: 200,
              columnCount: 7,
              frozenRowCount: 1,
            },
          },
        },
      ],
    }),
  });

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

  // Format sheets, add dropdowns, and hide metadata columns
  await sheetsBatchUpdate(accessToken, created.spreadsheetId, [
    ...buildStandardMainSheetFormattingRequests(mainSheetId),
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
            rowCount: 200,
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
    buildStandardMainSheetFormattingRequests(sheetId),
  );

  return {
    sheetId,
    title: finalTitle,
    index: props?.index ?? 0,
    rowCount: 200,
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
    await sheetsBatchUpdate(
      accessToken,
      params.spreadsheetId,
      buildStandardMainSheetFormattingRequests(params.sheetId),
    );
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
