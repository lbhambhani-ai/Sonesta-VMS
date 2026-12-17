import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(__dirname, "..");
export const OUTPUT_DIR = resolve(PROJECT_ROOT, "output");
export const WORKRECORDS_OUT_DIR = resolve(OUTPUT_DIR, "workrecords");
export const WORKBOOKS_OUT_DIR = resolve(OUTPUT_DIR, "workbooks");
export const CACHE_DIR = resolve(OUTPUT_DIR, "cache");
export const LOGS_DIR = resolve(OUTPUT_DIR, "logs");

for (const dir of [OUTPUT_DIR, WORKRECORDS_OUT_DIR, WORKBOOKS_OUT_DIR, CACHE_DIR, LOGS_DIR]) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // ignore read-only filesystem during boot
  }
}

export const FILES_COM_BASE = "https://ciasoft.files.com";
export const SONESTA_PROFILE_DIR = `${homedir()}/.config/sonesta/playwright-profile`;
export const SONESTA_STORAGE_FILE = `${homedir()}/.config/sonesta/playwright-storage.json`;
export const GOOGLE_SA_FILE = `${homedir()}/.config/asana/asana-493604-iam-admin.json`;
export const LOCAL_SA_FILE = resolve(CACHE_DIR, "service_account.json");

try {
  mkdirSync(`${homedir()}/.config/sonesta`, { recursive: true });
} catch {
  // ignore if $HOME is read-only on deployment VM
}

export function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

loadEnvFile(resolve(PROJECT_ROOT, ".env"));
loadEnvFile(`${homedir()}/.config/vndly/delawarenorth.env`);

function resolveSessionSecret() {
  const fromEnv = String(process.env.SESSION_SECRET || "").trim();
  if (fromEnv.length >= 32) return fromEnv;
  const secretFile = resolve(OUTPUT_DIR, ".session_secret");
  if (existsSync(secretFile)) {
    const stored = readFileSync(secretFile, "utf8").trim();
    if (stored.length >= 32) return stored;
  }
  const generated = randomBytes(48).toString("base64url");
  try {
    writeFileSync(secretFile, generated, { encoding: "utf8", mode: 0o600 });
  } catch {
    // ignore if OUTPUT_DIR is not writable
  }
  return generated;
}

