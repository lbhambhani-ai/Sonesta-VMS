import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { chromium } from "playwright";
import {
  CONFIG,
  FILES_COM_BASE,
  SONESTA_PROFILE_DIR,
  SONESTA_STORAGE_FILE,
} from "../config.mjs";

let filesApiSessionToken = "";
let filesApiSessionExpiry = 0;

export function clearFilesComCaches() {
  filesApiSessionToken = "";
  filesApiSessionExpiry = 0;
}

/**
 * Authenticate via ciasoft.files.com REST API v1 (/api/rest/v1/sessions)
 * Basic username + password authentication only (no file upload).
 */
export async function getFilesComApiToken({
  username = CONFIG.filesComUsername,
  password = CONFIG.filesComPassword,
} = {}) {
  if (
    filesApiSessionToken &&
    Date.now() < filesApiSessionExpiry &&
    username === CONFIG.filesComUsername
  ) {
    return filesApiSessionToken;
  }
  const res = await fetch(`${FILES_COM_BASE}/api/rest/v1/sessions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      username,
      password,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Files.com session auth failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  filesApiSessionToken = data.id;
  filesApiSessionExpiry = Date.now() + 20 * 60 * 1000;
  return filesApiSessionToken;
}

/**
 * Verify basic username & password credentials against ciasoft.files.com and read folder metadata (no upload).
 */
export async function fetchWorkRecordsFolderListing({
  username = CONFIG.filesComUsername,
  password = CONFIG.filesComPassword,
} = {}) {
  try {
    const token = await getFilesComApiToken({ username, password });
    const fetchFolder = async (folderPath) => {
      const res = await fetch(
        `${FILES_COM_BASE}/api/rest/v1/folders/${encodeURIComponent(folderPath)}?per_page=100`,
        {
          headers: {
            "X-FilesAPI-Auth": token,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(15000),
        }
      );
      if (!res.ok) return [];
      const items = await res.json();
      return Array.isArray(items) ? items : [];
    };

    const [workRecordsItems, holdItems] = await Promise.all([
      fetchFolder("CustomerData/SON/WorkRecords"),
      fetchFolder("CustomerData/SON/WorkRecords/HOLD"),
    ]);

    return {
      ok: true,
      checkedAt: new Date().toISOString(),
      username,
      targetFolder: "CustomerData/SON/WorkRecords",
      workRecordsItems: workRecordsItems.map((i) => ({
        name: i.display_name || i.path,
        path: i.path,
        type: i.type,
        size: i.size || 0,
        mtime: i.mtime || i.provided_mtime || "",
      })),
      holdItems: holdItems.map((i) => ({
        name: i.display_name || i.path,
        path: i.path,
        type: i.type,
        size: i.size || 0,
        mtime: i.mtime || i.provided_mtime || "",
      })),
    };
  } catch (err) {
    return {
      ok: false,
      checkedAt: new Date().toISOString(),
      username,
      targetFolder: "CustomerData/SON/WorkRecords",
      error: err?.message || String(err),
      workRecordsItems: [],
      holdItems: [],
    };
  }
}

export async function safeGoto(page, url, timeout = 30000) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  } catch (err) {
    const msg = String(err?.message || err);
    if (
      !msg.includes("ERR_ABORTED") &&
      !msg.includes("Navigation is interrupted") &&
      !msg.includes("frame was detached") &&
      !msg.includes("Timeout")
    ) {
      throw err;
    }
  }
}

function findSystemChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const path = execSync(
      "which chromium || which chromium-browser || which google-chrome-stable || which google-chrome",
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    if (path) return path;
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Launch persistent Playwright Chromium session for https://ciasoft.files.com/
 * Performs basic Username & Password entry login ONLY — never puts/uploads files into folders.
 */
export async function launchFilesComBrowser({ headless = true, killExisting = true } = {}) {
  mkdirSync(SONESTA_PROFILE_DIR, { recursive: true });
  mkdirSync(dirname(SONESTA_STORAGE_FILE), { recursive: true });

  if (killExisting) {
    try {
      execSync(`pkill -f "${SONESTA_PROFILE_DIR}" || true`, { stdio: "ignore" });
    } catch {
      // ignore
    }
  }

  for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try {
      execSync(`rm -f "${SONESTA_PROFILE_DIR}/${lockName}"`, { stdio: "ignore" });
    } catch {
      // ignore
    }
  }

  const executablePath = findSystemChromiumExecutable();
  const context = await chromium.launchPersistentContext(SONESTA_PROFILE_DIR, {
    headless,
    ...(executablePath ? { executablePath } : {}),
    viewport: { width: 1280, height: 760 },
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
    ],
  });

  if (existsSync(SONESTA_STORAGE_FILE)) {
    try {
      const saved = JSON.parse(readFileSync(SONESTA_STORAGE_FILE, "utf8"));
      if (Array.isArray(saved.cookies) && saved.cookies.length > 0) {
        await context.addCookies(saved.cookies);
      }
    } catch {
      // ignore
    }
  }

  const getPage = async () => {
    const existing = context.pages();
    if (existing.length > 0) return existing[0];
    return await context.newPage();
  };

  const isLoggedIn = async () => {
    try {
      const page = await getPage();
      const url = page.url();
      if (url.includes("/newSession") || url.includes("/login")) return false;
      if (url.includes("/files/")) return true;
      const bodyText = await page.locator("body").innerText({ timeout: 2500 }).catch(() => "");
      if (/CustomerData|WorkRecords|sonftp/i.test(bodyText) && !/Username\s*\n\s*Password/i.test(bodyText)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const saveState = async () => {
    try {
      const state = await context.storageState();
      writeFileSync(SONESTA_STORAGE_FILE, JSON.stringify(state, null, 2), "utf8");
      return state;
    } catch {
      return null;
    }
  };

  /**
   * Basic username & password entry login on https://ciasoft.files.com/newSession
   * Explicitly shows the login screen, enters username + password, clicks Continue,
   * and stops after authentication without putting any file inside any folder.
   */
  const ensureAuthenticated = async (
    targetPath = "/newSession",
    {
      onFrame,
      onStep,
      username = CONFIG.filesComUsername,
      password = CONFIG.filesComPassword,
      forceFreshLogin = true,
      openFolderAfterLogin = false,
    } = {}
  ) => {
    const page = await getPage();
    const baseUrl = String(FILES_COM_BASE || "https://ciasoft.files.com").replace(/\/+$/, "");

    if (forceFreshLogin) {
      try {
        await context.clearCookies();
      } catch {
        // ignore
      }
      await safeGoto(page, `${baseUrl}/newSession`);
      await page.waitForTimeout(900);
      if (typeof onFrame === "function") await onFrame();
    } else {
      const initialUrl = targetPath.startsWith("http") ? targetPath : `${baseUrl}${targetPath}`;
      await safeGoto(page, initialUrl);
      await page.waitForTimeout(900);
      if (typeof onFrame === "function") await onFrame();

      if (await isLoggedIn()) {
        await saveState();
        return true;
      }
    }

    if (!page.url().includes("/newSession")) {
      await safeGoto(page, `${baseUrl}/newSession`);
      await page.waitForTimeout(900);
      if (typeof onFrame === "function") await onFrame();
    }

    const userLoc = page.locator("#form-username, input[name='username'], input[type='text']").first();
    const passLoc = page.locator("#form-password, input[name='password'], input[type='password']").first();

    const userVisible = await userLoc
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);

    if (userVisible) {
      if (typeof onStep === "function") {
        await onStep(`Entering username "${username}" on ${baseUrl}/newSession...`);
      }
      await userLoc.click();
      await userLoc.fill("");
      await userLoc.type(username, { delay: 55 });
      if (typeof onFrame === "function") await onFrame();
      await page.waitForTimeout(350);

      if (typeof onStep === "function") {
        await onStep(`Entering password for "${username}" on ${baseUrl}/newSession...`);
      }
      await passLoc.click();
      await passLoc.fill("");
      await passLoc.type(password, { delay: 55 });
      if (typeof onFrame === "function") await onFrame();
      await page.waitForTimeout(450);

      if (typeof onStep === "function") {
        await onStep(`Submitting basic login credentials to ${baseUrl}...`);
      }
      const submitBtn = page.locator("button:has-text('Continue'), button[type='submit']").first();
      await submitBtn.click();
      await Promise.race([
        page.waitForURL(/\/files/, { timeout: 15000 }).catch(() => {}),
        page.waitForTimeout(3500),
      ]);
      await page.waitForTimeout(1000);
      if (typeof onFrame === "function") await onFrame();
    }

    if (openFolderAfterLogin && targetPath && targetPath !== "/newSession" && !page.url().includes(targetPath)) {
      const postUrl = targetPath.startsWith("http") ? targetPath : `${baseUrl}${targetPath}`;
      await safeGoto(page, postUrl);
      await page.waitForTimeout(1400);
      if (typeof onFrame === "function") await onFrame();
    }

    const ok = await isLoggedIn();
    if (ok) {
      await saveState();
    }
    return ok;
  };

  return {
    context,
    getPage,
    isLoggedIn,
    ensureAuthenticated,
    saveState,
  };
}
