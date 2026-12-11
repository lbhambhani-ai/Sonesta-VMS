import pg from "pg";
import { CONFIG } from "../config.mjs";

const { Pool } = pg;

let pool = null;
let dbReady = false;
let dbInitPromise = null;
let lastDbError = "";
let activeDbTarget = "none";

export function resolveDatabaseConfig() {
  const prodUrl =
    process.env.PRODUCTION_DATABASE_URL ||
    process.env.PROD_DATABASE_URL ||
    process.env.REPLIT_PRODUCTION_DATABASE_URL ||
    "";
  const standardUrl = process.env.DATABASE_URL || "";
  const isProdDeployment =
    process.env.REPLIT_DEPLOYMENT === "1" ||
    (process.env.APP_ENV || "").toLowerCase() === "production" ||
    Boolean(prodUrl);

  const connectionString = (prodUrl || standardUrl).trim();
  if (!connectionString) {
    return {
      connectionString: "",
      target: "unconfigured",
      isProduction: false,
      host: "",
      database: "",
    };
  }

  let host = "";
  let database = "";
  try {
    const parsed = new URL(connectionString);
    host = parsed.hostname || "";
    database = (parsed.pathname || "").replace(/^\//, "");
  } catch {
    // ignore
  }

  return {
    connectionString,
    target: prodUrl ? "production_override" : isProdDeployment ? "production" : "development_or_default",
    isProduction: isProdDeployment,
    host,
    database,
  };
}

export function getPool() {
  if (pool) return pool;
  const cfg = resolveDatabaseConfig();
  if (!cfg.connectionString) return null;

  activeDbTarget = cfg.target;
  const needsSsl =
    /sslmode=require/i.test(cfg.connectionString) ||
    cfg.host.includes(".neon.tech") ||
    cfg.host.includes(".replit.") ||
    cfg.host.includes(".aws.neon.tech");

  pool = new Pool({
    connectionString: cfg.connectionString,
    max: 6,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });

  pool.on("error", (err) => {
    lastDbError = err?.message || String(err);
  });

  return pool;
}

export async function initDatabase() {
  if (dbInitPromise) return dbInitPromise;
  dbInitPromise = (async () => {
    const p = getPool();
    if (!p) {
      dbReady = false;
      return { ok: false, reason: "No DATABASE_URL configured (using local disk persistence)" };
    }
    try {
      await p.query(`
        CREATE TABLE IF NOT EXISTS sonesta_automation_events (
          id TEXT PRIMARY KEY,
          ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          level TEXT NOT NULL,
          phase TEXT NOT NULL,
          step TEXT NOT NULL,
          cycle TEXT NOT NULL DEFAULT '',
          actor TEXT NOT NULL DEFAULT '',
          message TEXT NOT NULL,
          details TEXT NOT NULL DEFAULT '',
          sheet_url TEXT NOT NULL DEFAULT ''
        );
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS sonesta_generated_artifacts (
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          cycle TEXT NOT NULL DEFAULT '',
          mime_type TEXT NOT NULL,
          content BYTEA NOT NULL,
          size_bytes INTEGER NOT NULL,
          actor TEXT NOT NULL DEFAULT '',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (kind, name)
        );
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS sonesta_kv_store (
          key TEXT PRIMARY KEY,
          value_json JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      dbReady = true;
      lastDbError = "";
      return { ok: true, target: activeDbTarget };
    } catch (err) {
      dbReady = false;
      lastDbError = err?.message || String(err);
      return { ok: false, reason: lastDbError };
    }
  })();
  return dbInitPromise;
}

export async function dbInsertEvent(entry) {
  const p = getPool();
  if (!p) return false;
  try {
    if (!dbReady) await initDatabase();
    if (!dbReady) return false;
    await p.query(
      `INSERT INTO sonesta_automation_events (id, ts, level, phase, step, cycle, actor, message, details, sheet_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         ts = EXCLUDED.ts,
         level = EXCLUDED.level,
         phase = EXCLUDED.phase,
         step = EXCLUDED.step,
         cycle = EXCLUDED.cycle,
         actor = EXCLUDED.actor,
         message = EXCLUDED.message,
         details = EXCLUDED.details,
         sheet_url = EXCLUDED.sheet_url`,
      [
        entry.id,
        entry.timestamp || new Date().toISOString(),
        entry.level || "INFO",
        entry.phase || "SYSTEM",
        entry.step || "STEP",
        entry.cycle || "",
        entry.actor || CONFIG.submittedBy || "system@instawork.com",
        entry.message || "",
        entry.details || "",
        entry.sheetUrl || "",
      ]
    );
    return true;
  } catch {
    return false;
  }
}

export async function dbLoadRecentEvents(limit = 500) {
  const p = getPool();
  if (!p) return null;
  try {
    if (!dbReady) await initDatabase();
    if (!dbReady) return null;
    const { rows } = await p.query(
      `SELECT id, ts, level, phase, step, cycle, actor, message, details, sheet_url
       FROM (
         SELECT id, ts, level, phase, step, cycle, actor, message, details, sheet_url
         FROM sonesta_automation_events
         ORDER BY ts DESC
         LIMIT $1
       ) sub
       ORDER BY ts ASC`,
      [limit]
    );
    return rows.map((r) => ({
      id: r.id,
      timestamp: r.ts instanceof Date ? r.ts.toISOString() : String(r.ts),
      level: r.level,
      phase: r.phase,
      step: r.step,
      cycle: r.cycle || "",
      actor: r.actor || "",
      message: r.message || "",
      details: r.details || "",
      sheetUrl: r.sheet_url || "",
    }));
  } catch {
    return null;
  }
}

export async function dbClearEvents() {
  const p = getPool();
  if (!p) return false;
  try {
    if (!dbReady) await initDatabase();
    if (!dbReady) return false;
    await p.query(`DELETE FROM sonesta_automation_events`);
    return true;
  } catch {
    return false;
  }
}

export async function dbSaveArtifact({ kind, name, cycle = "", mimeType, contentBuffer, actor = "" }) {
  const p = getPool();
  if (!p || !contentBuffer) return false;
  try {
    if (!dbReady) await initDatabase();
    if (!dbReady) return false;
    const buf = Buffer.isBuffer(contentBuffer) ? contentBuffer : Buffer.from(contentBuffer);
    await p.query(
      `INSERT INTO sonesta_generated_artifacts (kind, name, cycle, mime_type, content, size_bytes, actor, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (kind, name) DO UPDATE SET
         cycle = EXCLUDED.cycle,
         mime_type = EXCLUDED.mime_type,
         content = EXCLUDED.content,
         size_bytes = EXCLUDED.size_bytes,
         actor = EXCLUDED.actor,
         updated_at = NOW()`,
      [kind, name, cycle, mimeType, buf, buf.length, actor]
    );
    return true;
  } catch {
    return false;
  }
}

export async function dbGetArtifact(kind, name) {
  const p = getPool();
  if (!p) return null;
  try {
    if (!dbReady) await initDatabase();
    if (!dbReady) return null;
    const { rows } = await p.query(
      `SELECT kind, name, cycle, mime_type, content, size_bytes, actor, updated_at
       FROM sonesta_generated_artifacts
       WHERE kind = $1 AND name = $2
       LIMIT 1`,
      [kind, name]
    );
    return rows[0] || null;
  } catch {
    return null;
  }
}

export async function dbSetKv(key, value) {
  const p = getPool();
  if (!p) return false;
  try {
    if (!dbReady) await initDatabase();
    if (!dbReady) return false;
    await p.query(
      `INSERT INTO sonesta_kv_store (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         updated_at = NOW()`,
      [key, JSON.stringify(value ?? null)]
    );
    return true;
  } catch {
    return false;
  }
}

export async function dbGetKv(key) {
  const p = getPool();
  if (!p) return null;
  try {
    if (!dbReady) await initDatabase();
    if (!dbReady) return null;
    const { rows } = await p.query(`SELECT value_json FROM sonesta_kv_store WHERE key = $1 LIMIT 1`, [key]);
    return rows[0]?.value_json || null;
  } catch {
    return null;
  }
}

export async function getDatabaseStatus() {
  const cfg = resolveDatabaseConfig();
  const p = getPool();
  if (!p) {
    return {
      connected: false,
      target: "local_disk",
      isProduction: false,
      host: "localhost",
      database: "output/logs + output/workrecords",
      error: "",
    };
  }
  try {
    if (!dbReady) await initDatabase();
    return {
      connected: dbReady,
      target: activeDbTarget || cfg.target,
      isProduction: cfg.isProduction,
      host: cfg.host,
      database: cfg.database,
      error: lastDbError,
    };
  } catch (err) {
    return {
      connected: false,
      target: cfg.target,
      isProduction: cfg.isProduction,
      host: cfg.host,
      database: cfg.database,
      error: err?.message || String(err),
    };
  }
}
