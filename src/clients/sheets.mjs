import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { GOOGLE_SA_FILE, LOCAL_SA_FILE } from "../config.mjs";

const tokenCache = new Map();

function base64Url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function loadServiceAccountJson() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  }
  if (existsSync(GOOGLE_SA_FILE)) {
    return JSON.parse(readFileSync(GOOGLE_SA_FILE, "utf8"));
  }
  if (existsSync(LOCAL_SA_FILE)) {
    return JSON.parse(readFileSync(LOCAL_SA_FILE, "utf8"));
  }
  throw new Error(`Google Service Account file not found at ${GOOGLE_SA_FILE}`);
}

export async function getGoogleAccessToken({ subject = "" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const cached = tokenCache.get(subject);
  if (cached && now < cached.expiry - 60) {
    return cached.token;
  }
  const sa = loadServiceAccountJson();
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive",
      aud: sa.token_uri || "https://oauth2.googleapis.com/token",
      exp: now + 3600,
      iat: now,
      ...(subject ? { sub: subject } : {}),
    })
  );
  const signingInput = `${header}.${claim}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64Url(signer.sign(sa.private_key));
  const jwt = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: jwt,
  });

  const res = await fetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    throw new Error(`Google OAuth token failed (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  tokenCache.set(subject, { token: data.access_token, expiry: now + (data.expires_in || 3600) });
  return data.access_token;
}

async function sheetsRequest(path, { method = "GET", body } = {}) {
  const token = await getGoogleAccessToken();
  const url = path.startsWith("http")
    ? path
    : `https://sheets.googleapis.com/v4/spreadsheets${path}`;
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers, body: payload });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Google Sheets ${method} ${path} failed (${res.status}): ${errText.slice(0, 400)}`);
  }
  return res.json();
}

export async function getSpreadsheetMeta(spreadsheetId) {
  return sheetsRequest(`/${spreadsheetId}?includeGridData=false`);
}

export async function readSheetRange(spreadsheetId, range, valueRenderOption = "FORMATTED_VALUE") {
  const encoded = encodeURIComponent(range);
  const data = await sheetsRequest(
    `/${spreadsheetId}/values/${encoded}?valueRenderOption=${valueRenderOption}`
  );
  return data.values || [];
}

const SHEET_OBJECTS_CACHE_TTL_MS = 25 * 1000;
const sheetObjectsCache = new Map();

export function clearSheetsCaches() {
  sheetObjectsCache.clear();
}

export async function ensureTabs(spreadsheetId, tabSpecs) {
  const meta = await getSpreadsheetMeta(spreadsheetId);
  const existing = new Map(
    (meta.sheets || []).map((s) => [s.properties.title, s.properties])
  );
  const requests = [];

  for (const spec of tabSpecs) {
    const title = typeof spec === "string" ? spec : spec.title;
    const rows = Math.max(100, (spec.rows || 300) + 20);
    const cols = Math.max(16, (spec.cols || 16) + 4);
    if (!existing.has(title)) {
      requests.push({
        addSheet: {
          properties: {
            title,
            gridProperties: {
              rowCount: rows,
              columnCount: cols,
              frozenRowCount: 1,
            },
          },
        },
      });
    } else {
      const props = existing.get(title);
      const curRows = props.gridProperties?.rowCount || 1000;
      const curCols = props.gridProperties?.columnCount || 26;
      if (rows > curRows || cols > curCols) {
        requests.push({
          updateSheetProperties: {
            properties: {
              sheetId: props.sheetId,
              gridProperties: {
                rowCount: Math.max(curRows, rows),
                columnCount: Math.max(curCols, cols),
                frozenRowCount: 1,
              },
            },
            fields: "gridProperties(rowCount,columnCount,frozenRowCount)",
          },
        });
      }
    }
  }

  if (requests.length > 0) {
    await sheetsRequest(`/${spreadsheetId}:batchUpdate`, {
      method: "POST",
      body: { requests },
    });
  }

  const updatedMeta = await getSpreadsheetMeta(spreadsheetId);
  return new Map((updatedMeta.sheets || []).map((s) => [s.properties.title, s.properties]));
}

export async function writeTabsBatch(
  spreadsheetId,
  tabPayloads,
  { valueInputOption = "USER_ENTERED", removeDefaultSheet1 = true, pruneUnexpectedTabs = false } = {}
) {
  const specs = tabPayloads.map((tp) => ({
    title: tp.title,
    rows: (tp.values?.length || 1) + 20,
    cols: (tp.values?.[0]?.length || 16) + 4,
  }));
  const sheetMap = await ensureTabs(spreadsheetId, specs);

  const rangesToClear = tabPayloads.map((tp) => `'${tp.title.replace(/'/g, "''")}'!A1:ZZ50000`);
  if (rangesToClear.length > 0) {
    await sheetsRequest(`/${spreadsheetId}/values:batchClear`, {
      method: "POST",
      body: { ranges: rangesToClear },
    });
  }

  const byInputOption = new Map();
  for (const tp of tabPayloads) {
    if (!tp.values || tp.values.length === 0) continue;
    const opt = tp.valueInputOption || valueInputOption;
    if (!byInputOption.has(opt)) byInputOption.set(opt, []);
    byInputOption.get(opt).push({
      range: `'${tp.title.replace(/'/g, "''")}'!A1`,
      majorDimension: "ROWS",
      values: tp.values,
    });
  }

  for (const [opt, data] of byInputOption.entries()) {
    await sheetsRequest(`/${spreadsheetId}/values:batchUpdate`, {
      method: "POST",
      body: {
        valueInputOption: opt,
        data,
      },
    });
  }

  const formatRequests = [];
  const expectedTitles = new Set(tabPayloads.map((tp) => tp.title));
  for (const tp of tabPayloads) {
    const props = sheetMap.get(tp.title);
    if (!props) continue;
    formatRequests.push({
      repeatCell: {
        range: {
          sheetId: props.sheetId,
          startRowIndex: 0,
          endRowIndex: 1,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.95, green: 0.93, blue: 0.89 },
            textFormat: { bold: true },
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
      },
    });
  }

  if (pruneUnexpectedTabs) {
    for (const [title, props] of sheetMap.entries()) {
      if (!expectedTitles.has(title) && sheetMap.size > 1) {
        formatRequests.push({
          deleteSheet: { sheetId: props.sheetId },
        });
      }
    }
  } else if (
    removeDefaultSheet1 &&
    sheetMap.has("Sheet1") &&
    !expectedTitles.has("Sheet1") &&
    sheetMap.size > 1
  ) {
    formatRequests.push({
      deleteSheet: { sheetId: sheetMap.get("Sheet1").sheetId },
    });
  }

  if (formatRequests.length > 0) {
    await sheetsRequest(`/${spreadsheetId}:batchUpdate`, {
      method: "POST",
      body: { requests: formatRequests },
    }).catch(() => {});
  }

  for (const key of sheetObjectsCache.keys()) {
    if (key.startsWith(`${spreadsheetId}|`)) {
      sheetObjectsCache.delete(key);
    }
  }

  return sheetMap;
}
