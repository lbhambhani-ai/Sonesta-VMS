import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  CONFIG,
  FILES_COM_BASE,
  LOGS_DIR,
  WORKBOOKS_OUT_DIR,
  WORKRECORDS_OUT_DIR,
  getRealTimeTodayKey,
  resolveRolling14DayWindow,
} from "./config.mjs";
import {
  dbClearEvents,
  dbGetKv,
  dbInsertEvent,
  dbLoadRecentEvents,
  dbSaveArtifact,
  dbSetKv,
  initDatabase,
} from "./clients/db.mjs";
import { uploadSonestaOutputsToDrive } from "./clients/drive.mjs";
import {
  clearFilesComCaches,
  fetchWorkRecordsFolderListing,
  launchFilesComBrowser,
  safeGoto,
} from "./clients/files-com.mjs";
import { clearModeCaches } from "./clients/mode.mjs";
import {
  clearSheetsCaches,
  getSpreadsheetMeta,
  readSheetRange,
  writeTabsBatch,
} from "./clients/sheets.mjs";
import {
  loadLocalSheetsCache,
  runSonestaLaborWorkflow,
} from "./workflows/sonesta-labor.mjs";

export const POST_COMPLETION_RESET_MS = Number(process.env.POST_COMPLETION_RESET_MS || 2 * 60 * 60 * 1000);

try {
  mkdirSync(LOGS_DIR, { recursive: true });
} catch {
  // ignore read-only filesystem during boot
}
const EVENTS_FILE = resolve(LOGS_DIR, "events_history.json");

let eventCounter = 1;
let events = [];

export function normalizeActorEmail(actor) {
  const raw = String(actor || "").trim().toLowerCase();
  if (
    !raw ||
    raw === "system" ||
    raw === "system@instawork.com" ||
    raw === "anonymous" ||
    raw === "anonymous@instawork.com"
  ) {
    return "system@instawork.com";
  }
  if (raw === "lakshya" || raw === "lakshaya") {
    return "lbhambhani@instawork.com";
  }
  if (!raw.includes("@")) {
    return "system@instawork.com";
  }
  return raw;
}

if (existsSync(EVENTS_FILE)) {
  try {
    events = JSON.parse(readFileSync(EVENTS_FILE, "utf8")).map((e) => ({
      ...e,
      actor: normalizeActorEmail(e.actor || "system@instawork.com"),
    }));
    eventCounter = events.length + 1;
  } catch {
    events = [];
  }
}

const sseClients = new Set();
let currentActorEmail = "lbhambhani@instawork.com";

export function setCurrentActor(actor) {
  const normalized = normalizeActorEmail(actor);
  if (normalized && normalized !== "system@instawork.com") {
    currentActorEmail = normalized;
  }
  return currentActorEmail;
}

export function getCurrentActor() {
  return currentActorEmail;
}

const defaultWindow = resolveRolling14DayWindow(getRealTimeTodayKey());

export const controllerState = {
  status: "IDLE", // IDLE | RUNNING | PAUSED | STOPPED | COMPLETED | ERROR
  currentStep: "Ready · 14-day rolling window staged",
  currentAct: null,
  lastActor: CONFIG.submittedBy || "lbhambhani@instawork.com",
  lastAction: null,
  runScope: "all", // "all" | "consolidate_only" | "verify_ftp" | "include_supplementary"
  progress: 0,
  activePageIndex: 0,
  pages: [],
  currentUrl: "",
  currentTitle: "",
  lastFrameAt: null,
  completedAt: null,
  autoResetAt: null,
  lastResetAt: null,
  browserError: "",
  resultFiles: [],
  lastLaborResult: null,
  lastDriveUpload: null,
  selectedWindow: {
    startDate: defaultWindow.startDate,
    endDate: defaultWindow.endDate,
    referenceDate: defaultWindow.anchorDate,
    compactStamp: defaultWindow.compactStamp,
  },
};