export const CONFIG = {
  filesComBase: process.env.FILES_COM_BASE || FILES_COM_BASE,
  filesComUsername: process.env.FILES_COM_USERNAME || "sonftp",
  filesComPassword: process.env.FILES_COM_PASSWORD || "",
  filesComTargetFolder: process.env.FILES_COM_TARGET_FOLDER || "CustomerData/SON/WorkRecords",
  appEnv: process.env.APP_ENV || "development",
  sessionSecret: resolveSessionSecret(),
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  googleRedirectUri:
    process.env.GOOGLE_REDIRECT_URI || "http://127.0.0.1:5080/auth/callback",
  allowedEmailDomain: (process.env.ALLOWED_EMAIL_DOMAIN || "instawork.com").toLowerCase(),
  allowedEmailDomains: (process.env.ALLOWED_EMAIL_DOMAINS || "instawork.com,dr.instawork.com")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
    .filter(Boolean),
  adminEmails: (
    process.env.ADMIN_EMAILS ||
    "akodavuru@instawork.com,lbhambhani@instawork.com,dkaushik@instawork.com,rkoodly@instawork.com"
  )
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && !e.endsWith("@dr.instawork.com")),
  allowedRedirectUris: [
    "https://sonesta-studio.replit.app/auth/callback",
    "http://127.0.0.1:5080/auth/callback",
    "http://localhost:5080/auth/callback",
  ],
  serviceAccountEmail: "iam-admin-asana@asana-493604.iam.gserviceaccount.com",
  driveFolderId: process.env.GOOGLE_DRIVE_FOLDER_ID || "1tkac8iSHp1RtxrVsAR5_G2vE23B12H4W",
  driveCsvFolderId: process.env.GOOGLE_DRIVE_CSV_FOLDER_ID || "1I9CMF1GsB5nB0S6XxblRmNK6z-nfx76p",
  driveWorkbookFolderId: process.env.GOOGLE_DRIVE_WORKBOOK_FOLDER_ID || "1qwEmYYTYgsaHheKqMJRimPc4e2qBCSSB",
  driveUploadEnabled: !/^(0|false|off|no)$/i.test(process.env.GOOGLE_DRIVE_UPLOAD || "true"),
  driveImpersonateUser: /^[^@\s]+@[^@\s]+$/.test(process.env.GOOGLE_DRIVE_IMPERSONATE_USER || "")
    ? process.env.GOOGLE_DRIVE_IMPERSONATE_USER.trim()
    : "",
  driveTimeZone: process.env.GOOGLE_DRIVE_TIMEZONE || "America/New_York",
  finchBaseUrl: process.env.FINCH_BASE_URL || "https://finch.instawork.com",
  finchAgentSlug: process.env.FINCH_SONESTA_AGENT_SLUG || "sonesta-labor-runner",
  finchToolSlug: process.env.FINCH_SONESTA_TOOL_SLUG || "sonesta-labor-query",
  finchApiKey: process.env.FINCH_AGENT_API_KEY || "",
  modeApiToken: process.env.MODE_API_TOKEN || "",
  modeApiSecret: process.env.MODE_API_SECRET || "",
  laborSheetId:
    process.env.SONESTA_LABOR_SHEET_ID || "1Jnu0oLLEDcfm2FdKpKZMS0Ckriw9jyi3JsVckKUWcl4",
  breakdownSheetId:
    process.env.SONESTA_BREAKDOWN_SHEET_ID || "1rne1g6JNYlEKQnXTGBSukwEg6XEwyHqO-oS-Fn1cGEc",
  confluenceLaborSheetId:
    process.env.CONFLUENCE_LABOR_SHEET_ID || "1JI_HsvIr5I4XmaKHoWWX5KP_L7NGfIOsOaXSIG1jxTU",
  confluenceBreakdownSheetId:
    process.env.CONFLUENCE_BREAKDOWN_SHEET_ID || "1CjnXKdovnnKghLEU1KrcibKqBmrkSG1RzC1lOAUqiWw",
  confluenceGuideUrl:
    "https://instawork.atlassian.net/wiki/spaces/DR/pages/4925751356/Sonesta+Daily+Labor+Upload+Process",
  modeReportUrl:
    "https://app.mode.com/instawork/reports/1a24f49cf791/runs/a68d43c58f52",
  submittedBy: process.env.SUBMITTED_BY || "lbhambhani@instawork.com",
  modeReports: {
    billing: {
      reportToken: process.env.MODE_REPORT_TOKEN || "1a24f49cf791",
      queries: {
        mainChart: process.env.MODE_MAIN_CHART_QUERY || "64cc7da5ded2",
        vmsSonesta: process.env.MODE_SONESTA_QUERY || "1ebc90a309a1",
        workRecords14d: process.env.MODE_WORKRECORDS_QUERY || "270ea2111d26",
      },
    },
  },
};

/**
 * Exact 11-column CSV header required by Sonesta WorkRecords sFTP specification.
 * Note: HotelDes and PositionDes are intentionally left blank in the upload file.
 */
export const WORKRECORDS_CSV_COLUMNS = [
  "HotelCode",
  "HotelDes",
  "PositionCode",
  "PositionDes",
  "Hours",
  "OTHours",
  "RegHrsBill",
  "OTHrsBill",
  "TotalHrsBill",
  "WorkDate",
  "VendorID",
];

/**
 * Official IW_BL_WR Position Mapping Table (from user prompt & Confluence SOP):
 * Maps Instawork Position -> { beelinePosition, positionCode, workRecordsJobName }
 */
