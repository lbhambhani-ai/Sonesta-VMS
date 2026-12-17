import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG,
  PROJECT_ROOT,
  WORKBOOKS_OUT_DIR,
  WORKRECORDS_OUT_DIR,
  getRealTimeTodayKey,
  resolveRolling14DayWindow,
} from "./config.mjs";
import {
  buildGoogleAuthUrl,
  clearOauthCookieHeader,
  clearSessionCookieHeader,
  exchangeGoogleCode,
  getSessionUser,
  isAdminEmail,
  isAuthEnforced,
  isHttpsRequest,
  makeSessionCookieHeader,
  renderLoginHtml,
  revokeSession,
  sanitizeNextPath,
} from "./auth.mjs";
import {
  buildConsequentLogSheet,
  clearEvents,
  controllerState,
  fetchSheetViewerData,
  getEvents,
  getLatestScreenshot,
  hydrateStateFromDatabase,
  interactWithBrowser,
  logEvent,
  pauseAutomation,
  registerSseClient,
  resetToInitialState,
  setCurrentActor,
  startDaily730EstScheduler,
  startPlayableAutomation,
  stopAutomation,
  switchBrowserTab,
} from "./automation-controller.mjs";
import { dbGetArtifact, getDatabaseStatus } from "./clients/db.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = resolve(__dirname, "ui.html");
const GUIDE_HTML_PATH = resolve(PROJECT_ROOT, "Sonesta_Daily_Labor_Process_Guide.html");
const STUDIO_DIR = resolve(PROJECT_ROOT, "dist/studio");
const STUDIO_TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const PUBLIC_DIR = resolve(PROJECT_ROOT, "public");
const FAVICON_FALLBACK_SVG = existsSync(resolve(PUBLIC_DIR, "favicon.svg"))
  ? readFileSync(resolve(PUBLIC_DIR, "favicon.svg"), "utf8")
  : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><rect width="64" height="64" rx="16" fill="#171411"/></svg>`;

const FAVICON_ROUTES = {
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml; charset=utf-8" },
  "/favicon.ico": { file: "favicon.ico", type: "image/x-icon" },
  "/favicon-16x16.png": { file: "favicon-16x16.png", type: "image/png" },
  "/favicon-32x32.png": { file: "favicon-32x32.png", type: "image/png" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/icon-512.png": { file: "icon-512.png", type: "image/png" },
};

const WEB_MANIFEST = JSON.stringify({
  name: "Sonesta · WorkRecords Labor Studio",
  short_name: "Sonesta Studio",
  description: "Operator control plane for Sonesta Daily Labor 14-day rolling CSV consolidation & ciasoft.files.com sFTP verification.",
  start_url: "/cycle",
  display: "standalone",
  background_color: "#f4f1ea",
  theme_color: "#171411",
  icons: [
    { src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" },
    { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
});

export const STUDIO_PAGE_ROUTES = {
  "/": { view: "cycle", path: "/cycle", name: "01 Window · Pick 14-Day Window" },
  "/cycle": { view: "cycle", path: "/cycle", name: "01 Window · Pick 14-Day Window" },
  "/session": { view: "session", path: "/session", name: "02 Session · Watch the Run" },
  "/ledger": { view: "metrics", path: "/ledger", name: "03 Ledger · Read the Ledger" },
  "/metrics": { view: "metrics", path: "/ledger", name: "03 Ledger · Read the Ledger" },
  "/sheets": { view: "sheets", path: "/sheets", name: "04 Sheets · Inspect the Sheets" },
  "/activity": { view: "activity", path: "/logs", name: "05 Logs · Admin Action Log", adminOnly: true },
  "/logs": { view: "activity", path: "/logs", name: "05 Logs · Admin Action Log", adminOnly: true },
};

async function readJsonBody(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  try {
    return JSON.parse(raw);
  } catch {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function redirect(res, location, cookies = []) {
  const headers = { Location: location, "Cache-Control": "no-store" };
  if (cookies.length > 0) {
    headers["Set-Cookie"] = cookies;
  }
  res.writeHead(302, headers);
  res.end();
}

function htmlHeaders() {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  };
}

function applySecurityHeaders(req, res) {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase();
  const isReplitPreview =
    !process.env.REPLIT_DEPLOYMENT ||
    host.includes(".replit.dev") ||
    host.includes(".repl.co") ||
    host.startsWith("localhost") ||
    host.startsWith("127.0.0.1");

  if (isReplitPreview) {
    // Allow Replit's embedded Webview iframe to render the studio instead of showing a blank screen
    res.setHeader(
      "Content-Security-Policy",
      "frame-ancestors 'self' https://replit.com https://*.replit.com https://*.replit.dev https://*.repl.co http://localhost:* http://127.0.0.1:*"
    );
  } else {
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self' https://replit.com https://*.replit.com");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  if (isHttpsRequest(req)) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
}

let backgroundServicesStarted = false;

function parseRequestUrl(req) {
  const rawUrl = String(req.url || "/");
  const rawHost = String(req.headers.host || "localhost").split(",")[0].trim() || "localhost";
  try {
    return new URL(rawUrl, `http://${rawHost}`);
  } catch {
    return new URL(rawUrl.startsWith("/") ? rawUrl : "/", "http://localhost");
  }
}

