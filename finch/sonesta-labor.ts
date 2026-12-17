/**
 * Finch SQL Tool + Runner Agent for Sonesta Daily Labor WorkRecords Studio.
 *
 * Replaces the retired Mode Analytics direct API (which returns HTTP 401/403)
 * so Replit and the daily 8:00 AM IST scheduler pull live Redshift shifts directly:
 *   POST https://finch.instawork.com/sonesta-labor-runner/run
 *   Authorization: Bearer $FINCH_AGENT_API_KEY
 *
 * SQL mirrors Mode report 1a24f49cf791 ("The REAL VMS Billing") / Main Chart (64cc7da5ded2),
 * filtered to enterprise_vmssonesta + all 13 Active Sonesta Properties.
 * Rows are packed with LISTAGG into chunks of 60 so the Finch /run response carries
 * every row inline.
 */
type FinchTarget = {
  key: string;
  tool: {
    name: string;
    description: string;
    cluster: string;
    database: string;
    sql: string;
    variables: Array<{ name: string; description: string; required: boolean }>;
    liveChecks?: { required: string[]; forbidden: string[] };
  };
  agent: {
    name: string;
    description: string;
    icon: string;
    model: string;
    extensions: string[];
    inputs: Array<{ name: string; default: string }>;
    toolInputs: Record<string, Record<string, string>>;
    prompt: string;
    structuredOutputSchema: Record<string, unknown>;
  };
};

// Wire format parsed by src/clients/finch.mjs (SONESTA_FINCH_COLUMNS); keep in sync.
export const OUTPUT_COLUMNS = [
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
] as const;

const packedLine = OUTPUT_COLUMNS.map(
  (c) => `REPLACE(REPLACE(REPLACE(COALESCE(CAST(${c} AS VARCHAR(2000)), ''), '|', '/'), CHR(10), ' '), CHR(13), ' ')`
).join(" || '|' ||\n    ");

export const SONESTA_LABOR_SQL = `WITH sonesta_companies AS (
  SELECT company_id, MAX(vms_tag) AS vms_tag
  FROM (
    SELECT ti.object_id AS company_id, tt.name AS vms_tag
    FROM iw_backend_db.taggit_taggeditem ti
    JOIN iw_backend_db.taggit_tag tt ON tt.id = ti.tag_id
    JOIN iw_backend_db.django_content_type ct ON ct.id = ti.content_type_id
    WHERE ct.model = 'company'
      AND tt.name = 'enterprise_vmssonesta'
    UNION ALL
    SELECT bc.id AS company_id, 'enterprise_vmssonesta' AS vms_tag
    FROM iw_backend_db.backend_company bc
    WHERE bc.id IN (120631, 117631, 114109, 15806, 112035, 115806, 117184, 121595, 34836, 119495, 122330, 123048, 115262)
  ) t
  GROUP BY company_id
),
fg_company AS (
  SELECT ti.object_id AS company_id, MAX(tt.name) AS fieldglass_tag
  FROM iw_backend_db.taggit_taggeditem ti
  JOIN iw_backend_db.taggit_tag tt ON tt.id = ti.tag_id
  JOIN iw_backend_db.django_content_type ct ON ct.id = ti.content_type_id
  WHERE ct.model = 'company'
    AND tt.name ILIKE 'fg_%'
  GROUP BY ti.object_id
),
base AS (
  SELECT
    bs.id AS shift_id,
    bs.worker_id,
    bs.resolved_starts_at,
    bs.actual_starts_at,
    bs.resolved_ends_at,
    bs.actual_ends_at,
    bs.business_rate_usd,
    bs.applicant_rate_usd,
    sg.starts_at,
    gt.name AS shift_name,
    gt.company_id,
    gt.position_fk_id,
    b.name AS location,
    COALESCE(p.timezone, 'America/Los_Angeles') AS timezone,
    p.state_code,
    sc.vms_tag
  FROM iw_backend_db.backend_shift bs
  JOIN iw_backend_db.backend_shiftgroup sg ON sg.id = bs.shift_group_id
  JOIN iw_backend_db.backend_gigtemplate gt ON gt.id = sg.gig_id
  JOIN sonesta_companies sc ON sc.company_id = gt.company_id
  LEFT JOIN iw_backend_db.business b ON b.id = gt.business_id
  LEFT JOIN iw_backend_db.places_place p ON p.id = b.place_id
  WHERE bs.worker_id IS NOT NULL
    AND bs.business_rate_usd > 0
    AND bs.applicant_rate_usd > 0
    AND sg.starts_at BETWEEN DATEADD(day, -2, CAST({start_date} AS DATE)) AND DATEADD(day, 3, CAST({end_date} AS DATE))
    AND CAST(CONVERT_TIMEZONE(COALESCE(p.timezone, 'America/Los_Angeles'), sg.starts_at) AS DATE)
        BETWEEN CAST({start_date} AS DATE) AND CAST({end_date} AS DATE)
    AND (bs.is_cancelled = FALSE
      OR DATEDIFF('hour', CONVERT_TIMEZONE('America/Los_Angeles', bs.business_cancelled_at), CONVERT_TIMEZONE('America/Los_Angeles', sg.starts_at)) <= 24)
),
pt_partner AS (
  SELECT
    pt.shift_id,
    COALESCE(1.0 * SUM(CASE WHEN pt.related_to = 0 THEN pt.total END) / 100, 0) AS total_paid,
    COALESCE(1.0 * SUM(pt.change_in_payable_regular_hours), 0) AS total_regular_hours_worked,
    COALESCE(1.0 * SUM(pt.change_in_payable_overtime_hours), 0) AS total_overtime_hours_worked
  FROM iw_backend_db.payment_transaction pt
  WHERE pt.worker_id IS NULL
    AND pt.shift_id IN (SELECT shift_id FROM base)
  GROUP BY pt.shift_id
),
enriched AS (
  SELECT
    b.vms_tag,
    fg.fieldglass_tag AS fieldglass_site_name,
    b.company_id,
    bc.name AS company_name,
    b.location,
    b.shift_name,
    up.name AS full_name,
    b.applicant_rate_usd AS pro_rate,
    TO_CHAR(CONVERT_TIMEZONE(b.timezone, b.starts_at), 'YYYY-MM-DD HH24:MI:SS') AS date_of_shift_start,
    TO_CHAR(CAST(CONVERT_TIMEZONE(b.timezone, b.starts_at) AS DATE), 'YYYY-MM-DD') AS work_date,
    ptp.total_paid,
    pp.name AS position,
    b.business_rate_usd AS partner_rate,
    b.shift_id AS shift,
    ptp.total_regular_hours_worked,
    ptp.total_overtime_hours_worked,
    b.worker_id,
    b.state_code AS state,
    TO_CHAR(CONVERT_TIMEZONE(b.timezone, COALESCE(b.resolved_starts_at, b.actual_starts_at)), 'YYYY-MM-DD HH24:MI:SS') AS start_time,
    TO_CHAR(CONVERT_TIMEZONE(b.timezone, COALESCE(b.resolved_ends_at, b.actual_ends_at)), 'YYYY-MM-DD HH24:MI:SS') AS end_time
  FROM base b
  JOIN pt_partner ptp ON ptp.shift_id = b.shift_id
  LEFT JOIN iw_backend_db.backend_userprofile up ON up.id = b.worker_id
  LEFT JOIN iw_backend_db.backend_company bc ON bc.id = b.company_id
  LEFT JOIN iw_backend_db.positions_position pp ON pp.id = b.position_fk_id
  LEFT JOIN fg_company fg ON fg.company_id = b.company_id
  WHERE COALESCE(ptp.total_regular_hours_worked, 0) > 0
     OR COALESCE(ptp.total_overtime_hours_worked, 0) > 0
     OR COALESCE(ptp.total_paid, 0) > 0
),
row_lines AS (
  SELECT
    ROW_NUMBER() OVER (ORDER BY work_date, company_id, position, shift) AS rn,
    COUNT(*) OVER () AS total_shift_count,
    ${packedLine} AS line
  FROM enriched
)
SELECT
  MAX(total_shift_count) AS total_rows,
  FLOOR((rn - 1) / 40) AS chunk_id,
  LISTAGG(line, '\\n') WITHIN GROUP (ORDER BY rn) AS payload
FROM row_lines
GROUP BY FLOOR((rn - 1) / 40)
ORDER BY chunk_id`;