export function logEvent({
  level = "INFO",
  phase = "SYSTEM",
  step = "",
  message = "",
  details = null,
  cycle = "",
  sheetUrl = "",
  actor = "",
} = {}) {
  const resolvedActor = normalizeActorEmail(actor || currentActorEmail || "system@instawork.com");
  const entry = {
    id: `EVT-${String(eventCounter++).padStart(4, "0")}`,
    timestamp: new Date().toISOString(),
    level,
    phase,
    step,
    cycle: cycle || `${controllerState.selectedWindow?.startDate || ""}..${controllerState.selectedWindow?.endDate || ""}`,
    actor: resolvedActor,
    message,
    details: details ? (typeof details === "string" ? details : JSON.stringify(details)) : "",
    sheetUrl,
  };
  controllerState.lastActor = resolvedActor;
  controllerState.lastAction = {
    id: entry.id,
    timestamp: entry.timestamp,
    level,
    phase,
    step,
    cycle: entry.cycle,
    actor: resolvedActor,
    message,
    sheetUrl,
  };
  events.push(entry);
  if (events.length > 2000) {
    events = events.slice(-2000);
  }
  try {
    writeFileSync(EVENTS_FILE, JSON.stringify(events.slice(-500), null, 2), "utf8");
  } catch {
    // ignore
  }
  dbInsertEvent(entry).catch(() => {});
  const payload = `data: ${JSON.stringify({ type: "event", event: entry })}\n\n`;
  for (const client of sseClients) {
    if (!client._isAdminSse) continue;
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
  return entry;
}

export function broadcastStatus() {
  const payload = `data: ${JSON.stringify({
    type: "status",
    state: controllerState,
  })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

export function getEvents() {
  return events;
}

export function clearEvents({ actor = "" } = {}) {
  if (actor) setCurrentActor(actor);
  events = [];
  eventCounter = 1;
  try {
    writeFileSync(EVENTS_FILE, "[]", "utf8");
  } catch {
    // ignore
  }
  dbClearEvents().catch(() => {});
  logEvent({
    level: "INFO",
    phase: "SYSTEM",
    step: "CLEAR_LOGS",
    actor: actor || currentActorEmail,
    message: `Event log history cleared by ${actor || currentActorEmail}`,
  });
}

const MAX_SSE_CLIENTS = 25;

export function registerSseClient(res, { isAdmin = false } = {}) {
  res._isAdminSse = Boolean(isAdmin);
  while (sseClients.size >= MAX_SSE_CLIENTS) {
    const oldest = sseClients.values().next().value;
    sseClients.delete(oldest);
    try {
      oldest.end();
    } catch {
      // ignore
    }
  }
  sseClients.add(res);
  res.write(
    `data: ${JSON.stringify({
      type: "init",
      state: controllerState,
      events: isAdmin ? events.slice(-250) : [],
    })}\n\n`
  );
  if (latestScreenshotBuf) {
    res.write(
      `data: ${JSON.stringify({
        type: "frame",
        ts: Date.now(),
        url: controllerState.currentUrl || `${FILES_COM_BASE}/files/CustomerData/SON/WorkRecords`,
        title: controllerState.currentTitle || "Files.com · WorkRecords",
        pages: controllerState.pages || [],
      })}\n\n`
    );
  }
  res.on("close", () => {
    sseClients.delete(res);
  });
}

let activeBrowserSession = null;
let browserSessionLaunchPromise = null;
let latestScreenshotBuf = null;
let screenshotInterval = null;
let autoResetTimer = null;
let pauseResolvers = [];
let stopRequested = false;
let activeRunId = 0;
let currentRunPromise = null;

function clearAutoResetTimer() {
  if (autoResetTimer) {
    clearTimeout(autoResetTimer);
    autoResetTimer = null;
  }
}

export async function resetToInitialState({ reason = "2h post-completion window elapsed" } = {}) {
  clearAutoResetTimer();
  if (controllerState.status === "RUNNING" || controllerState.status === "PAUSED") {
    return controllerState;
  }
  clearModeCaches();
  clearFilesComCaches();
  clearSheetsCaches();
  stopFrameStreaming();
  if (activeBrowserSession?.context) {
    try {
      await activeBrowserSession.context.close();
    } catch {
      // ignore
    }
    activeBrowserSession = null;
  }
  latestScreenshotBuf = null;
  controllerState.status = "IDLE";
  controllerState.currentStep = "Ready";
  controllerState.progress = 0;
  controllerState.currentAct = null;
  controllerState.resultFiles = [];
  controllerState.completedAt = null;
  controllerState.autoResetAt = null;
  controllerState.lastResetAt = new Date().toISOString();
  controllerState.currentUrl = "";
  controllerState.currentTitle = "";
  controllerState.lastFrameAt = null;
  controllerState.pages = [];
  controllerState.browserError = "";

  logEvent({
    level: "INFO",
    phase: "SYSTEM",
    step: "AUTO_RESET_INITIAL_STATE",
    cycle: `${controllerState.selectedWindow.startDate}..${controllerState.selectedWindow.endDate}`,
    message: `Studio reset to initial IDLE state (${reason}).`,
  });
  broadcastStatus();
  return controllerState;
}

function schedulePostCompletionReset() {
  clearAutoResetTimer();
  const completedMs = Date.now();
  controllerState.completedAt = new Date(completedMs).toISOString();
  controllerState.autoResetAt = new Date(completedMs + POST_COMPLETION_RESET_MS).toISOString();
  autoResetTimer = setTimeout(() => {
    resetToInitialState({ reason: "2 hours elapsed since completion" }).catch(() => {});
  }, POST_COMPLETION_RESET_MS);
  if (typeof autoResetTimer.unref === "function") {
    autoResetTimer.unref();
  }
}

function isSessionHealthy(session) {
  if (!session?.context || session.closed) return false;
  try {
    session.context.pages();
    return true;
  } catch {
    return false;
  }
}

async function getHealthyBrowserSession({ forceRestart = false } = {}) {
  if (forceRestart && activeBrowserSession) {
    try {
      await activeBrowserSession.context?.close();
    } catch {
      // ignore
    }
    activeBrowserSession = null;
  }
  if (!forceRestart && isSessionHealthy(activeBrowserSession)) {
    try {
      const pg = await Promise.race([
        activeBrowserSession.getPage(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("getPage timeout")), 3500)),
      ]);
      activeBrowserSession.activePage = pg;
      return activeBrowserSession;
    } catch {
      try {
        await activeBrowserSession.context?.close();
      } catch {
        // ignore
      }
      activeBrowserSession = null;
    }
  }
  if (browserSessionLaunchPromise && !forceRestart) {
    return await browserSessionLaunchPromise;
  }
  browserSessionLaunchPromise = (async () => {
    try {
      const session = await launchFilesComBrowser({ headless: true, killExisting: true });
      const page = await session.getPage();
      await page.setViewportSize({ width: 1280, height: 760 });
      const wrapped = {
        ...session,
        closed: false,
        activePage: page,
      };
      session.context.on("close", () => {
        wrapped.closed = true;
        if (activeBrowserSession === wrapped) activeBrowserSession = null;
      });
      activeBrowserSession = wrapped;
      return wrapped;
    } finally {
      browserSessionLaunchPromise = null;
    }
  })();
  return await browserSessionLaunchPromise;
}

export function getLatestScreenshot() {
  return latestScreenshotBuf;
}

async function captureActivePageFrame() {
  if (!activeBrowserSession || !activeBrowserSession.activePage) return;
  try {
    const pg = activeBrowserSession.activePage;
    if (pg.isClosed()) return;
    const buf = await pg.screenshot({ type: "jpeg", quality: 75, timeout: 3000 });
    latestScreenshotBuf = buf;
    controllerState.currentUrl = pg.url();
    controllerState.currentTitle = await pg.title().catch(() => "Files.com · WorkRecords");
    controllerState.lastFrameAt = new Date().toISOString();
    const allPages = activeBrowserSession.context.pages();
    controllerState.pages = await Promise.all(
      allPages.map(async (p, idx) => ({
        index: idx,
        url: p.url(),
        title: (await p.title().catch(() => "")) || `Tab ${idx + 1}`,
        active: p === pg,
      }))
    );
    const frameNotify = `data: ${JSON.stringify({
      type: "frame",
      ts: Date.now(),
      url: controllerState.currentUrl,
      title: controllerState.currentTitle,
      pages: controllerState.pages,
    })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frameNotify);
      } catch {
        sseClients.delete(client);
      }
    }
  } catch {
    // ignore transient navigation screenshot errors
  }
}

