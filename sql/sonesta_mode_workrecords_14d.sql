-- =============================================================================
-- Mode Report: The Real VMS Billing (1a24f49cf791)
-- Queries configured via Finch Mode MCP:
--   1. SON_Labor-WorkRecords (14-Day Rolling CSV) -> query_token: 270ea2111d26
--   2. VMS Sonesta (Ritesh)                       -> query_token: 1ebc90a309a1
--   Data Source ID: 31358 (Redshift instawork-dw / instawork)
-- =============================================================================

WITH shift_level AS (

    -- -------------------------------------------------------------------------
    -- Branch 1: Completed shifts (payable regular / overtime hours)
    -- -------------------------------------------------------------------------
    SELECT
        CASE bc.id
            WHEN 120631 THEN '1001'
            WHEN 117631 THEN '1005'
            WHEN 114109 THEN '1011'
            WHEN 15806  THEN '1026'
            WHEN 112035 THEN '1027'
            WHEN 115806 THEN '1042'
            WHEN 117184 THEN '1061'
            WHEN 121595 THEN '1064'
            WHEN 34836  THEN '1106'
            WHEN 119495 THEN '1124'
            WHEN 122330 THEN '1232'
            WHEN 123048 THEN '1283'
            WHEN 115262 THEN '1307'
            ELSE CAST(bc.id AS VARCHAR)
        END                                                                 AS "HotelCode",
        pp.name                                                             AS position_name,
        CASE LOWER(TRIM(pp.name))
            WHEN 'dishwasher'                   THEN '110620'
            WHEN 'engineer'                     THEN '173230'
            WHEN 'maintenance technician'       THEN '173230'
            WHEN 'event server'                 THEN '117800'
            WHEN 'event setup and takedown'     THEN '117840'
            WHEN 'houseman'                     THEN '117840'
            WHEN 'food service worker'          THEN '105120'
            WHEN 'barista'                      THEN '105120'
            WHEN 'guest service representative' THEN '100230'
            WHEN 'hotel housekeeper'            THEN '100620'
            WHEN 'housekeeper - general'        THEN '100620'
            WHEN 'line cook'                    THEN '110450'
            WHEN 'security'                     THEN '100640'
            WHEN 'laundry attendant'            THEN '174955'
            WHEN 'bartender'                    THEN '100480'
            ELSE ''
        END                                                                 AS "PositionCode",
        DATE(date_trunc('day', convert_timezone(COALESCE(p.timezone, 'America/Los_Angeles'), sg.starts_at))) AS work_date,
        bs.id                                                               AS shift_id,
        bs.business_rate_usd                                                AS bill_rate,
        1.0 * SUM(pt.change_in_payable_regular_hours)                       AS reg_hrs,
        1.0 * SUM(pt.change_in_payable_overtime_hours)                      AS ot_hrs,
        FALSE                                                               AS is_cancellation_fee
    FROM iw_backend_db.backend_shift bs
    JOIN  iw_backend_db.backend_shiftgroup sg  ON sg.id  = bs.shift_group_id
    JOIN  iw_backend_db.backend_gigtemplate gt ON gt.id  = sg.gig_id
    JOIN  iw_backend_db.business b             ON b.id   = gt.business_id
    LEFT JOIN iw_backend_db.places_place p     ON p.id   = b.place_id
    JOIN  iw_backend_db.backend_company bc     ON bc.id  = gt.company_id
    JOIN  iw_backend_db.payment_transaction pt ON pt.shift_id = bs.id
    LEFT JOIN iw_backend_db.positions_position pp ON pp.id = gt.position_fk_id
    WHERE bc.id IN (120631, 117631, 114109, 15806, 112035, 115806, 117184, 121595, 34836, 119495, 122330, 123048, 115262)
      AND pt.worker_id    IS NULL
      AND bs.worker_id    IS NOT NULL
      AND bs.is_cancelled = FALSE
      AND bs.business_rate_usd  > 0
      AND bs.applicant_rate_usd > 0
      AND DATE(date_trunc('day', convert_timezone(COALESCE(p.timezone, 'America/Los_Angeles'), sg.starts_at)))
          BETWEEN '{{start_date}}'::DATE AND '{{end_date}}'::DATE
    GROUP BY "HotelCode", pp.name, "PositionCode", work_date, bs.id, bs.business_rate_usd
    HAVING SUM(pt.change_in_payable_regular_hours) > 0 OR SUM(pt.change_in_payable_overtime_hours) > 0

    UNION ALL

    -- -------------------------------------------------------------------------
    -- Branch 2: Late cancellations (cancelled within 24 hrs of shift start)
    -- Flat 4-hour cancellation fee at the business bill rate.
    -- -------------------------------------------------------------------------
    SELECT
        CASE bc.id
            WHEN 120631 THEN '1001'
            WHEN 117631 THEN '1005'
            WHEN 114109 THEN '1011'
            WHEN 15806  THEN '1026'
            WHEN 112035 THEN '1027'
            WHEN 115806 THEN '1042'
            WHEN 117184 THEN '1061'
            WHEN 121595 THEN '1064'
            WHEN 34836  THEN '1106'
            WHEN 119495 THEN '1124'
            WHEN 122330 THEN '1232'
            WHEN 123048 THEN '1283'
            WHEN 115262 THEN '1307'
            ELSE CAST(bc.id AS VARCHAR)
        END                                                                 AS "HotelCode",
        pp.name                                                             AS position_name,
        CASE LOWER(TRIM(pp.name))
            WHEN 'dishwasher'                   THEN '110620'
            WHEN 'engineer'                     THEN '173230'
            WHEN 'maintenance technician'       THEN '173230'
            WHEN 'event server'                 THEN '117800'
            WHEN 'event setup and takedown'     THEN '117840'
            WHEN 'houseman'                     THEN '117840'
            WHEN 'food service worker'          THEN '105120'
            WHEN 'barista'                      THEN '105120'
            WHEN 'guest service representative' THEN '100230'
            WHEN 'hotel housekeeper'            THEN '100620'
            WHEN 'housekeeper - general'        THEN '100620'
            WHEN 'line cook'                    THEN '110450'
            WHEN 'security'                     THEN '100640'
            WHEN 'laundry attendant'            THEN '174955'
            WHEN 'bartender'                    THEN '100480'
            ELSE ''
        END                                                                 AS "PositionCode",
        DATE(date_trunc('day', convert_timezone(COALESCE(p.timezone, 'America/Los_Angeles'), sg.starts_at))) AS work_date,
        bs.id                                                               AS shift_id,
        bs.business_rate_usd                                                AS bill_rate,
        4.0                                                                 AS reg_hrs,
        0.0                                                                 AS ot_hrs,
        TRUE                                                                AS is_cancellation_fee
    FROM iw_backend_db.backend_shift bs
    JOIN  iw_backend_db.backend_shiftgroup sg  ON sg.id  = bs.shift_group_id
    JOIN  iw_backend_db.backend_gigtemplate gt ON gt.id  = sg.gig_id
    JOIN  iw_backend_db.business b             ON b.id   = gt.business_id
    LEFT JOIN iw_backend_db.places_place p     ON p.id   = b.place_id
    JOIN  iw_backend_db.backend_company bc     ON bc.id  = gt.company_id
    LEFT JOIN iw_backend_db.positions_position pp ON pp.id = gt.position_fk_id
    WHERE bc.id IN (120631, 117631, 114109, 15806, 112035, 115806, 117184, 121595, 34836, 119495, 122330, 123048, 115262)
      AND bs.worker_id       IS NOT NULL
      AND bs.is_cancelled    = TRUE
      AND bs.business_cancelled_at IS NOT NULL
      AND bs.business_rate_usd  > 0
      AND bs.applicant_rate_usd > 0
      AND datediff(
            'hour',
            convert_timezone(COALESCE(p.timezone, 'America/Los_Angeles'), bs.business_cancelled_at),
            convert_timezone(COALESCE(p.timezone, 'America/Los_Angeles'), sg.starts_at)
          ) BETWEEN 0 AND 24
      AND DATE(date_trunc('day', convert_timezone(COALESCE(p.timezone, 'America/Los_Angeles'), sg.starts_at)))
          BETWEEN '{{start_date}}'::DATE AND '{{end_date}}'::DATE
)

