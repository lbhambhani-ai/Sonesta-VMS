import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { CACHE_DIR, CONFIG, toDateKey } from "../config.mjs";
import { clearFinchCaches, fetchFinchSonestaShiftRows } from "./finch.mjs";

const SEED_FILE = resolve(CACHE_DIR, "sonesta_shifts_seed.json");
const MODE_MEMORY_CACHE_TTL_MS = 30 * 1000;
const modeMemoryCache = new Map();

export function clearModeCaches() {
  modeMemoryCache.clear();
  clearFinchCaches();
}

function basicAuthHeader() {
  if (!CONFIG.modeApiToken || !CONFIG.modeApiSecret) return "";
  const encoded = Buffer.from(`${CONFIG.modeApiToken}:${CONFIG.modeApiSecret}`).toString("base64");
  return `Basic ${encoded}`;
}

export function parseCsv(csvText, { asObjects = true } = {}) {
  const rows = [];
  let headers = null;
  let row = [];
  let field = "";
  let inQuotes = false;

  const commitRow = (finishedRow) => {
    if (finishedRow.length === 1 && finishedRow[0] === "") return;
    if (!headers) {
      headers = finishedRow.map((h) => h.trim());
      if (!asObjects) rows.push(finishedRow);
      return;
    }
    if (!asObjects) {
      rows.push(finishedRow);
      return;
    }
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = finishedRow[c] ?? "";
    }
    rows.push(obj);
  };

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(field);
      commitRow(row);
      row = [];
      field = "";
      i++;
    } else if (ch === "\n") {
      row.push(field);
      commitRow(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    commitRow(row);
  }
  return rows;
}