function startFrameStreaming() {
  if (screenshotInterval) clearInterval(screenshotInterval);
  screenshotInterval = setInterval(() => {
    captureActivePageFrame();
  }, 850);
}

function stopFrameStreaming() {
  if (screenshotInterval) {
    clearInterval(screenshotInterval);
    screenshotInterval = null;
  }
}

async function checkpoint(stepLabel, progressPct = null, actMeta = null) {
  if (stepLabel) controllerState.currentStep = stepLabel;
  if (progressPct !== null) controllerState.progress = progressPct;
  if (actMeta) {
    controllerState.currentAct = {
      ...actMeta,
      actor: actMeta.actor || currentActorEmail,
      updatedAt: new Date().toISOString(),
    };
  }
  broadcastStatus();

  if (stopRequested) {
    throw new Error("AUTOMATION_STOPPED_BY_USER");
  }

  while (controllerState.status === "PAUSED") {
    await captureActivePageFrame();
    await new Promise((r) => {
      pauseResolvers.push(r);
    });
    if (stopRequested) {
      throw new Error("AUTOMATION_STOPPED_BY_USER");
    }
  }
}

export function pauseAutomation({ actor = "" } = {}) {
  if (actor) setCurrentActor(actor);
  if (controllerState.status === "RUNNING") {
    controllerState.status = "PAUSED";
    if (controllerState.currentAct) {
      controllerState.currentAct = {
        ...controllerState.currentAct,
        tag: `PAUSED · ${controllerState.currentAct.tag.replace(/^PAUSED · /, "")}`,
        subtitle: `Paused at "${controllerState.currentStep}" — press Play / Resume to continue from this exact step.`,
        state: "paused",
        updatedAt: new Date().toISOString(),
      };
    }
    logEvent({
      level: "WARN",
      phase: "BROWSER_CONTROL",
      step: "PAUSE",
      actor: actor || currentActorEmail,
      message: `Automation paused by ${actor || currentActorEmail} at step: "${controllerState.currentStep}".`,
    });
    broadcastStatus();
  }
  return controllerState;
}

export function resumeAutomation({ actor = "" } = {}) {
  if (actor) setCurrentActor(actor);
  if (controllerState.status === "PAUSED") {
    controllerState.status = "RUNNING";
    if (controllerState.currentAct) {
      controllerState.currentAct = {
        ...controllerState.currentAct,
        tag: controllerState.currentAct.tag.replace(/^PAUSED · /, ""),
        subtitle: `Resuming "${controllerState.currentStep}"...`,
        state: "running",
        updatedAt: new Date().toISOString(),
      };
    }
    logEvent({
      level: "INFO",
      phase: "BROWSER_CONTROL",
      step: "PLAY_RESUME",
      actor: actor || currentActorEmail,
      message: `Automation resumed by ${actor || currentActorEmail} from step: "${controllerState.currentStep}".`,
    });
    const resolvers = pauseResolvers.splice(0, pauseResolvers.length);
    for (const r of resolvers) r();
    broadcastStatus();
  }
  return controllerState;
}

export async function stopAutomation({ closeBrowser = false, actor = "" } = {}) {
  if (actor) setCurrentActor(actor);
  stopRequested = true;
  activeRunId++;
  controllerState.status = "STOPPED";
  controllerState.currentStep = "Aborted by operator";
  controllerState.resultFiles = [];
  controllerState.currentAct = {
    index: 0,
    total: 4,
    tag: "ABORTED · STOPPED BY OPERATOR",
    title: "Run Aborted",
    subtitle: "Pipeline aborted immediately. Press Run / Play to start a fresh run.",
    state: "stopped",
    updatedAt: new Date().toISOString(),
  };
  const resolvers = pauseResolvers.splice(0, pauseResolvers.length);
  for (const r of resolvers) r();

  logEvent({
    level: "WARN",
    phase: "BROWSER_CONTROL",
    step: "STOP",
    actor: actor || currentActorEmail,
    message: `Automation aborted by ${actor || currentActorEmail}.`,
  });

  if (closeBrowser && activeBrowserSession?.context) {
    stopFrameStreaming();
    try {
      await activeBrowserSession.context.close();
    } catch {
      // ignore
    }
    activeBrowserSession = null;
  }
  broadcastStatus();
  return controllerState;
}

export async function switchBrowserTab(index, { actor = "" } = {}) {
  if (actor) setCurrentActor(actor);
  if (!activeBrowserSession?.context) return;
  const pages = activeBrowserSession.context.pages();
  if (pages[index]) {
    activeBrowserSession.activePage = pages[index];
    controllerState.activePageIndex = index;
    await pages[index].bringToFront().catch(() => {});
    await captureActivePageFrame();
  }
}

export async function interactWithBrowser({ action, x, y, text, key, url, actor = "" }) {
  if (actor) setCurrentActor(actor);
  if (!activeBrowserSession?.activePage) {
    try {
      const session = await getHealthyBrowserSession();
      startFrameStreaming();
      session.activePage = await session.getPage();
    } catch {
      return {
        ok: true,
        url: controllerState.currentUrl || `${FILES_COM_BASE}/files/CustomerData/SON/WorkRecords`,
        fallback: true,
      };
    }
  }
  const pg = activeBrowserSession.activePage;
  if (action === "click" && typeof x === "number" && typeof y === "number") {
    await pg.mouse.click(x, y);
    logEvent({
      level: "INFO",
      phase: "BROWSER_UI",
      step: "CLICK",
      actor: actor || currentActorEmail,
      message: `${actor || currentActorEmail} clicked live Chromium viewport at (${Math.round(x)}, ${Math.round(y)})`,
    });
  } else if (action === "type" && typeof text === "string") {
    await pg.keyboard.type(text);
  } else if (action === "press" && typeof key === "string") {
    await pg.keyboard.press(key);
  } else if (action === "goto" && typeof url === "string") {
    const targetUrl = url.startsWith("http") ? url : `https://${url}`;
    await safeGoto(pg, targetUrl);
    logEvent({
      level: "INFO",
      phase: "BROWSER_UI",
      step: "NAVIGATE",
      actor: actor || currentActorEmail,
      message: `${actor || currentActorEmail} navigated embedded Chromium to ${targetUrl}`,
    });
  } else if (action === "scroll") {
    await pg.mouse.wheel(x || 0, y || 300);
  }
  await captureActivePageFrame();
  return { ok: true, url: pg.url() };
}

