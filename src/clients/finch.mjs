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
        const rawChunks = Array.isArray(actionData)
          ? actionData
          : actionData.preview_for_parsing_hint || actionData.rows || [actionData];
        const payloadText = rawChunks
          .map((c) => c?.payload || "")
          .filter(Boolean)
          .join("\n");
        const rows = parseSonestaFinchPayload(payloadText);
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