export const IW_BL_WR_TABLE = [
  {
    beelinePosition: "Full-Steward",
    instaworkPosition: "Dishwasher",
    positionCode: "110620",
    workRecordsJobName: "Steward (F&B-Food Stewarding)",
  },
  {
    beelinePosition: "",
    instaworkPosition: "Engineer",
    positionCode: "173230",
    workRecordsJobName: "Engineer (Prop. Oper. & Maint.)",
  },
  {
    beelinePosition: "Full-Banquet Server",
    instaworkPosition: "Event Server",
    positionCode: "117800",
    workRecordsJobName: "Banquet Server (Banquet/Catering Service)",
  },
  {
    beelinePosition: "Full-Banquet Houseperson",
    instaworkPosition: "Event Setup and Takedown",
    positionCode: "117840",
    workRecordsJobName: "Banquet Houseperson (Banquet/Catering Service)",
  },
  {
    beelinePosition: "Full-Banquet Server",
    instaworkPosition: "Food service worker",
    positionCode: "105120",
    workRecordsJobName: "Attendant F&B Service 105 (Comp.Serv.-F&B Service)",
  },
  {
    beelinePosition: "Full/Focused-Guest Service Agent",
    instaworkPosition: "Guest Service Representative",
    positionCode: "100230",
    workRecordsJobName: "Front Desk Clerk (Rooms Front Office)",
  },
  {
    beelinePosition: "Full/Focused-Room Attendant",
    instaworkPosition: "Hotel Housekeeper",
    positionCode: "100620",
    workRecordsJobName: "Room Attendant (Rooms Housekeeping)",
  },
  {
    beelinePosition: "Full/Focused-Room Attendant",
    instaworkPosition: "Housekeeper - General",
    positionCode: "100620",
    workRecordsJobName: "Room Attendant (Rooms Housekeeping)",
  },
  {
    beelinePosition: "Full-Banquet Houseperson",
    instaworkPosition: "Houseman",
    positionCode: "117840",
    workRecordsJobName: "Banquet Houseperson (Banquet/Catering Service)",
  },
  {
    beelinePosition: "Full-Cook",
    instaworkPosition: "Line Cook",
    positionCode: "110450",
    workRecordsJobName: "Cook I (F&B-Food Preparation)",
  },
  {
    beelinePosition: "Full-Engineer",
    instaworkPosition: "Maintenance Technician",
    positionCode: "173230",
    workRecordsJobName: "Engineer (Prop. Oper. & Maint.)",
  },
  {
    beelinePosition: "Full-Public Area Attendant",
    instaworkPosition: "Security",
    positionCode: "100640",
    workRecordsJobName: "Public Area Attendant (Rooms Housekeeping)",
  },
  {
    beelinePosition: "Full-Laundry Attendant",
    instaworkPosition: "Laundry Attendant",
    positionCode: "174955",
    workRecordsJobName: "Laundry Attendant (Laundry Other)",
  },
  {
    beelinePosition: "Full-Bartender",
    instaworkPosition: "Bartender",
    positionCode: "100480",
    workRecordsJobName: "Bartender (F&B-Beverage Service)",
  },
  {
    beelinePosition: "Full-F&B Service Attendant",
    instaworkPosition: "Barista",
    positionCode: "105120",
    workRecordsJobName: "Attendant F&B Service 105 (Comp.Serv.-F&B Service)",
  },
];

/**
 * Supplementary WorkRecords job code dictionary from RoyalSonesta-Extract_LaborAllPositions.xlsx
 * Used to provide suggested codes for any unmapped positions surfaced in To_Be_Checked.
 */