export function startDashboardServer(port = Number(process.env.PORT || 5080)) {
  if (!backgroundServicesStarted) {
    backgroundServicesStarted = true;
    hydrateStateFromDatabase().catch((err) => {
      console.error("[server] DB hydration failed (continuing with local state):", err?.message || err);
    });
    startDaily730EstScheduler();

    if (getEvents().length === 0) {
      const win = resolveRolling14DayWindow(getRealTimeTodayKey());
      logEvent({
        level: "INFO",
        phase: "SYSTEM",
        step: "BOOT",
        cycle: `${win.startDate}..${win.endDate}`,
        message: `Sonesta WorkRecords Labor Studio initialized. Rolling 14-day window set to ${win.startDate} -> ${win.endDate} (${win.instaworkFileName} & ${win.workRecordsFileName}).`,
      });
    }
  }

  const server = createServer(async (req, res) => {
    try {
      applySecurityHeaders(req, res);
      const urlObj = parseRequestUrl(req);
      const pathname = urlObj.pathname;

      if (pathname === "/health" || pathname === "/healthz") {
        sendJson(res, 200, { ok: true, status: controllerState.status, service: "sonesta-labor-studio" });
        return;
      }

      if (pathname === "/" && req.method === "HEAD") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end();
        return;
      }

      if (req.method === "GET" && pathname === "/" && !req.headers.cookie) {
        const ua = String(req.headers["user-agent"] || "");
        const accept = String(req.headers.accept || "");
        const isProbe =
          /GoogleHC|kube-probe|Replit|HealthCheck|Go-http-client|UptimeRobot/i.test(ua) ||
          (!accept.includes("text/html") && !/Mozilla|Chrome|Safari|Firefox/i.test(ua));
        if (isProbe) {
          sendJson(res, 200, { ok: true, service: "sonesta-labor-studio" });
          return;
        }
      }

      if (req.method === "GET" && FAVICON_ROUTES[pathname]) {
        const asset = FAVICON_ROUTES[pathname];
        const filePath = resolve(PUBLIC_DIR, asset.file);
        if (existsSync(filePath)) {
          res.writeHead(200, {
            "Content-Type": asset.type,
            "Cache-Control": "public, max-age=86400",
          });
          res.end(readFileSync(filePath));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(FAVICON_FALLBACK_SVG);
        return;
      }

      if (req.method === "GET" && pathname === "/site.webmanifest") {
        res.writeHead(200, {
          "Content-Type": "application/manifest+json; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(WEB_MANIFEST);
        return;
      }

      if (req.method === "GET" && pathname === "/login") {
        const user = getSessionUser(req);
        const forceSwitch = urlObj.searchParams.get("switch") === "1";
        if (user && !forceSwitch) {
          redirect(res, "/cycle");
          return;
        }
        const err = urlObj.searchParams.get("error") || "";
        const loggedOut = urlObj.searchParams.get("logged_out") === "1";
        const nextPath = sanitizeNextPath(urlObj.searchParams.get("next"));
        const html = renderLoginHtml({ req, error: err, loggedOut, nextPath });
        res.writeHead(200, htmlHeaders());
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/auth/google") {
        const nextPath = sanitizeNextPath(urlObj.searchParams.get("next"));
        const { url, cookieHeader } = buildGoogleAuthUrl(req, nextPath);
        redirect(res, url, [cookieHeader]);
        return;
      }

      if (req.method === "GET" && pathname === "/auth/callback") {
        const oauthError = urlObj.searchParams.get("error");
        const code = urlObj.searchParams.get("code");
        const state = urlObj.searchParams.get("state") || "";
        const clearOauth = clearOauthCookieHeader(req);
        if (oauthError || !code) {
          redirect(res, `/login?error=${encodeURIComponent("Google sign-in was cancelled")}`, [clearOauth]);
          return;
        }
        const result = await exchangeGoogleCode(req, code, state);
        if (!result.ok) {
          redirect(res, `/login?error=${encodeURIComponent(result.error)}`, [clearOauth]);
          return;
        }
        const actorEmail = String(result.user.email || "").toLowerCase();
        setCurrentActor(actorEmail);
        logEvent({
          level: "SUCCESS",
          phase: "AUTH",
          step: "GOOGLE_LOGIN",
          actor: actorEmail,
          message: `Operator signed in via Google OAuth: ${actorEmail}${isAdminEmail(actorEmail) ? " (Admin)" : ""}`,
        });
        const sessionCookie = makeSessionCookieHeader(req, { ...result.user, email: actorEmail });
        redirect(res, result.nextPath || "/cycle", [sessionCookie, clearOauth]);
        return;
      }

      if ((req.method === "GET" && pathname === "/logout") || (req.method === "POST" && pathname === "/api/auth/logout")) {
        revokeSession(req);
        if (req.method === "GET") {
          redirect(res, "/login?logged_out=1", [clearSessionCookieHeader(req)]);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": [clearSessionCookieHeader(req)],
        });
        res.end(JSON.stringify({ ok: true, redirectUrl: "/login?logged_out=1" }));
        return;
      }

      const sessionUser = getSessionUser(req);
      let currentUser = sessionUser;
      if (!currentUser && !isAuthEnforced()) {
        currentUser = {
          email: "lbhambhani@instawork.com",
          name: "Lakshya Bhambhani",
          picture: "",
          hd: CONFIG.allowedEmailDomain,
          auth_method: "local_dev",
          isAdmin: true,
        };
      }
      const actorEmail = currentUser?.email || "lbhambhani@instawork.com";
      const isCurrentUserAdmin = Boolean(currentUser?.isAdmin);
      if (currentUser?.email && req.method === "POST") {
        setCurrentActor(currentUser.email);
      }

      if (isAuthEnforced() && !currentUser) {
        if (pathname.startsWith("/api/")) {
          sendJson(res, 401, { error: "Authentication required", loginUrl: "/login" });
          return;
        }
        redirect(res, `/login?next=${encodeURIComponent(pathname)}`);
        return;
      }

      if (req.method === "GET" && pathname === "/api/auth/me") {
        sendJson(res, 200, {
          authenticated: Boolean(currentUser),
          hasSessionCookie: Boolean(sessionUser),
          authEnforced: isAuthEnforced(),
          isAdmin: isCurrentUserAdmin,
          adminEmails: isCurrentUserAdmin ? CONFIG.adminEmails : [],
          user: currentUser || null,
          allowedDomain: CONFIG.allowedEmailDomain,
          allowedDomains: CONFIG.allowedEmailDomains,
          pages: Object.values(STUDIO_PAGE_ROUTES)
            .filter((v) => !v.adminOnly || isCurrentUserAdmin)
            .filter((v, idx, arr) => arr.findIndex((x) => x.path === v.path) === idx),
        });
        return;
      }

      if (req.method === "GET" && STUDIO_PAGE_ROUTES[pathname]) {
        const routeSpec = STUDIO_PAGE_ROUTES[pathname];
        if (routeSpec.adminOnly && !isCurrentUserAdmin) {
          redirect(res, "/cycle");
          return;
        }
        const html = readFileSync(UI_HTML_PATH, "utf8");
        res.writeHead(200, htmlHeaders());
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/studio/")) {
        const relative = pathname.slice("/studio/".length);
        const file = resolve(STUDIO_DIR, relative);
        if (!file.startsWith(STUDIO_DIR) || !existsSync(file)) {
          sendJson(res, 404, { error: "Studio asset not found." });
          return;
        }
        res.writeHead(200, {
          "Content-Type": STUDIO_TYPES[extname(file)] || "application/octet-stream",
          "Cache-Control": "no-store",
        });
        res.end(readFileSync(file));
        return;
      }

      if (req.method === "GET" && pathname === "/guide") {
        if (existsSync(GUIDE_HTML_PATH)) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(readFileSync(GUIDE_HTML_PATH, "utf8"));
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/state") {
        if (controllerState.autoResetAt && Date.now() >= Date.parse(controllerState.autoResetAt)) {
          await resetToInitialState({ reason: "2 hours elapsed since completion" });
        }
        sendJson(res, 200, { state: controllerState });
        return;
      }

      if (req.method === "GET" && pathname === "/api/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        registerSseClient(res, { isAdmin: isCurrentUserAdmin });
        return;
      }

      if (req.method === "GET" && pathname === "/api/browser/frame.jpg") {
        const buf = getLatestScreenshot();
        if (!buf) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        });
        res.end(buf);
        return;
      }

      if (req.method === "POST" && pathname === "/api/control/play") {
        const body = await readJsonBody(req);
        const win = resolveRolling14DayWindow(body.endDate || body.referenceDate || getRealTimeTodayKey());
        const startDate = body.startDate || win.startDate;
        const endDate = body.endDate || win.endDate;
        const runScope = body.runScope || "all";
        const filesComUsername = String(body.filesComUsername || body.username || CONFIG.filesComUsername).trim();
        const filesComPassword = String(body.filesComPassword || body.password || CONFIG.filesComPassword);
        logEvent({
          level: "INFO",
          phase: "BROWSER_CONTROL",
          step: "START_RUN",
          actor: actorEmail,
          cycle: `${startDate}..${endDate}`,
          message: `Action by ${actorEmail}: Triggered Sonesta automation run (scope=${runScope}, user=${filesComUsername}, window=${startDate} -> ${endDate})`,
        });
        const result = await startPlayableAutomation({
          startDate,
          endDate,
          referenceDate: body.referenceDate || endDate,
          refreshMode: Boolean(body.refreshMode),
          runDataSync: body.runDataSync !== false,
          launchBrowser: body.launchBrowser !== false,
          runScope,
          filesComUsername,
          filesComPassword,
          forceRestart: Boolean(body.forceRestart),
          actor: actorEmail,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/files-com/login") {
        const body = await readJsonBody(req);
        const filesComUsername = String(body.username || body.filesComUsername || CONFIG.filesComUsername).trim();
        const filesComPassword = String(body.password || body.filesComPassword || CONFIG.filesComPassword);
        const win = resolveRolling14DayWindow(getRealTimeTodayKey());
        logEvent({
          level: "INFO",
          phase: "BROWSER_CONTROL",
          step: "FILES_COM_BASIC_LOGIN",
          actor: actorEmail,
          cycle: `${win.startDate}..${win.endDate}`,
          message: `Action by ${actorEmail}: Triggered basic Username & Password login to ${CONFIG.filesComUsername ? "https://ciasoft.files.com/" : ""} as "${filesComUsername}" (Login Only — No File Upload Into Folder).`,
        });
        const result = await startPlayableAutomation({
          startDate: win.startDate,
          endDate: win.endDate,
          referenceDate: win.endDate,
          runDataSync: false,
          launchBrowser: true,
          runScope: "verify_ftp",
          filesComUsername,
          filesComPassword,
          forceRestart: true,
          actor: actorEmail,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/control/pause") {
        const state = pauseAutomation({ actor: actorEmail });
        sendJson(res, 200, { ok: true, state });
        return;
      }

      if (req.method === "POST" && pathname === "/api/control/stop") {
        const body = await readJsonBody(req);
        const state = await stopAutomation({ closeBrowser: Boolean(body.closeBrowser), actor: actorEmail });
        sendJson(res, 200, { ok: true, state });
        return;
      }

      if (req.method === "POST" && pathname === "/api/control/reset") {
        const state = await resetToInitialState({ reason: `manual reset by ${actorEmail}` });
        sendJson(res, 200, { ok: true, state });
        return;
      }

      if (req.method === "POST" && pathname === "/api/browser/interact") {
        const body = await readJsonBody(req);
        const out = await interactWithBrowser({ ...body, actor: actorEmail });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && pathname === "/api/browser/tab") {
        const body = await readJsonBody(req);
        await switchBrowserTab(Number(body.index || 0), { actor: actorEmail });
        sendJson(res, 200, { ok: true, state: controllerState });
        return;
      }

      if (req.method === "GET" && pathname === "/api/files/download") {
        const kind = urlObj.searchParams.get("kind") === "workbook" ? "workbook" : "workrecords";
        const name = basename(urlObj.searchParams.get("name") || "");
        const dir = kind === "workbook" ? WORKBOOKS_OUT_DIR : WORKRECORDS_OUT_DIR;
        const file = resolve(dir, name);
        let fileBuffer = null;
        if (name && file.startsWith(dir) && existsSync(file)) {
          fileBuffer = readFileSync(file);
        } else if (name) {
          const dbArtifact = await dbGetArtifact(kind, name);
          if (dbArtifact?.content) fileBuffer = dbArtifact.content;
        }
        if (!fileBuffer) {
          sendJson(res, 404, { error: "File not found" });
          return;
        }
        logEvent({
          level: "INFO",
          phase: "ARTIFACT_DOWNLOAD",
          step: "DOWNLOAD_FILE",
          actor: actorEmail,
          cycle: `${controllerState.selectedWindow.startDate}..${controllerState.selectedWindow.endDate}`,
          message: `Action by ${actorEmail}: Downloaded ready artifact "${name}"`,
        });
        const type = name.endsWith(".xlsx")
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "text/csv; charset=utf-8";
        res.writeHead(200, {
          "Content-Type": type,
          "Content-Disposition": `attachment; filename="${name.replace(/"/g, "")}"`,
          "Cache-Control": "no-store",
        });
        res.end(fileBuffer);
        return;
      }

      if (req.method === "GET" && pathname === "/api/db/status") {
        const dbStatus = await getDatabaseStatus();
        sendJson(res, 200, dbStatus);
        return;
      }

      if (req.method === "GET" && pathname === "/api/sheets/view") {
        const workbook = urlObj.searchParams.get("workbook") || "labor";
        const tab = urlObj.searchParams.get("tab") || "";
        const isPrefetch = urlObj.searchParams.get("prefetch") === "1";
        if (!isPrefetch) {
          logEvent({
            level: "INFO",
            phase: "SHEET_VIEWER",
            step: "VIEW_SHEET",
            actor: actorEmail,
            cycle: `${controllerState.selectedWindow.startDate}..${controllerState.selectedWindow.endDate}`,
            message: `Action by ${actorEmail}: Inspected workbook="${workbook}"${tab ? ` tab="${tab}"` : ""}`,
          });
        }
        const data = await fetchSheetViewerData({ workbook, tab });
        sendJson(res, 200, data);
        return;
      }

      if (pathname.startsWith("/api/logs")) {
        if (!isCurrentUserAdmin) {
          sendJson(res, 403, {
            error: "Forbidden: Only authorized Admin accounts can view or manage the Action Logs tab.",
            adminOnly: true,
          });
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/logs") {
        sendJson(res, 200, { events: getEvents(), adminEmails: CONFIG.adminEmails });
        return;
      }

      if (req.method === "POST" && pathname === "/api/logs/clear") {
        clearEvents({ actor: actorEmail });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/logs/build-sheet") {
        const body = await readJsonBody(req);
        const out = await buildConsequentLogSheet({
          targetWorkbook: body.targetWorkbook || "both",
          customTabName: body.customTabName || "",
          actor: actorEmail,
        });
        sendJson(res, 200, out);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      console.error(`[server] ${req.method} ${req.url} failed:`, err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      }
    }
  });

  const host = "0.0.0.0";
  server.on("error", (err) => {
    if (err?.code === "EADDRINUSE") {
      console.warn(`[server] Port ${port} already in use; skipping duplicate listener.`);
      return;
    }
    console.error(`[server] Listener error on port ${port}:`, err);
  });
  server.listen(port, host, () => {
    console.log(`Sonesta WorkRecords Labor Studio running at http://127.0.0.1:${port}`);
  });
  return server;
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.on("unhandledRejection", (reason) => {
    console.error("[server] Unhandled promise rejection:", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[server] Uncaught exception:", err);
  });
  const isReplit = Boolean(
    process.env.REPL_ID || process.env.REPL_SLUG || process.env.REPLIT_DOMAINS || process.env.REPLIT_DEPLOYMENT
  );
  const primaryPort = isReplit ? 5000 : Number(process.env.PORT || 5080);
  startDashboardServer(primaryPort);
  const envPort = Number(process.env.PORT || 0);
  if (envPort && envPort !== primaryPort) {
    startDashboardServer(envPort);
  }
}