function collectReadyFileEntries(laborRes, runId, fallbackStamp = "") {
  const stamp = laborRes?.compactStamp || fallbackStamp || defaultWindow.compactStamp;
  const instaworkPath =
    laborRes?.instaworkCsvPath || resolve(WORKRECORDS_OUT_DIR, `SON_Labor-Instawork-${stamp}.csv`);
  const workRecordsPath =
    laborRes?.workRecordsCsvPath || resolve(WORKRECORDS_OUT_DIR, `SON_Labor-WorkRecords-${stamp}.csv`);
  const workbookPath =
    laborRes?.workbookXlsxPath || resolve(WORKBOOKS_OUT_DIR, `SON_Labor-Workbook-${stamp}.xlsx`);
  const toBeCheckedPath =
    laborRes?.toBeCheckedXlsxPath || resolve(WORKBOOKS_OUT_DIR, `to_be_checked_sonesta_${stamp}.xlsx`);

  const entries = [];
  if (instaworkPath && existsSync(instaworkPath)) {
    entries.push({
      name: basename(instaworkPath),
      kind: "workrecords",
      runId,
    });
  }
  if (workRecordsPath && existsSync(workRecordsPath)) {
    entries.push({
      name: basename(workRecordsPath),
      kind: "workrecords",
      runId,
    });
  }
  if (workbookPath && existsSync(workbookPath)) {
    entries.push({
      name: basename(workbookPath),
      kind: "workbook",
      runId,
    });
  }
  if (toBeCheckedPath && existsSync(toBeCheckedPath)) {
    entries.push({
      name: basename(toBeCheckedPath),
      kind: "workrecords",
      runId,
    });
  }
  return entries;
}

async function persistArtifactsToDatabase(laborRes, { cycle = "", actor = "" } = {}) {
  if (!laborRes) return;
  const candidates = [
    { path: laborRes.instaworkCsvPath, kind: "workrecords" },
    { path: laborRes.workRecordsCsvPath, kind: "workrecords" },
    { path: laborRes.workbookXlsxPath, kind: "workbook" },
    { path: laborRes.toBeCheckedXlsxPath, kind: "workrecords" },
  ];
  for (const item of candidates) {
    if (!item.path || !existsSync(item.path)) continue;
    try {
      const name = basename(item.path);
      const mimeType = name.endsWith(".xlsx")
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "text/csv; charset=utf-8";
      const contentBuffer = readFileSync(item.path);
      await dbSaveArtifact({ kind: item.kind, name, cycle, mimeType, contentBuffer, actor });
    } catch {
      // ignore
    }
  }
}

