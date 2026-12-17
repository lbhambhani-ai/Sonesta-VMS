import { CONFIG } from "../config.mjs";

const FINCH_MEMORY_CACHE_TTL_MS = 2 * 60 * 1000;
const finchMemoryCache = new Map();
const finchInFlight = new Map();

export function clearFinchCaches() {
  finchMemoryCache.clear();
}

// Wire order of `sonesta-labor-query` lines; must match OUTPUT_COLUMNS in finch/sonesta-labor.ts.
export const SONESTA_FINCH_COLUMNS = [
  "vms_tag",
  "fieldglass_site_name",
  "company_id",
  "company_name",
  "location",
  "shift_name",
  "full_name",
  "pro_rate",
  "date_of_shift_start",
  "work_date",
  "total_paid",
  "position",
  "partner_rate",
  "shift",
  "total_regular_hours_worked",
  "total_overtime_hours_worked",
  "worker_id",
  "state",
  "start_time",
  "end_time",
];

export function parseSonestaFinchPayload(payloadText = "") {
  const lines = String(payloadText || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const rows = [];
  for (const line of lines) {
    const parts = line.split("|");
    if (parts.length !== SONESTA_FINCH_COLUMNS.length) continue;
    const obj = Object.fromEntries(SONESTA_FINCH_COLUMNS.map((c, i) => [c, parts[i] ?? ""]));
    rows.push(obj);
  }
  return rows;
}

/**
 * Execute the live Sonesta Redshift SQL tool (`sonesta-labor-query`) via the Finch Runner Agent
 * (`POST https://finch.instawork.com/sonesta-labor-runner/run`).
 */
export async function fetchFinchSonestaShiftRows({ startDate, endDate, refresh = false } = {}) {
  if (!CONFIG.finchApiKey) {
    throw new Error("Missing FINCH_AGENT_API_KEY in environment / Replit Secrets.");
  }

  const memKey = `${startDate}|${endDate}`;
  if (!refresh) {
    const cached = finchMemoryCache.get(memKey);
    if (cached && Date.now() - cached.ts < FINCH_MEMORY_CACHE_TTL_MS) {
      return cached.value;
    }
  }
  if (finchInFlight.has(memKey)) {
    return finchInFlight.get(memKey);
  }

  const workPromise = (async () => {
    let lastErr = null;
    const url = `${CONFIG.finchBaseUrl.replace(/\/+$/, "")}/${CONFIG.finchAgentSlug}/run`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${CONFIG.finchApiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            inputs: {
              start_date: startDate,
              end_date: endDate,
            },
          }),
          signal: AbortSignal.timeout(120_000),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          lastErr = new Error(`Finch API HTTP ${res.status}: ${errText.slice(0, 240)}`);
          continue;
        }

        const body = await res.json();
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const actionMsg = messages.find(
          (m) => m.role === "action" && String(m.message || "").includes("payload")
        );
        if (!actionMsg) {
          // Check if tool ran and legitimately returned 0 rows
          const anyAction = messages.find((m) => m.role === "action");
          if (anyAction && /\[\s*\]/.test(String(anyAction.message || ""))) {
            const emptyOut = {
              source: "finch-redshift-live",
              runToken: `finch-${Date.now().toString(36)}`,
              rows: [],
            };
            finchMemoryCache.set(memKey, { ts: Date.now(), value: emptyOut });
            return emptyOut;
          }
          lastErr = new Error("Finch response did not include SQL tool payload.");
          continue;
        }

        const actionData = JSON.parse(actionMsg.message);
        const rawChunks = (
          Array.isArray(actionData)
            ? actionData
            : actionData.preview_for_parsing_hint || actionData.rows || [actionData]
        ).slice().sort((a, b) => Number(a?.chunk_id ?? 0) - Number(b?.chunk_id ?? 0));

        const expectedTotal = Math.max(
          0,
          ...rawChunks.map((c) => Number(c?.total_rows ?? 0) || 0)
        );
        const payloadText = rawChunks
          .map((c) => c?.payload || "")
          .filter(Boolean)
          .join("\n");
        let rows = parseSonestaFinchPayload(payloadText);

        // Guard against silent Finch action-preview truncation on very wide custom date ranges:
        // if Redshift reported more total_rows than arrived in chunks and the range spans >1 day,
        // automatically bisect [startDate..endDate] and merge/dedupe by shift ID.
        if (expectedTotal > 0 && rows.length < expectedTotal && startDate < endDate) {
          const sMs = Date.parse(`${startDate}T00:00:00Z`);
          const eMs = Date.parse(`${endDate}T00:00:00Z`);
          const spanDays = Math.round((eMs - sMs) / 86400000);
          if (spanDays >= 1) {
            const midLeft = new Date(sMs + Math.floor(spanDays / 2) * 86400000).toISOString().slice(0, 10);
            const midRight = new Date(Date.parse(`${midLeft}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
            const [leftRes, rightRes] = await Promise.all([
              fetchFinchSonestaShiftRows({ startDate, endDate: midLeft, refresh }),
              fetchFinchSonestaShiftRows({ startDate: midRight, endDate, refresh }),
            ]);
            const seen = new Set();
            rows = [];
            for (const r of [...(leftRes.rows || []), ...(rightRes.rows || [])]) {
              const key = `${r.shift || ""}|${r.work_date || ""}|${r.worker_id || ""}`;
              if (seen.has(key)) continue;
              seen.add(key);
              rows.push(r);
            }
          }
        }

        const out = {
          source: "finch-redshift-live",
          runToken: `finch-${Date.now().toString(36)}`,
          rows,
        };
        finchMemoryCache.set(memKey, { ts: Date.now(), value: out });
        return out;
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error(`Finch SQL tool "${CONFIG.finchToolSlug}" failed for ${startDate}..${endDate}`);
  })();

  finchInFlight.set(memKey, workPromise);
  try {
    return await workPromise;
  } finally {
    finchInFlight.delete(memKey);
  }
}
