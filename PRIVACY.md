# Privacy Policy for ZSpect

**Effective Date:** December 2, 2026  
**Developer:** Zane ([@zane-tv](https://github.com/zane-tv))  
**Contact:** [tientv.63.work@gmail.com](mailto:tientv.63.work@gmail.com)  
**Web Version:** [https://zane-tv.github.io/zspect/privacy](https://zane-tv.github.io/zspect/privacy)

## 1. Overview

**ZSpect** ("the Extension") is a client-side developer and QA browser extension for inspecting user interfaces, auditing accessibility contrast, saving UI design references, exporting bug/feedback reports, and optionally syncing QA sessions with your own Google Sheets.

By default, ZSpect operates on a **100% local-first, zero-telemetry architecture**. We do **not** run any backend server, and we do **not** collect, transmit, store on developer-controlled servers, sell, or share any personal data, browsing history, or website content.

## 2. Data Collection & Local Storage

- **No Developer Backend or Telemetry:** ZSpect makes zero network requests to any developer-owned, analytics, advertising, or third-party tracking server.
- **Local-Only Storage (Default):**
  - User interface preferences (`theme`, `locale`, and active session ID) are stored locally in your browser via `chrome.storage.local`.
  - Captured pins, annotated element screenshots, DOM/CSS metadata, sync snapshots, offline sync queue items, and `@ref` UI blueprints created by you are stored exclusively inside your local browser's `IndexedDB` (`ZSpectDB`).
- **User-Initiated Exports:** Data leaves your browser only when you explicitly copy a prompt/image to your clipboard, download an export file (`.xlsx`, `.zip`, or `.md`), or opt in to Google Sheets Sync.

## 3. Optional Opt-In Google Sheets & Google Drive Sync

ZSpect offers an **optional, strictly opt-in** 2-way Google Sheets sync feature. If you do not sign in with Google inside the Side Panel, ZSpect makes **zero** Google API network requests.

When you choose to enable Google Sheets Sync:

- **Direct Browser-to-Google Communication:** All OAuth and API requests go directly from your browser to Google (`accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com/drive/v3`, `sheets.googleapis.com/v4`). No intermediary developer server ever receives your OAuth tokens, spreadsheet contents, or screenshots.
- **Least-Privilege Scope (`drive.file` Only):** ZSpect requests only the narrow `https://www.googleapis.com/auth/drive.file` scope. It can access **only** spreadsheets and screenshot folders created by ZSpect or explicitly chosen by you via Google Picker—never unrelated files in your Google Drive.
- **Local OAuth Token Handling:** Your Google OAuth access token is stored locally in `chrome.storage.local` solely to authenticate your direct API calls and is revoked and cleared locally when you click **Sign out**.
- **MV3 Google Picker Bridge (`https://zane-tv.github.io/zspect/picker/`):** To comply with Chrome Manifest V3 Content Security Policy when opening Google Picker, ZSpect opens a static client-side HTML bridge page hosted on GitHub Pages. Parameters are passed strictly in the client-only URL fragment (`#`), which is never sent in HTTP requests to GitHub Pages and is cleared immediately via `history.replaceState`.
- **Screenshot Privacy Control:** Annotated PNG screenshots uploaded to your dedicated `ZSpect/Screenshots` Google Drive folder default to inline thumbnail mode (`=IMAGE(...)` in Google Sheets, which grants anyone-with-link read access to those uploaded PNGs so Google Sheets can render live previews). You can toggle **"Show inline thumbnails (`=IMAGE`)"** OFF per session at any time to switch to Private mode (`=HYPERLINK(...)`) and automatically revoke link-sharing permissions.
- **Google API Services User Data Policy:** ZSpect's use and transfer of information received from Google APIs strictly adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.

## 4. Automatic Secret Redaction

When capturing page diagnostics (such as failed API calls or DOM snippets) during an active inspection session, ZSpect automatically scrubs sensitive values—including `Authorization` headers, `Bearer` tokens, JWTs, API keys, cookies, sensitive URL query parameters, and `input[type="password"]` fields—replacing them with `[REDACTED]` before storing them in local `IndexedDB` or syncing them to your spreadsheet.

## 5. Permissions Usage

- **`activeTab` & `scripting`:** Used only when you activate ZSpect (via toolbar click, `Alt+Z`, or the Side Panel) to mount the inspector HUD on the current tab.
- **`host_permissions` (`<all_urls>`):** Enables inspecting and capturing annotated region screenshots across `localhost`, staging environments, production apps, and reference websites on any domain.
- **`sidePanel`:** Provides the docked ZSpect Workspace panel for managing multi-page QA sessions, exports, and optional Google Sheets sync.
- **`offscreen`:** Crops high-DPI element screenshots and renders numbered pin markers locally in memory using `OffscreenCanvas`.
- **`clipboardWrite`:** Copies annotated PNG screenshots or Markdown prompts to your clipboard only when you click a Copy button.
- **`storage`:** Saves your theme, language, active session, and local Google access token in your browser.
- **`identity`:** Powers optional opt-in Google OAuth (`chrome.identity.launchWebAuthFlow`) with `drive.file` scope when you click **Sign in with Google**.

## 6. Contact

Updates to this Privacy Policy will be published at [https://zane-tv.github.io/zspect/privacy](https://zane-tv.github.io/zspect/privacy) and in the official repository at [https://github.com/zane-tv/zspect](https://github.com/zane-tv/zspect). For questions, contact **Zane** at [tientv.63.work@gmail.com](mailto:tientv.63.work@gmail.com).