export const SUPPLEMENTARY_POSITION_SUGGESTIONS = {
  "general labor": { positionCode: "100630", beelinePosition: "Full-House Attendant", workRecordsJobName: "House Attendant (Rooms Housekeeping)" },
  custodial: { positionCode: "100640", beelinePosition: "Full-Public Area Attendant", workRecordsJobName: "Public Area Attendant (Rooms Housekeeping)" },
  "busser / barback": { positionCode: "117790", beelinePosition: "Full-Banquet Bus Attendant", workRecordsJobName: "Banquet Bus Attendant" },
  "prep cook": { positionCode: "110450", beelinePosition: "Full-Cook", workRecordsJobName: "Cook I (F&B-Food Preparation)" },
};

/**
 * Active Properties Table (Sonesta HotelCode Directory)
 * Derived from Redshift `fg_<HotelCode>` tags, Mode `1ebc90a309a1`, and ciasoft.files.com Extracts.
 */
export const SONESTA_ACTIVE_PROPERTIES = [
  {
    hotelCode: "1001",
    fieldglassTag: "fg_1001",
    companyId: 120631,
    propertyName: "Royal Sonesta Boston",
    companyName: "Royal Sonesta Hotel Boston Cambridge",
    brand: "Royal Sonesta",
    state: "MA",
    locations: [
      "The Royal Sonesta Boston- Housekeeping",
      "The Royal Sonesta Boston- Culinary",
      "Royal Sonesta Boston",
    ],
  },
  {
    hotelCode: "1005",
    fieldglassTag: "fg_1005",
    companyId: 117631,
    propertyName: "Royal Sonesta Harbor Court Baltimore",
    companyName: "Royal Sonesta Harbor Court Baltimore",
    brand: "Royal Sonesta",
    state: "MD",
    locations: ["Royal Sonesta Harbor Court Baltimore"],
  },
  {
    hotelCode: "1011",
    fieldglassTag: "fg_1011",
    companyId: 114109,
    propertyName: "Sonesta ES Suites Orlando - International Drive",
    companyName: "Sonesta ES Suites Orlando - International Drive",
    brand: "Sonesta ES Suites",
    state: "FL",
    locations: [
      "Sonesta ES Suites Orlando - Security",
      "Sonesta ES Suites Orlando - Outlets",
      "Sonesta ES Suites Orlando - International Drive",
    ],
  },
  {
    hotelCode: "1026",
    fieldglassTag: "fg_1026",
    companyId: 15806,
    propertyName: "Sonesta Bee Cave Austin",
    companyName: "Sonesta Bee Cave Austin",
    brand: "Sonesta Hotel",
    state: "TX",
    locations: ["Sonesta Bee Cave Austin", "Sonesta Bee Cave Austin Hotel"],
  },
  {
    hotelCode: "1027",
    fieldglassTag: "fg_1027",
    companyId: 112035,
    propertyName: "Sonesta Fort Lauderdale Beach",
    companyName: "Sonesta Fort Lauderdale Beach",
    brand: "Sonesta Hotel",
    state: "FL",
    locations: ["Sonesta Fort Lauderdale Beach"],
  },
  {
    hotelCode: "1042",
    fieldglassTag: "fg_1042",
    companyId: 115806,
    propertyName: "The Royal Sonesta Chase Park Plaza",
    companyName: "The Royal Sonesta Chase Park Plaza",
    brand: "Royal Sonesta",
    state: "MO",
    locations: [
      "The Royal Sonesta Chase Park Plaza - Housekeeping",
      "The Royal Sonesta Chase Park Plaza - BOH",
      "The Royal Sonesta Chase Park Plaza  - Banquets",
      "The Royal Sonesta Chase Park Plaza - Banquets",
      "The Royal Sonesta Chase Park Plaza - Restaurants",
    ],
  },
  {
    hotelCode: "1061",
    fieldglassTag: "fg_1061",
    companyId: 117184,
    propertyName: "Sonesta Suites Scottsdale Gainey Ranch",
    companyName: "Sonesta Suites Scottsdale Gainey Ranch",
    brand: "Sonesta Suites",
    state: "AZ",
    locations: [
      "Sonesta Suites Scottsdale Gainey Ranch",
      "Sonesta Suites Scottsdale- Housekeeping Department",
      "Sonesta Suites Scottsdale- F&B Department",
      "Sonesta Suites Scottsdale- Facilities Engineering",
    ],
  },
  {
    hotelCode: "1064",
    fieldglassTag: "fg_1064",
    companyId: 121595,
    propertyName: "Sonesta Irvine John Wayne Airport",
    companyName: "Sonesta Irvine John Wayne Airport",
    brand: "Sonesta Hotel",
    state: "CA",
    locations: ["Sonesta Irvine", "Sonesta Irvine John Wayne Airport"],
  },
  {
    hotelCode: "1106",
    fieldglassTag: "fg_1106",
    companyId: 34836,
    propertyName: "Sonesta Denver Downtown",
    companyName: "Sonesta Denver",
    brand: "Sonesta Hotel",
    state: "CO",
    locations: ["Sonesta Denver", "Sonesta Denver Downtown"],
  },
  {
    hotelCode: "1124",
    fieldglassTag: "fg_1124",
    companyId: 119495,
    propertyName: "The Royal Sonesta Chicago River North",
    companyName: "The Royal Sonesta Chicago River North",
    brand: "Royal Sonesta",
    state: "IL",
    locations: ["The Royal Sonesta Chicago River North"],
  },
  {
    hotelCode: "1232",
    fieldglassTag: "fg_1232",
    companyId: 122330,
    propertyName: "Sonesta Simply Suites Boston Burlington",
    companyName: "Sonesta Simply Suites Boston Burlington",
    brand: "Sonesta Simply Suites",
    state: "MA",
    locations: ["Sonesta Simply Suites Boston Burlington"],
  },
  {
    hotelCode: "1283",
    fieldglassTag: "fg_1283",
    companyId: 123048,
    propertyName: "Sonesta Simply Suites Falls Church",
    companyName: "Sonesta Simply Suites Falls Church",
    brand: "Sonesta Simply Suites",
    state: "VA",
    locations: ["Sonesta Simply Suites Falls Church"],
  },
  {
    hotelCode: "1307",
    fieldglassTag: "fg_1307",
    companyId: 115262,
    propertyName: "Sonesta The Nautilus Hotel Miami Beach",
    companyName: "Sonesta The Nautilus Hotel Miami Beach",
    brand: "Sonesta Hotel",
    state: "FL",
    locations: ["The Nautilus Hotel", "Nautilus Miami Beach"],
  },
];