export function serializeCsvMatrix(matrix) {
  return matrix
    .map((row) =>
      row
        .map((cell) => {
          const s = String(cell ?? "");
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(",")
    )
    .join("\n");
}

function loadSeededRedshiftRows() {
  if (!existsSync(SEED_FILE)) return [];
  try {
    const raw = JSON.parse(readFileSync(SEED_FILE, "utf8"));
    if (Array.isArray(raw)) return raw;
    if (Array.isArray(raw.rows) && Array.isArray(raw.columns)) {
      const cols = raw.columns;
      return raw.rows.map((r) => Object.fromEntries(cols.map((c, idx) => [c, r[idx]])));
    }
    return [];
  } catch {
    return [];
  }
}

async function triggerFreshModeRun(auth, reportToken, { startDate, endDate }) {
  const parameters = {
    start_date: startDate,
    end_date: endDate,
    enterprise_VMS_name: "enterprise_vmssonesta",
    company: "",
  };
  const postRes = await fetch(`https://app.mode.com/api/instawork/reports/${reportToken}/runs`, {
    method: "POST",
    headers: {
      Authorization: auth,
      "Content-Type": "application/json",
      Accept: "application/hal+json",
    },
    body: JSON.stringify({ parameters }),
    signal: AbortSignal.timeout(15000),
  });
  if (!postRes.ok) return null;
  const runMeta = await postRes.json();
  const runHref = runMeta?._links?.self?.href;
  if (!runHref) return null;

  const deadline = Date.now() + 90 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const pollRes = await fetch(`https://app.mode.com${runHref}`, {
      headers: { Authorization: auth, Accept: "application/hal+json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!pollRes.ok) continue;
    const pollJson = await pollRes.json();
    const state = String(pollJson?.state || "").toLowerCase();
    if (state === "succeeded" || state === "completed") {
      return runHref;
    }
    if (state === "failed" || state === "cancelled" || state === "canceled") {
      return null;
    }
  }
  return null;
}

async function fetchModeRunMainChartRows(auth, runHref, mainQueryToken) {
  const qrsRes = await fetch(`https://app.mode.com${runHref}/query_runs`, {
    headers: { Authorization: auth, Accept: "application/hal+json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!qrsRes.ok) return null;
  const qrsJson = await qrsRes.json();
  const qrs = qrsJson?._embedded?.query_runs || [];
  const match = qrs.find((qr) => qr._links?.query?.href?.endsWith(`/${mainQueryToken}`));
  const resultHref = match?._links?.result?.href;
  if (!resultHref) return null;
  const csvRes = await fetch(`https://app.mode.com${resultHref}/content.csv`, {
    headers: { Authorization: auth, Accept: "text/csv" },
    signal: AbortSignal.timeout(25000),
  });
  if (!csvRes.ok) return null;
  const buf = Buffer.from(await csvRes.arrayBuffer());
  const unz = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf;
  const allRows = parseCsv(unz.toString("utf8"), { asObjects: true });
  const sonestaRows = allRows.filter(
    (r) =>
      String(r.vms_tag || "").trim() === "enterprise_vmssonesta" ||
      String(r.company_id || "").trim() === "15806" ||
      /sonesta|nautilus/i.test(String(r.company_name || ""))
  );
  if (sonestaRows.length === 0) return null;
  return {
    runToken: runHref.split("/").pop(),
    rows: sonestaRows,
  };
}

async function tryFetchLiveModeMainChart({ startDate, endDate, refresh = false } = {}) {
  const auth = basicAuthHeader();
  if (!auth) return null;
  const reportToken = CONFIG.modeReports.billing.reportToken;
  const mainQueryToken = CONFIG.modeReports.billing.queries.mainChart;
  try {
    if (refresh && startDate && endDate) {
      const freshHref = await triggerFreshModeRun(auth, reportToken, { startDate, endDate });
      if (freshHref) {
        const freshResult = await fetchModeRunMainChartRows(auth, freshHref, mainQueryToken);
        if (freshResult) {
          return {
            source: "mode-live-fresh-run",
            runToken: freshResult.runToken,
            rows: freshResult.rows,
          };
        }
      }
    }

    const metaRes = await fetch(`https://app.mode.com/api/instawork/reports/${reportToken}`, {
      headers: { Authorization: auth, Accept: "application/hal+json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!metaRes.ok) return null;
    const meta = await metaRes.json();
    const runHref = meta?._links?.last_successful_run?.href;
    if (!runHref) return null;
    const latestResult = await fetchModeRunMainChartRows(auth, runHref, mainQueryToken);
    if (latestResult) {
      return {
        source: "mode-live-api",
        runToken: latestResult.runToken,
        rows: latestResult.rows,
      };
    }
  } catch {
    // Fall back to Redshift / Mode snapshot
  }
  return null;
}

/**
 * Fetch Sonesta VMS shift rows for the requested rolling window [startDate .. endDate].
 * Primary live source: Finch Redshift SQL tool (`sonesta-labor-query` via `sonesta-labor-runner`).
 * Secondary fallback: Mode API (if valid credentials exist), then local cached seed snapshot.
 */
export async function fetchSonestaShiftRows({ startDate, endDate, refresh = false } = {}) {
  const memKey = `${startDate}|${endDate}`;
  if (!refresh) {
    const cached = modeMemoryCache.get(memKey);
    if (cached && Date.now() - cached.ts < MODE_MEMORY_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  let source = "redshift-mode-snapshot";
  let runToken = "seed-cache";
  let allRows = [];
  let liveError = "";

  // 1. Primary: Live Redshift via Finch Runner Agent
  if (CONFIG.finchApiKey) {
    try {
      const finchRes = await fetchFinchSonestaShiftRows({ startDate, endDate, refresh });
      if (finchRes && Array.isArray(finchRes.rows)) {
        source = finchRes.source;
        runToken = finchRes.runToken;
        allRows = finchRes.rows;
        if (allRows.length > 0) {
          try {
            writeFileSync(SEED_FILE, JSON.stringify(allRows, null, 2), "utf8");
          } catch {
            // ignore
          }
        }
      }
    } catch (err) {
      liveError = `Finch live query failed: ${err?.message || err}`;
    }
  } else {
    liveError = "FINCH_AGENT_API_KEY is not configured";
  }

  // 2. Secondary fallback: Live Mode API (if configured and Finch did not return rows)
  if (allRows.length === 0 && source !== "finch-redshift-live") {
    const liveMode = await tryFetchLiveModeMainChart({ startDate, endDate, refresh });
    if (liveMode && liveMode.rows.length > 0) {
      source = liveMode.source;
      runToken = liveMode.runToken;
      allRows = liveMode.rows;
      liveError = "";
      try {
        writeFileSync(SEED_FILE, JSON.stringify(allRows, null, 2), "utf8");
      } catch {
        // ignore
      }
    }
  }

  // 3. Tertiary fallback: Local seed file (only if live sources failed)
  if (allRows.length === 0 && source !== "finch-redshift-live") {
    const seeded = loadSeededRedshiftRows();
    if (seeded.length > 0) {
      allRows = seeded;
      source = "redshift-seed-fallback";
    }
  }

  const cleanStart = toDateKey(startDate);
  const cleanEnd = toDateKey(endDate);

  const windowRows = allRows.filter((r) => {
    const dKey = toDateKey(r.work_date || r.date_of_shift_start || r.work_date_mdy || r.workdate);
    if (!dKey) return false;
    if (cleanStart && dKey < cleanStart) return false;
    if (cleanEnd && dKey > cleanEnd) return false;
    return true;
  });

  // Never silently return an empty window when the live query errored (prevents writing blank CSVs/workbooks to Drive)
  if (windowRows.length === 0 && liveError) {
    throw new Error(
      `Unable to load live Sonesta shift rows for ${cleanStart}..${cleanEnd} (${liveError}). Aborting to prevent writing blank files to Google Drive.`
    );
  }

  const payload = {
    source,
    reportToken: CONFIG.modeReports.billing.reportToken,
    mainChartQueryToken: CONFIG.modeReports.billing.queries.mainChart,
    sonestaQueryToken: CONFIG.modeReports.billing.queries.vmsSonesta,
    runToken,
    liveError,
    totalHistoricalRows: allRows.length,
    windowRowCount: windowRows.length,
    rows: windowRows,
    allHistoricalRows: allRows,
  };

  modeMemoryCache.set(memKey, { ts: Date.now(), value: payload });
  return payload;
}