export async function startPlayableAutomation({
  startDate = defaultWindow.startDate,
  endDate = defaultWindow.endDate,
  referenceDate = defaultWindow.anchorDate,
  refreshMode = false,
  runDataSync = true,
  launchBrowser = true,
  runScope = "all", // "all" | "consolidate_only" | "verify_ftp" | "include_supplementary"
  filesComUsername = CONFIG.filesComUsername,
  filesComPassword = CONFIG.filesComPassword,
  forceRestart = false,
  actor = "",
} = {}) {
  if (actor) setCurrentActor(actor);

  if (controllerState.status === "RUNNING") {
    if (!forceRestart) {
      return {
        ok: false,
        alreadyRunning: true,
        message: "A run is already in progress. Watch it in Session or press Stop first.",
        state: controllerState,
      };
    }
    stopRequested = true;
    for (const r of pauseResolvers.splice(0, pauseResolvers.length)) r();
    await Promise.race([currentRunPromise?.catch(() => {}), new Promise((r) => setTimeout(r, 1200))]);
  }
  if (controllerState.status === "PAUSED") {
    if (!forceRestart) {
      resumeAutomation({ actor: actor || currentActorEmail });
      return { ok: true, message: "Resumed paused automation.", state: controllerState };
    }
    stopRequested = true;
    for (const r of pauseResolvers.splice(0, pauseResolvers.length)) r();
    await Promise.race([currentRunPromise?.catch(() => {}), new Promise((r) => setTimeout(r, 1200))]);
  }

  const myRunId = ++activeRunId;
  const runActor = (actor || currentActorEmail || CONFIG.submittedBy || "lbhambhani@instawork.com").trim().toLowerCase();
  const pauseMS = (ms) => new Promise((r) => setTimeout(r, ms));
  const runLog = (opts) => logEvent({ actor: runActor, ...opts });
  const runCheckpoint = (stepLabel, progressPct = null, actMeta = null) =>
    checkpoint(stepLabel, progressPct, actMeta ? { actor: runActor, ...actMeta } : null);

  const windowSpec = resolveRolling14DayWindow(endDate || referenceDate);
  const effStart = startDate || windowSpec.startDate;
  const effEnd = endDate || windowSpec.endDate;
  const compactStamp = windowSpec.compactStamp;
  const cycleLabel = `${effStart}..${effEnd}`;
  const periodDays = Math.max(
    1,
    Math.round((Date.parse(`${effEnd}T00:00:00Z`) - Date.parse(`${effStart}T00:00:00Z`)) / 86400000) + 1
  );
  const periodDescriptor = periodDays === 14 ? "rolling 14-day window" : `${periodDays}-day custom window`;

  const includeSupplementary = runScope === "include_supplementary";
  const shouldLaunchBrowser = launchBrowser && runScope !== "consolidate_only";

  const scopeLabels = {
    all: "Full Pipeline (14-Day Consolidation + Ready CSVs + ciasoft.files.com Basic Login)",
    consolidate_only: "CSV & Sheets Consolidation Only (Ready Files)",
    verify_ftp: "ciasoft.files.com Basic Login Only (Username & Password Entry — No Folder Upload)",
    include_supplementary: "Full Pipeline + Supplementary WorkRecords Positions",
  };
  const scopeLabel = scopeLabels[runScope] || scopeLabels.all;

  stopRequested = false;
  pauseResolvers = [];
  clearAutoResetTimer();
  clearModeCaches();
  clearFilesComCaches();
  clearSheetsCaches();

  const hasWarmBrowser = isSessionHealthy(activeBrowserSession);
  if (!hasWarmBrowser) {
    latestScreenshotBuf = null;
    controllerState.currentUrl = "";
    controllerState.currentTitle = "";
    controllerState.lastFrameAt = null;
    controllerState.pages = [];
  }

  controllerState.status = "RUNNING";
  controllerState.completedAt = null;
  controllerState.autoResetAt = null;
  controllerState.runScope = runScope;
  controllerState.progress = 8;
  controllerState.selectedWindow = {
    startDate: effStart,
    endDate: effEnd,
    referenceDate: effEnd,
    compactStamp,
  };
  controllerState.currentStep = `Starting ${scopeLabel} (${effStart} → ${effEnd})...`;
  controllerState.currentAct = {
    index: 1,
    total: 4,
    tag: `ACT I · LIVE REDSHIFT ${periodDays}D WINDOW`,
    title: `Querying ${periodDays === 14 ? "Rolling 14-Day" : `${periodDays}-Day Custom`} Sonesta VMS Shifts`,
    subtitle: `Window ${effStart} → ${effEnd} (${periodDays}d) · Finch Redshift SQL Tool (enterprise_vmssonesta)`,
    actor: runActor,
    state: "running",
    updatedAt: new Date().toISOString(),
  };
  controllerState.resultFiles = [];
  controllerState.browserError = "";
  broadcastStatus();

  runLog({
    level: "INFO",
    phase: "PIPELINE",
    step: "START",
    cycle: cycleLabel,
    message: `Starting Sonesta Daily Labor pipeline [${scopeLabel}] for ${periodDescriptor} ${effStart} → ${effEnd} (Target CSV: SON_Labor-Instawork-${compactStamp}.csv & SON_Labor-WorkRecords-${compactStamp}.csv — Ready-File Stage, No Upload).`,
  });

  const runPromise = (async () => {
    let warmupBrowserPromise = null;
    if (shouldLaunchBrowser) {
      startFrameStreaming();
      if (hasWarmBrowser) {
        captureActivePageFrame().catch(() => {});
      }
      warmupBrowserPromise = (async () => {
        try {
          const session = await getHealthyBrowserSession();
          if (myRunId !== activeRunId) return session;
          startFrameStreaming();
          try {
            await session.context.clearCookies();
          } catch {
            // ignore
          }
          const pg = await session.getPage();
          await safeGoto(pg, `${FILES_COM_BASE}/newSession`);
          await captureActivePageFrame().catch(() => {});
          return session;
        } catch (err) {
          controllerState.browserError = String(err?.message || err);
          broadcastStatus();
          return null;
        }
      })();
    }

    try {
      let laborRes = controllerState.lastLaborResult;

      if (runDataSync) {
        await runCheckpoint(
          `Act I · Extracting Sonesta VMS shifts (${effStart} → ${effEnd})...`,
          22,
          {
            index: 1,
            total: 4,
            tag: "ACT I · MODE & REDSHIFT 14-DAY WINDOW",
            title: "Extracting Real VMS Billing Shifts",
            subtitle: `Filtering completed Sonesta shifts between ${effStart} and ${effEnd}`,
            state: "running",
          }
        );

        await runCheckpoint(
          `Act II · Consolidating by HotelCode, PositionCode & WorkDate...`,
          48,
          {
            index: 2,
            total: 4,
            tag: "ACT II · HOTEL & IW_BL_WR CONSOLIDATION",
            title: "Building Consolidated WorkRecords CSV & Workbook",
            subtitle: `Mapping Active Properties + IW_BL_WR codes and computing per-shift regular & 1.5× OT billing`,
            state: "running",
          }
        );

        laborRes = await runSonestaLaborWorkflow({
          startDate: effStart,
          endDate: effEnd,
          referenceDate: effEnd,
          includeSupplementaryPositions: includeSupplementary,
          refreshMode,
          writeToSheet: false,
        });

        if (myRunId !== activeRunId) return;
        await runCheckpoint();
        controllerState.lastLaborResult = laborRes;
        dbSetKv("last_labor_result", {
          startDate: laborRes.startDate,
          endDate: laborRes.endDate,
          compactStamp: laborRes.compactStamp,
          summaryCounts: laborRes.summaryCounts,
          consolidatedList: laborRes.consolidatedList,
          exceptions: laborRes.exceptions,
          updatedAt: new Date().toISOString(),
        }).catch(() => {});
        await persistArtifactsToDatabase(laborRes, { cycle: cycleLabel, actor: runActor });

        const sc = laborRes.summaryCounts;
        runLog({
          level: "SUCCESS",
          phase: "CONSOLIDATION",
          step: "CSV_GENERATED",
          cycle: cycleLabel,
          message: `Consolidated ${sc.mappedShiftCount} mapped Sonesta shifts (${sc.rawShiftCount} total in 14d window) across ${sc.distinctHotels} hotels & ${sc.distinctPositions} WorkRecords job codes into ${sc.consolidatedRowCount} CSV rows (${sc.totalRegHours} reg hrs, ${sc.totalOtHours} OT hrs, $${sc.totalBill.toFixed(2)} total bill). Ready files written: ${laborRes.instaworkFileName} & ${laborRes.workRecordsFileName}.`,
          details: sc,
          sheetUrl: `https://docs.google.com/spreadsheets/d/${CONFIG.laborSheetId}/edit`,
        });

        if (sc.exceptionCount > 0) {
          runLog({
            level: "WARN",
            phase: "CONSOLIDATION",
            step: "EXCEPTIONS_FLAGGED",
            cycle: cycleLabel,
            message: `${sc.exceptionCount} shift(s) had a position not in the 13-row IW_BL_WR table and were isolated into To_Be_Checked (${laborRes.toBeCheckedFileName}) so the upload CSV remains 100% compliant.`,
            details: laborRes.exceptions,
          });
        }
        await pauseMS(600);
      }

      // Act III: Always sync Google Sheets & Google Drive immediately after consolidation
      // (before Chromium/sFTP login so Drive & Sheets are guaranteed to run even if browser fails or is stopped)
      let lastSheetSyncRes = null;
      let lastDriveRes = null;
      if (runDataSync && laborRes) {
        await runCheckpoint(
          "Act III · Syncing Google Sheets & Shared Drive artifacts...",
          68,
          {
            index: 3,
            total: 4,
            tag: "ACT III · GOOGLE SHEETS & DRIVE SYNC",
            title: "Syncing SON_Labor-Instawork, Breakdown & Google Drive",
            subtitle: `Writing tab "${compactStamp}", Active Properties, IW_BL_WR & upserting CSV/XLSX to Drive`,
            state: "running",
          }
        );

        const [sheetSyncRes, driveRes] = await Promise.all([
          laborRes.syncToSheet().catch((e) => ({ error: e.message })),
          uploadSonestaOutputsToDrive({ laborRes }).catch((e) => ({
            uploaded: [],
            failed: [{ name: laborRes.workbookFileName || "drive", error: e.message }],
            permissionDenied: /(403|insufficientParentPermissions|denied)/i.test(String(e?.message || "")),
          })),
        ]);
        lastSheetSyncRes = sheetSyncRes;
        lastDriveRes = driveRes;
        controllerState.lastDriveUpload = driveRes;

        if (sheetSyncRes?.laborSynced) {
          runLog({
            level: "SUCCESS",
            phase: "GOOGLE_SHEETS",
            step: "SHEETS_SYNCED",
            cycle: cycleLabel,
            message: `Synced Google Sheets workbooks "SON_Labor-Instawork" (tab ${compactStamp}, Active Properties, IW_BL_WR, Audit_Consolidated, Raw_Mode_Shifts, To_Be_Checked) & "Sonesta Breakdown".`,
            sheetUrl: `https://docs.google.com/spreadsheets/d/${CONFIG.laborSheetId}/edit`,
          });
        } else if (sheetSyncRes?.laborError || sheetSyncRes?.error) {
          runLog({
            level: "ERROR",
            phase: "GOOGLE_SHEETS",
            step: "SHEETS_SYNC_FAILED",
            cycle: cycleLabel,
            message: `Google Sheets sync failed (grant Editor access to ${CONFIG.serviceAccountEmail}): ${sheetSyncRes.laborError || sheetSyncRes.error}`,
            sheetUrl: `https://docs.google.com/spreadsheets/d/${CONFIG.laborSheetId}/edit`,
          });
        }

        if (driveRes?.uploaded?.length) {
          runLog({
            level: "SUCCESS",
            phase: "GOOGLE_DRIVE",
            step: "DRIVE_ARTIFACTS_SAVED",
            cycle: cycleLabel,
            message: `Upserted ${driveRes.uploaded.length} ready artifact(s) in Google Shared Drive "Sonesta_Daily_Labor": ${driveRes.uploaded.map((u) => u.name).join(", ")}.`,
            sheetUrl: driveRes.folderUrl,
          });
        }
        if (driveRes?.failed?.length) {
          runLog({
            level: "ERROR",
            phase: "GOOGLE_DRIVE",
            step: "DRIVE_UPLOAD_FAILED",
            cycle: cycleLabel,
            message: `Google Drive upload failed for ${driveRes.failed.length} file(s) (grant Editor/Content Manager access to ${CONFIG.serviceAccountEmail}): ${driveRes.failed.map((f) => `${f.name}: ${f.error}`).join(" | ").slice(0, 400)}`,
            sheetUrl: driveRes.folderUrl,
          });
        }
      }

      if (shouldLaunchBrowser) {
        const effUsername = String(filesComUsername || CONFIG.filesComUsername).trim();
        const effPassword = String(filesComPassword || CONFIG.filesComPassword);

        await runCheckpoint(
          `Act IV · Auto-Login on ciasoft.files.com (${effUsername})...`,
          82,
          {
            index: 4,
            total: 4,
            tag: "ACT IV · CIASOFT.FILES.COM AUTO-LOGIN",
            title: `Signing into ciasoft.files.com (${effUsername})`,
            subtitle: "Entering Username & Password on ciasoft.files.com/newSession · No File Upload Into Folder",
            state: "running",
          }
        );

        let session = warmupBrowserPromise ? await warmupBrowserPromise : null;
        if (!session || !isSessionHealthy(session)) {
          session = await getHealthyBrowserSession({ forceRestart: true }).catch(() => null);
        }

        let loggedIn = false;
        let folderListing = null;
        if (session && activeBrowserSession?.activePage) {
          const pg = activeBrowserSession.activePage;
          startFrameStreaming();
          loggedIn = await session.ensureAuthenticated("/files/CustomerData/SON/WorkRecords", {
            username: effUsername,
            password: effPassword,
            forceFreshLogin: true,
            openFolderAfterLogin: true,
            onFrame: captureActivePageFrame,
            onStep: async (stepMsg) => {
              controllerState.currentStep = `Act IV · ${stepMsg}`;
              broadcastStatus();
            },
          });
          await captureActivePageFrame();

          folderListing = await fetchWorkRecordsFolderListing({
            username: effUsername,
            password: effPassword,
          }).catch(() => null);

          const wrCount = folderListing?.workRecordsItems?.length ?? 0;
          const holdCount = folderListing?.holdItems?.length ?? 0;

          await runCheckpoint(
            `Act IV · Authenticated & verified /CustomerData/SON/WorkRecords (${wrCount} item(s), ${holdCount} in HOLD · Zero Upload)...`,
            94,
            {
              index: 4,
              total: 4,
              tag: "ACT IV · CIASOFT.FILES.COM READY (NO UPLOAD)",
              title: `Logged into ciasoft.files.com as ${effUsername} · WorkRecords Open`,
              subtitle: `Opened /CustomerData/SON/WorkRecords (${wrCount} item(s), ${holdCount} in HOLD) · Stopped before upload`,
              state: "running",
            }
          );
          await pg.waitForTimeout(1200);
          await captureActivePageFrame();
        }

        runLog({
          level: loggedIn ? "SUCCESS" : "WARN",
          phase: "CHROMIUM",
          step: loggedIn ? "FILES_COM_READY_NO_UPLOAD" : "FILES_COM_LOGIN_NOTICE",
          cycle: cycleLabel,
          details: folderListing
            ? {
                targetFolder: folderListing.targetFolder,
                workRecordsItemCount: folderListing.workRecordsItems?.length ?? 0,
                holdItemCount: folderListing.holdItems?.length ?? 0,
                workRecordsItems: (folderListing.workRecordsItems || []).map((i) => i.name),
              }
            : null,
          message: loggedIn
            ? `Auto-logged into ${FILES_COM_BASE} as "${effUsername}", opened /CustomerData/SON/WorkRecords (${folderListing?.workRecordsItems?.length ?? 0} item(s), ${folderListing?.holdItems?.length ?? 0} in HOLD), and stopped strictly before uploading any file.`
            : `Attempted auto-login to ${FILES_COM_BASE} as "${effUsername}" (${controllerState.browserError || "check live frame"}). No file was uploaded.`,
        });
      }

      const readyFiles = collectReadyFileEntries(laborRes, myRunId);
      schedulePostCompletionReset();
      controllerState.resultFiles = readyFiles;
      controllerState.progress = 100;
      const sc = laborRes?.summaryCounts;
      const driveWarning = lastDriveRes?.permissionDenied
        ? ` ⚠️ Drive/Sheets 403: grant Editor to ${CONFIG.serviceAccountEmail}`
        : lastDriveRes?.failed?.length
          ? ` ⚠️ Drive upload failed (${lastDriveRes.failed.length} file(s))`
          : lastSheetSyncRes && !lastSheetSyncRes.laborSynced && lastSheetSyncRes.laborError
            ? ` ⚠️ Sheets sync failed`
            : "";
      const summarySubtitle = sc
        ? `${sc.consolidatedRowCount} consolidated rows · ${sc.totalHours}h ($${sc.totalBill.toFixed(2)}) · ${laborRes.instaworkFileName} ready (not uploaded to sFTP)${driveWarning}`
        : `Ready files staged locally · nothing uploaded to sFTP${driveWarning}`;

      controllerState.currentStep = `Ready File Stage Complete · ${readyFiles.length} file(s) staged (Nothing uploaded to sFTP)${driveWarning}`;
      controllerState.currentAct = {
        index: 4,
        total: 4,
        tag: "FINALE · READY FILE STAGE COMPLETE (NO UPLOAD)",
        title: `Ready Files Generated (${compactStamp}) · Zero sFTP Uploads`,
        subtitle: summarySubtitle,
        actor: runActor,
        state: "complete",
        completedAt: controllerState.completedAt,
        autoResetAt: controllerState.autoResetAt,
        updatedAt: controllerState.completedAt,
      };
      controllerState.status = "COMPLETED";
      broadcastStatus();
    } catch (err) {
      if (myRunId !== activeRunId) return;
      if (err.message === "AUTOMATION_STOPPED_BY_USER") {
        controllerState.status = "STOPPED";
        controllerState.currentStep = "Stopped by operator";
      } else {
        controllerState.status = "ERROR";
        controllerState.currentStep = `Error: ${err.message}`;
        controllerState.currentAct = {
          index: 0,
          total: 4,
          tag: "ERROR",
          title: "Run Encountered an Issue",
          subtitle: err.message,
          actor: runActor,
          state: "error",
          updatedAt: new Date().toISOString(),
        };
        runLog({
          level: "ERROR",
          phase: "PIPELINE",
          step: "ERROR",
          cycle: cycleLabel,
          message: `Pipeline error: ${err.message}`,
        });
      }
      broadcastStatus();
    }
  })();

  currentRunPromise = runPromise;
  return { ok: true, state: controllerState };
}