/**
 * Resolve 4-digit Sonesta HotelCode from shift row (via fieldglass_site_name, company_id, location, or company_name).
 */
export function resolveHotelInfo(row = {}) {
  const rawFg = String(row.fieldglass_site_name || row.hotel_code || row.HotelCode || "").trim();
  const fgMatch = rawFg.match(/^(?:fg_)?(\d{4})$/i);
  if (fgMatch) {
    const code = fgMatch[1];
    const prop = SONESTA_ACTIVE_PROPERTIES.find((p) => p.hotelCode === code);
    return {
      hotelCode: code,
      propertyName: prop?.propertyName || String(row.company_name || row.location || ""),
      matchedBy: "fieldglass_tag",
    };
  }

  const companyId = Number(row.company_id || 0);
  if (companyId) {
    const byId = SONESTA_ACTIVE_PROPERTIES.find((p) => p.companyId === companyId);
    if (byId) {
      return {
        hotelCode: byId.hotelCode,
        propertyName: byId.propertyName,
        matchedBy: "company_id",
      };
    }
  }

  const locLower = String(row.location || "").trim().toLowerCase();
  const compLower = String(row.company_name || "").trim().toLowerCase();
  for (const prop of SONESTA_ACTIVE_PROPERTIES) {
    if (
      prop.companyName.toLowerCase() === compLower ||
      prop.propertyName.toLowerCase() === compLower ||
      prop.locations.some((l) => l.toLowerCase() === locLower)
    ) {
      return {
        hotelCode: prop.hotelCode,
        propertyName: prop.propertyName,
        matchedBy: "location_exact",
      };
    }
  }

  // Substring match fallback
  const combined = `${compLower} ${locLower}`;
  if (combined.includes("chase park")) return { hotelCode: "1042", propertyName: "The Royal Sonesta Chase Park Plaza", matchedBy: "keyword" };
  if (combined.includes("scottsdale") || combined.includes("gainey")) return { hotelCode: "1061", propertyName: "Sonesta Suites Scottsdale Gainey Ranch", matchedBy: "keyword" };
  if (combined.includes("falls church")) return { hotelCode: "1283", propertyName: "Sonesta Simply Suites Falls Church", matchedBy: "keyword" };
  if (combined.includes("orlando")) return { hotelCode: "1011", propertyName: "Sonesta ES Suites Orlando - International Drive", matchedBy: "keyword" };
  if (combined.includes("nautilus")) return { hotelCode: "1307", propertyName: "Sonesta The Nautilus Hotel Miami Beach", matchedBy: "keyword" };
  if (combined.includes("boston") && combined.includes("burlington")) return { hotelCode: "1232", propertyName: "Sonesta Simply Suites Boston Burlington", matchedBy: "keyword" };
  if (combined.includes("boston") || combined.includes("cambridge")) return { hotelCode: "1001", propertyName: "Royal Sonesta Boston", matchedBy: "keyword" };
  if (combined.includes("bee cave") || combined.includes("austin")) return { hotelCode: "1026", propertyName: "Sonesta Bee Cave Austin", matchedBy: "keyword" };
  if (combined.includes("denver")) return { hotelCode: "1106", propertyName: "Sonesta Denver Downtown", matchedBy: "keyword" };
  if (combined.includes("fort lauderdale")) return { hotelCode: "1027", propertyName: "Sonesta Fort Lauderdale Beach", matchedBy: "keyword" };
  if (combined.includes("irvine")) return { hotelCode: "1064", propertyName: "Sonesta Irvine John Wayne Airport", matchedBy: "keyword" };
  if (combined.includes("river north")) return { hotelCode: "1124", propertyName: "The Royal Sonesta Chicago River North", matchedBy: "keyword" };
  if (combined.includes("baltimore") || combined.includes("harbor court")) return { hotelCode: "1005", propertyName: "Royal Sonesta Harbor Court Baltimore", matchedBy: "keyword" };

  return {
    hotelCode: "",
    propertyName: String(row.company_name || row.location || "Unknown Property"),
    matchedBy: "unmapped",
  };
}

