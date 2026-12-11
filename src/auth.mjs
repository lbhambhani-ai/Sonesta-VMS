import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CONFIG } from "./config.mjs";

const SESSION_COOKIE_NAME = "sonesta_studio_session";
const OAUTH_REDIRECT_COOKIE_NAME = "sonesta_oauth_redirect_uri";
const SESSION_MAX_AGE_SEC = 60 * 60 * 12; // 12 hours

const revokedSessionIds = new Map();

function pruneRevokedSessions() {
  const now = Date.now();
  for (const [sid, exp] of revokedSessionIds) {
    if (exp < now) revokedSessionIds.delete(sid);
  }
}

function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  return bufA.length === bufB.length && bufA.length > 0 && timingSafeEqual(bufA, bufB);
}

export function sanitizeNextPath(nextPath) {
  const raw = String(nextPath || "");
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\") || /[\r\n]/.test(raw)) {
    return "/cycle";
  }
  if (raw.startsWith("/login") || raw.startsWith("/auth/") || raw.startsWith("/logout")) {
    return "/cycle";
  }
  return raw;
}

function signPayload(jsonStr) {
  const b64 = Buffer.from(jsonStr, "utf8").toString("base64url");
  const sig = createHmac("sha256", CONFIG.sessionSecret).update(b64).digest("base64url");
  return `${b64}.${sig}`;
}

function verifyPayload(token) {
  if (!token || typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  const b64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", CONFIG.sessionSecret).update(b64).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

export function parseCookies(req) {
  const header = req.headers?.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function isHttpsRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (proto === "https") return true;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase();
  if (host.endsWith(".replit.app") || host.endsWith(".replit.dev") || host.endsWith(".repl.co")) {
    return true;
  }
  return CONFIG.appEnv.toLowerCase() === "production" && !host.startsWith("localhost") && !host.startsWith("127.0.0.1");
}

export function resolveRedirectUri(req) {
  if (process.env.GOOGLE_REDIRECT_URI) {
    return process.env.GOOGLE_REDIRECT_URI;
  }
  const protoHeader = String(req?.headers?.["x-forwarded-proto"] || "http").split(",")[0].trim() || "http";
  const hostHeader = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "127.0.0.1:5080")
    .split(",")[0]
    .trim();
  const candidate = `${protoHeader}://${hostHeader}/auth/callback`;
  if (CONFIG.allowedRedirectUris.includes(candidate)) {
    return candidate;
  }
  return CONFIG.googleRedirectUri || "http://127.0.0.1:5080/auth/callback";
}

export function isAllowedEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  const atIdx = normalized.lastIndexOf("@");
  if (atIdx < 1) return false;
  const domain = normalized.slice(atIdx + 1);
  return CONFIG.allowedEmailDomains.includes(domain);
}

export function isAllowedHostedDomain(hd) {
  const normalized = String(hd || "").trim().toLowerCase();
  return Boolean(normalized && CONFIG.allowedEmailDomains.includes(normalized));
}

export function isAdminEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized || normalized.endsWith("@dr.instawork.com")) return false;
  return Boolean(CONFIG.adminEmails.includes(normalized));
}

export function getSessionUser(req) {
  const cookies = parseCookies(req);
  const data = verifyPayload(cookies[SESSION_COOKIE_NAME]);
  if (!data || !data.user || !data.user.email || !data.sid) return null;
  if (!data.exp || Date.now() > data.exp) return null;
  if (revokedSessionIds.has(data.sid)) return null;
  if (data.user.auth_method !== "google" && data.user.auth_method !== "basic") return null;
  const email = String(data.user.email).toLowerCase();
  if (!isAllowedEmail(email)) return null;
  const emailDomain = email.split("@")[1] || CONFIG.allowedEmailDomain;
  return {
    email,
    name: data.user.name || email.split("@")[0],
    picture: data.user.picture || "",
    hd: data.user.hd || emailDomain,
    auth_method: data.user.auth_method || "basic",
    isAdmin: isAdminEmail(email),
  };
}