export async function buildConsequentLogSheet({
  targetWorkbook = "both",
  customTabName = "",
  actor = "",
} = {}) {
  if (actor) setCurrentActor(actor);
  const nowDate = new Date().toISOString().slice(0, 10);
  const tabTitle = (customTabName || `Automation_Logs_${nowDate}`).slice(0, 90);

  const header = [
    "Event_ID",
    "Timestamp_UTC",
    "Level",
    "Phase",
    "Step",
    "Window_14D",
    "Actor_Email",
    "Message",
    "Details_JSON",
    "Linked_Sheet_URL",
  ];

  const rows = [
    header,
    ...events.slice().reverse().map((e) => [
      e.id,
      e.timestamp,
      e.level,
      e.phase,
      e.step,
      e.cycle || `${controllerState.selectedWindow.startDate}..${controllerState.selectedWindow.endDate}`,
      e.actor || actor || currentActorEmail,
      e.message,
      e.details || "",
      e.sheetUrl || "",
    ]),
  ];

  const targets = [];
  if (targetWorkbook === "labor" || targetWorkbook === "both") {
    targets.push({ label: "SON_Labor-Instawork", sheetId: CONFIG.laborSheetId });
  }
  if (targetWorkbook === "breakdown" || targetWorkbook === "both") {
    targets.push({ label: "Sonesta Breakdown", sheetId: CONFIG.breakdownSheetId });
  }

  const writtenLinks = [];
  for (const t of targets) {
    const sheetMap = await writeTabsBatch(
      t.sheetId,
      [{ title: tabTitle, values: rows }],
      { pruneUnexpectedTabs: false, removeDefaultSheet1: false }
    );
    const props = sheetMap.get(tabTitle);
    const gid = props ? props.sheetId : 0;
    const url = `https://docs.google.com/spreadsheets/d/${t.sheetId}/edit?gid=${gid}#gid=${gid}`;
    writtenLinks.push({ workbook: t.label, sheetId: t.sheetId, tabTitle, gid, url, rowCount: rows.length - 1 });
  }

  logEvent({
    level: "SUCCESS",
    phase: "LOG_SHEET_BUILDER",
    step: "BUILT_LOG_TAB",
    actor: actor || currentActorEmail,
    message: `Built consequent Google Sheet tab "${tabTitle}" (${rows.length - 1} events) in ${writtenLinks.map((w) => w.workbook).join(" & ")}.`,
    details: writtenLinks,
    sheetUrl: writtenLinks[0]?.url || "",
  });

  return { ok: true, tabTitle, writtenLinks };
}