/**
 * Resolve 6-digit WorkRecords PositionCode from Instawork position name using IW_BL_WR.
 */
export function resolvePositionInfo(rawPosition = "", { includeSupplementary = false } = {}) {
  const clean = String(rawPosition || "").trim();
  const lower = clean.toLowerCase();
  if (!lower) {
    return {
      positionCode: "",
      instaworkPosition: "",
      beelinePosition: "",
      workRecordsJobName: "",
      isOfficialMapping: false,
      suggestedCode: "",
    };
  }

  const exact = IW_BL_WR_TABLE.find(
    (entry) => entry.instaworkPosition.toLowerCase() === lower
  );
  if (exact) {
    return {
      positionCode: exact.positionCode,
      instaworkPosition: exact.instaworkPosition,
      beelinePosition: exact.beelinePosition,
      workRecordsJobName: exact.workRecordsJobName,
      isOfficialMapping: true,
      suggestedCode: exact.positionCode,
    };
  }

  // Case-insensitive alias check for Laundry Attendant
  if (lower.includes("laundry")) {
    const laundry = IW_BL_WR_TABLE.find((e) => e.positionCode === "174955");
    return {
      positionCode: "174955",
      instaworkPosition: clean,
      beelinePosition: laundry.beelinePosition,
      workRecordsJobName: laundry.workRecordsJobName,
      isOfficialMapping: true,
      suggestedCode: "174955",
    };
  }

  const supp = SUPPLEMENTARY_POSITION_SUGGESTIONS[lower];
  if (supp) {
    return {
      positionCode: includeSupplementary ? supp.positionCode : "",
      instaworkPosition: clean,
      beelinePosition: supp.beelinePosition,
      workRecordsJobName: supp.workRecordsJobName,
      isOfficialMapping: false,
      suggestedCode: supp.positionCode,
    };
  }

  return {
    positionCode: "",
    instaworkPosition: clean,
    beelinePosition: "",
    workRecordsJobName: "",
    isOfficialMapping: false,
    suggestedCode: "",
  };
}