SELECT
    "HotelCode",
    ''                                                                      AS "HotelDes",
    "PositionCode",
    ''                                                                      AS "PositionDes",
    ROUND(SUM(reg_hrs),                             2)                      AS "Hours",
    ROUND(SUM(ot_hrs),                              2)                      AS "OTHours",
    ROUND(SUM(reg_hrs * bill_rate),                 2)                      AS "RegHrsBill",
    ROUND(SUM(ot_hrs  * bill_rate * 1.5),           2)                      AS "OTHrsBill",
    ROUND(
        SUM(reg_hrs * bill_rate) + SUM(ot_hrs * bill_rate * 1.5),
        2
    )                                                                       AS "TotalHrsBill",
    TO_CHAR(work_date, 'MM/DD/YYYY')                                        AS "WorkDate",
    'Instawork'                                                             AS "VendorID"
FROM shift_level
WHERE "PositionCode" <> ''
GROUP BY "HotelCode", "PositionCode", work_date
ORDER BY work_date ASC, "HotelCode" ASC, "PositionCode" ASC

{% form %}
start_date:
    type: date
    default: {{ 'now' | date: '%s' | minus: 1123200 | date: '%Y-%m-%d' }}
end_date:
    type: date
    default: {{ 'now' | date: '%Y-%m-%d' }}
{% endform %}