export function revokeSession(req) {
  const cookies = parseCookies(req);
  const data = verifyPayload(cookies[SESSION_COOKIE_NAME]);
  if (data?.sid) {
    pruneRevokedSessions();
    revokedSessionIds.set(data.sid, data.exp || Date.now() + SESSION_MAX_AGE_SEC * 1000);
  }
}

function isHostedEnvironment() {
  return Boolean(
    (process.env.APP_ENV || "").toLowerCase() === "production" ||
      process.env.REPL_ID ||
      process.env.REPL_SLUG ||
      process.env.REPLIT_DOMAINS ||
      process.env.REPLIT_DEPLOYMENT
  );
}

export function isAuthEnforced() {
  if (!isHostedEnvironment() && process.env.REQUIRE_GOOGLE_AUTH !== "1") return false;
  return true;
}

export function makeSessionCookieHeader(req, user) {
  const token = signPayload(
    JSON.stringify({
      sid: randomBytes(18).toString("base64url"),
      user,
      iat: Date.now(),
      exp: Date.now() + SESSION_MAX_AGE_SEC * 1000,
    })
  );
  const secure = isHttpsRequest(req) ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SEC}${secure}`;
}

export function clearSessionCookieHeader(req) {
  const secure = isHttpsRequest(req) ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function clearOauthCookieHeader(req) {
  const secure = isHttpsRequest(req) ? "; Secure" : "";
  return `${OAUTH_REDIRECT_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function makeOauthRedirectCookieHeader(req, redirectUri, nextPath = "/cycle", state = "") {
  const payload = signPayload(
    JSON.stringify({
      redirectUri,
      nextPath: sanitizeNextPath(nextPath),
      state,
      exp: Date.now() + 600 * 1000,
    })
  );
  const secure = isHttpsRequest(req) ? "; Secure" : "";
  return `${OAUTH_REDIRECT_COOKIE_NAME}=${encodeURIComponent(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure}`;
}

export function readOauthRedirectCookie(req) {
  const cookies = parseCookies(req);
  return verifyPayload(cookies[OAUTH_REDIRECT_COOKIE_NAME]);
}

export function buildGoogleAuthUrl(req, nextPath = "/cycle") {
  const redirectUri = resolveRedirectUri(req);
  const state = randomBytes(24).toString("base64url");
  const params = new URLSearchParams({
    client_id: CONFIG.googleClientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    prompt: "select_account",
    state,
  });
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    redirectUri,
    cookieHeader: makeOauthRedirectCookieHeader(req, redirectUri, nextPath, state),
  };
}

export async function exchangeGoogleCode(req, code, returnedState = "") {
  const saved = readOauthRedirectCookie(req);
  if (!saved || !saved.state || !safeEqualStrings(saved.state, returnedState)) {
    return { ok: false, error: "Sign-in session expired or was tampered with. Please try again." };
  }
  const redirectUri = saved.redirectUri || resolveRedirectUri(req);
  const nextPath = sanitizeNextPath(saved.nextPath);

  const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: CONFIG.googleClientId,
      client_secret: CONFIG.googleClientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
  });
  const token = await tokenResp.json().catch(() => ({}));
  const accessToken = token.access_token;
  if (!accessToken) {
    const detail = token.error_description || token.error || "no access token";
    return { ok: false, error: `Google token exchange failed: ${detail}` };
  }

  const userResp = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const user = await userResp.json().catch(() => ({}));
  const email = String(user.email || "").trim().toLowerCase();
  const hd = String(user.hd || "").trim().toLowerCase();
  if (!email) {
    return { ok: false, error: "Google did not return an email address" };
  }
  if (user.verified_email !== true) {
    return { ok: false, error: "Your Google account email is not verified." };
  }

  const allowedTags = CONFIG.allowedEmailDomains.map((d) => `@${d}`).join(" or ");
  if (!isAllowedEmail(email)) {
    return {
      ok: false,
      error: `Access restricted to ${allowedTags} — you signed in as ${email}`,
    };
  }
  if (!isAllowedHostedDomain(hd)) {
    return {
      ok: false,
      error: `Access restricted to ${allowedTags} Workspace accounts (hd=${hd})`,
    };
  }

  return {
    ok: true,
    nextPath,
    user: {
      email,
      name: user.name || email.split("@")[0],
      picture: user.picture || "",
      hd: hd || email.split("@")[1] || CONFIG.allowedEmailDomain,
      auth_method: "google",
    },
  };
}