/**
 * Sheet Viewer Helper: supports both live Google Sheets and instant local cache fallback
 */
export async function fetchSheetViewerData({ workbook = "labor", tab = "" } = {}) {
  const localCache = loadLocalSheetsCache();
  const isBreakdown = workbook === "breakdown" || workbook === "confluence_breakdown";
  const isConfluenceExternal = workbook === "confluence_labor" || workbook === "confluence_breakdown";

  const sheetId =
    workbook === "breakdown"
      ? CONFIG.breakdownSheetId
      : workbook === "confluence_labor"
        ? CONFIG.confluenceLaborSheetId
        : workbook === "confluence_breakdown"
          ? CONFIG.confluenceBreakdownSheetId
          : CONFIG.laborSheetId;

  try {
    const meta = await getSpreadsheetMeta(sheetId);
    const tabs = (meta.sheets || []).map((s) => ({
      title: s.properties.title,
      gid: s.properties.sheetId,
      rowCount: s.properties.gridProperties?.rowCount || 0,
      colCount: s.properties.gridProperties?.columnCount || 0,
      url: `https://docs.google.com/spreadsheets/d/${sheetId}/edit?gid=${s.properties.sheetId}#gid=${s.properties.sheetId}`,
    }));

    const selectedTab = tab && tabs.some((t) => t.title === tab) ? tab : tabs[0]?.title || "";
    let rows = [];
    if (selectedTab) {
      rows = await readSheetRange(sheetId, `'${selectedTab.replace(/'/g, "''")}'!A1:AZ500`, "FORMATTED_VALUE");
    }
    const activeTabMeta = tabs.find((t) => t.title === selectedTab) || tabs[0];

    return {
      workbook,
      sheetId,
      source: "google_sheets_live",
      spreadsheetTitle: meta.properties?.title || workbook,
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${sheetId}/edit`,
      tabs,
      selectedTab,
      selectedTabUrl: activeTabMeta?.url || `https://docs.google.com/spreadsheets/d/${sheetId}/edit`,
      totalRowsLoaded: Math.max(0, rows.length - 1),
      headers: rows[0] || [],
      rows: rows.slice(1, 301),
    };
  } catch (err) {
    // Fallback to local workbook cache if external Confluence sheet hasn't been shared with service account yet
    const localWb = isBreakdown ? localCache?.workbooks?.breakdown : localCache?.workbooks?.labor;
    if (localWb && Array.isArray(localWb.tabs) && localWb.tabs.length > 0) {
      const fallbackId = isBreakdown ? CONFIG.breakdownSheetId : CONFIG.laborSheetId;
      const tabs = localWb.tabs.map((t, idx) => ({
        title: t.title,
        gid: idx,
        rowCount: t.rows?.length || 0,
        colCount: t.rows?.[0]?.length || 0,
        url: `https://docs.google.com/spreadsheets/d/${fallbackId}/edit`,
      }));
      const selectedObj = (tab && localWb.tabs.find((t) => t.title === tab)) || localWb.tabs[0];
      const allRows = selectedObj?.rows || [];
      return {
        workbook,
        sheetId,
        source: isConfluenceExternal ? "local_mirror_pending_share" : "local_cache",
        notice: isConfluenceExternal
          ? `Confluence sheet (${sheetId}) has not been shared with ${CONFIG.serviceAccountEmail} yet — displaying live synced mirror from ${fallbackId}.`
          : "",
        spreadsheetTitle: localWb.title,
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${fallbackId}/edit`,
        tabs,
        selectedTab: selectedObj?.title || "",
        selectedTabUrl: `https://docs.google.com/spreadsheets/d/${fallbackId}/edit`,
        totalRowsLoaded: Math.max(0, allRows.length - 1),
        headers: allRows[0] || [],
        rows: allRows.slice(1, 301),
      };
    }
    return {
      workbook,
      sheetId,
      error: err?.message || String(err),
      tabs: [],
      headers: [],
      rows: [],
    };
  }
}