export function normalizeNumber(val) {
  if (val === null || val === undefined || val === "") return 0;
  const cleaned = String(val).replace(/[$,\s]/g, "");
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : 0;
}

export function round2(val) {
  const n = normalizeNumber(val);
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function toDateKey(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && val > 20000 && val < 90000) {
    const wholeDays = Math.floor(val);
    const utcMs = (wholeDays - 25569) * 86400 * 1000;
    const d = new Date(utcMs);
    return d.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  if (!s) return "";
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    return toDateKey(Number(s));
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (us) {
    const mm = us[1].padStart(2, "0");
    const dd = us[2].padStart(2, "0");
    const yyyy = us[3].length === 2 ? `20${us[3]}` : us[3];
    return `${yyyy}-${mm}-${dd}`;
  }
  return "";
}

export function toUsDate(dateKey) {
  const k = toDateKey(dateKey);
  if (!k) return "";
  const [y, m, d] = k.split("-");
  return `${m}/${d}/${y}`;
}

export function toCompactYmd(dateKey) {
  const k = toDateKey(dateKey);
  if (!k) return "";
  return k.replace(/-/g, "");
}

export function getRealTimeTodayKey(timeZone = CONFIG.driveTimeZone || "America/New_York", now = new Date()) {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
        .formatToParts(now)
        .map((p) => [p.type, p.value])
    );
    if (parts.year && parts.month && parts.day) {
      return `${parts.year}-${parts.month}-${parts.day}`;
    }
  } catch {
    // fallback below
  }
  return now.toISOString().slice(0, 10);
}

export function addDaysDateKey(dateKey, days) {
  const clean = toDateKey(dateKey);
  if (!clean) return "";
  const [y, m, d] = clean.split("-").map(Number);
  const targetUtc = new Date(Date.UTC(y, m - 1, d) + Number(days || 0) * 86400000);
  return targetUtc.toISOString().slice(0, 10);
}

/**
 * Compute the rolling 14-day window ending on `anchorDate` (inclusive: anchorDate - 13 days .. anchorDate).
 * For example, if anchorDate is 2026-12-11, startDate is 2026-11-28 and endDate is 2026-12-11 (14 calendar days).
 */
export function resolveRolling14DayWindow(anchorInput) {
  const endDate = toDateKey(anchorInput) || getRealTimeTodayKey();
  const startDate = addDaysDateKey(endDate, -13);
  const compactStamp = toCompactYmd(endDate);
  return {
    startDate,
    endDate,
    anchorDate: endDate,
    startDateUs: toUsDate(startDate),
    endDateUs: toUsDate(endDate),
    compactStamp,
    instaworkFileName: `SON_Labor-Instawork-${compactStamp}.csv`,
    workRecordsFileName: `SON_Labor-WorkRecords-${compactStamp}.csv`,
    workbookFileName: `SON_Labor-Workbook-${compactStamp}.xlsx`,
  };
}