export function renderLoginHtml({ error = "", loggedOut = false, nextPath = "/cycle" } = {}) {
  const escapedErr = String(error || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#1c1915" />
  <title>Log in · Sonesta WorkRecords Studio</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg?v=2" />
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png?v=2" />
  <link rel="shortcut icon" href="/favicon.ico?v=2" />
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=2" />
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:ital,wght@0,400;0,500;0,600;1,400&family=Instrument+Serif:ital@0;1&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
  <style>
    :root {
      --paper: #f4f1ea;
      --paper-2: #ebe6dc;
      --card: #fffcf7;
      --ink: #0f0e0c;
      --ink-soft: #5c564c;
      --ink-muted: #8a847c;
      --line: rgba(28, 25, 21, 0.1);
      --line-strong: rgba(28, 25, 21, 0.18);
      --good: #1f6b45;
      --good-bg: #e7f5ed;
      --danger-bg: #fef2f2;
      --danger-ink: #b91c1c;
      --danger-border: #fecaca;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      background-color: var(--paper);
      background-image:
        radial-gradient(circle at 50% 0%, rgba(255, 255, 255, 0.92) 0%, transparent 62%),
        linear-gradient(to right, rgba(28, 25, 21, 0.04) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(28, 25, 21, 0.04) 1px, transparent 1px);
      background-size: 100% 100%, 48px 48px, 48px 48px;
      color: var(--ink);
      font-family: "Instrument Sans", -apple-system, BlinkMacSystemFont, sans-serif;
      display: flex;
      flex-direction: column;
    }
    .login-nav {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 20px 36px;
      border-bottom: 1px solid var(--line);
      background: rgba(244, 241, 234, 0.82);
      backdrop-filter: blur(12px);
    }
    .mark {
      display: flex;
      align-items: center;
      gap: 12px;
      text-decoration: none;
      color: inherit;
    }
    .mark-glyph {
      width: 36px;
      height: 36px;
      border-radius: 11px;
      background: var(--ink);
      color: var(--paper);
      font-family: "Instrument Serif", serif;
      font-size: 16px;
      display: grid;
      place-items: center;
    }
    .mark-text strong { display: block; font-size: 14px; font-weight: 600; letter-spacing: -0.02em; }
    .mark-text em { font-family: "Instrument Serif", serif; font-size: 13px; color: var(--ink-soft); }
    .login-stage { flex: 1; display: flex; align-items: center; justify-content: center; padding: 40px 24px; }
    .login-card {
      width: 100%;
      max-width: 460px;
      background: var(--card);
      border: 1px solid var(--line-strong);
      border-radius: 24px;
      padding: 38px 36px 32px;
      box-shadow: 0 1px 0 rgba(255, 255, 255, 0.9) inset, 0 28px 70px -24px rgba(15, 14, 12, 0.18);
    }
    .eyebrow-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 5px 12px;
      border-radius: 999px;
      background: var(--paper);
      border: 1px solid var(--line-strong);
      font-family: "IBM Plex Mono", monospace;
      font-size: 11px;
      color: var(--ink-soft);
      margin-bottom: 18px;
    }
    .eyebrow-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--good); box-shadow: 0 0 0 3px rgba(31, 107, 69, 0.16); }
    h1 { font-family: "Instrument Serif", serif; font-weight: 400; font-size: 44px; letter-spacing: -0.03em; line-height: 1.04; margin-bottom: 10px; }
    h1 em { font-style: italic; }
    p.sub { font-size: 14.5px; line-height: 1.55; color: var(--ink-soft); margin-bottom: 24px; }
    .notice-banner { background: var(--good-bg); border: 1px solid rgba(31, 107, 69, 0.25); color: var(--good); border-radius: 14px; padding: 11px 14px; font-size: 13px; font-weight: 500; margin-bottom: 18px; display: flex; align-items: center; gap: 8px; }
    .error-banner { background: var(--danger-bg); border: 1px solid var(--danger-border); color: var(--danger-ink); border-radius: 14px; padding: 12px 14px; font-size: 13px; line-height: 1.45; margin-bottom: 18px; }
    .shimmer-cta {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 12px;
      width: 100%;
      padding: 14px 24px;
      border-radius: 999px;
      background: #0a0a0a;
      color: #ffffff;
      text-decoration: none;
      font-weight: 500;
      font-size: 14.5px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 1px 0 rgba(255, 255, 255, 0.18) inset, 0 14px 30px -10px rgba(10, 10, 10, 0.55);
      overflow: hidden;
      cursor: pointer;
    }
    .meta-box { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--line); font-size: 11.5px; color: var(--ink-muted); }
  </style>