export async function hydrateStateFromDatabase() {
  try {
    await initDatabase();
    const [dbEvents, lastLabor] = await Promise.all([
      dbLoadRecentEvents(500),
      dbGetKv("last_labor_result"),
    ]);
    if (Array.isArray(dbEvents) && dbEvents.length > 0) {
      events = dbEvents;
      eventCounter = events.length + 1;
    }
    if (lastLabor && !controllerState.lastLaborResult) {
      controllerState.lastLaborResult = lastLabor;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

let dailySchedulerTimer = null;
let lastDailyRunDateIst = "";

/**
 * Daily 8:00 AM IST (Asia/Kolkata) Force-Fresh 14-Day Rolling Scheduler:
 * Automatically triggers a force-fresh Mode run for the inclusive rolling 14-day period,
 * consolidates by (HotelCode, PositionCode, WorkDate), stages ready CSVs & XLSX workbooks,
 * syncs Google Sheets & Shared Drive, and verifies basic ciasoft.files.com login (no sFTP upload).
 */
export function startDaily800IstScheduler() {
  if (dailySchedulerTimer) return;
  dailySchedulerTimer = setInterval(async () => {
    try {
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
          .formatToParts(new Date())
          .map((p) => [p.type, p.value])
      );
      const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
      const hour = Number(parts.hour === "24" ? "00" : parts.hour);
      const minute = Number(parts.minute);
      if (hour === 8 && minute >= 0 && minute < 15 && lastDailyRunDateIst !== dateKey) {
        if (controllerState.status === "RUNNING") return;
        const persistedLast = await dbGetKv("last_daily_8am_ist_run_date").catch(() => null);
        if (persistedLast === dateKey) {
          lastDailyRunDateIst = dateKey;
          return;
        }
        lastDailyRunDateIst = dateKey;
        await dbSetKv("last_daily_8am_ist_run_date", dateKey).catch(() => {});
        const win = resolveRolling14DayWindow(dateKey);
        logEvent({
          level: "INFO",
          phase: "SCHEDULER",
          step: "DAILY_8AM_IST_FORCE_FRESH",
          cycle: `${win.startDate}..${win.endDate}`,
          actor: "scheduler-8am-ist@instawork.com",
          message: `Triggered scheduled 8:00 AM IST force-fresh 14-day Sonesta WorkRecords pipeline (${win.startDate} → ${win.endDate}) — ready-file stage only, zero sFTP upload.`,
        });
        await startPlayableAutomation({
          startDate: win.startDate,
          endDate: win.endDate,
          referenceDate: win.anchorDate,
          refreshMode: true,
          runDataSync: true,
          launchBrowser: true,
          runScope: "all",
          forceRestart: false,
          actor: "scheduler-8am-ist@instawork.com",
        });
      }
    } catch {
      // ignore scheduler error
    }
  }, 30 * 1000);
  if (typeof dailySchedulerTimer.unref === "function") {
    dailySchedulerTimer.unref();
  }
}

export const startDaily730EstScheduler = startDaily800IstScheduler;