const PROMPT = `You are the Sonesta Daily Labor WorkRecords data runner.
Inputs:
- start_date: {start_date}
- end_date: {end_date}

1. Call the SQL tool sonesta-labor-query passing start_date={start_date} and end_date={end_date} (use the actual date values like "2026-11-30", never literal "{start_date}") exactly once.
2. After the tool returns, reply ONLY with {"ok":true}. Do not repeat or summarize the rows in your text reply.`;

export default {
  key: "sonesta-labor",

  tool: {
    name: "sonesta-labor-query",
    description:
      "Sonesta VMS (enterprise_vmssonesta) completed shift, payable regular/overtime hours, and billing rows for any 14-day rolling or custom WorkRecords date period from Redshift instawork-dw.",
    cluster: "instawork-dw",
    database: "instawork",
    sql: SONESTA_LABOR_SQL,
    variables: [
      { name: "start_date", description: "Period start date inclusive (YYYY-MM-DD)", required: true },
      { name: "end_date", description: "Period end date inclusive (YYYY-MM-DD)", required: true },
    ],
    liveChecks: {
      required: [
        "enterprise_vmssonesta",
        "change_in_payable_regular_hours",
        "/ 40",
        "listagg",
      ],
      forbidden: [
        "pt.shift_starts_at between",
      ],
    },
  },

  agent: {
    name: "sonesta-labor-runner",
    description:
      "Executes the sonesta-labor-query Redshift SQL tool for any 14-day rolling or custom date range and returns raw Sonesta shift rows via action messages.",
    icon: "🏨",
    model: "gemini-flash-3.5",
    extensions: ["sonesta-labor-query"],
    inputs: [
      { name: "start_date", default: "2026-11-30" },
      { name: "end_date", default: "2026-12-13" },
    ],
    toolInputs: {},
    prompt: PROMPT,
    structuredOutputSchema: {},
  },
} satisfies FinchTarget;