</head>
<body>
  <header class="login-nav">
    <div class="mark">
      <img src="/favicon.svg?v=2" alt="Sonesta" width="36" height="36" style="display:block;border-radius:10px;" />
      <div class="mark-text">
        <strong>Sonesta Hotels</strong>
        <em>WorkRecords studio</em>
      </div>
    </div>
  </header>
  <div class="login-stage">
    <main class="login-card">
      <div class="eyebrow-badge">
        <span class="eyebrow-dot"></span>
        <span>WORKSPACE SSO · @INSTAWORK.COM &amp; @DR.INSTAWORK.COM</span>
      </div>
      <h1>Log in to <em>Sonesta Studio</em></h1>
      <p class="sub">
        Operator control plane for Sonesta Daily Labor WorkRecords 14-day rolling CSV consolidation &amp; ciasoft.files.com sFTP verification.
      </p>
      ${loggedOut ? `<div class="notice-banner" role="status"><span>✓</span><span>You have been logged out of your studio session.</span></div>` : ""}
      ${escapedErr ? `<div class="error-banner" role="alert">${escapedErr}</div>` : ""}
      <form method="POST" action="/auth/basic" style="display:flex;flex-direction:column;gap:12px;margin-bottom:16px;">
        <input type="hidden" name="next" value="${sanitizeNextPath(nextPath)}" />
        <div>
          <label style="display:block;font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--ink-soft);text-transform:uppercase;letter-spacing:0.06em;margin-bottom:5px;">Username</label>
          <input type="text" name="username" value="${CONFIG.filesComUsername}" placeholder="sonftp" required style="width:100%;padding:11px 14px;border-radius:12px;border:1px solid var(--line-strong);background:var(--paper);font-family:'IBM Plex Mono',monospace;font-size:13.5px;color:var(--ink);" />
        </div>
        <div>
          <label style="display:block;font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--ink-soft);text-transform:uppercase;letter-spacing:0.06em;margin-bottom:5px;">Password</label>
          <input type="password" name="password" placeholder="••••••••" required style="width:100%;padding:11px 14px;border-radius:12px;border:1px solid var(--line-strong);background:var(--paper);font-family:'IBM Plex Mono',monospace;font-size:13.5px;color:var(--ink);" />
        </div>
        <button type="submit" class="shimmer-cta">
          <span>Sign In (Username &amp; Password)</span>
          <span style="margin-left:auto;" aria-hidden="true">→</span>
        </button>
      </form>
      <a href="/auth/google?next=${encodeURIComponent(sanitizeNextPath(nextPath))}" class="shimmer-cta" style="background:var(--paper);color:var(--ink);border:1px solid var(--line-strong);box-shadow:none;">
        <span>Continue with Google SSO</span>
        <span style="margin-left:auto;" aria-hidden="true">→</span>
      </a>
      <div class="meta-box">
        <span>Supports basic Username &amp; Password login (<code>sonftp</code>) or Google Workspace SSO (@${CONFIG.allowedEmailDomain}).</span>
      </div>
    </main>
  </div>
</body>
</html>`;
}
