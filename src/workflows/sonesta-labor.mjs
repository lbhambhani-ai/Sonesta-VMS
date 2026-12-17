import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CACHE_DIR,
  CONFIG,
  IW_BL_WR_TABLE,
  SONESTA_ACTIVE_PROPERTIES,
  WORKBOOKS_OUT_DIR,
  WORKRECORDS_CSV_COLUMNS,
  WORKRECORDS_OUT_DIR,
  normalizeNumber,
  resolveHotelInfo,
  resolvePositionInfo,
  resolveRolling14DayWindow,
  round2,
  toCompactYmd,
  toDateKey,
  toUsDate,
} from "../config.mjs";
import { buildXlsxBuffer } from "../clients/drive.mjs";
import { fetchWorkRecordsFolderListing } from "../clients/files-com.mjs";
import { fetchSonestaShiftRows, serializeCsvMatrix } from "../clients/mode.mjs";
import { writeTabsBatch } from "../clients/sheets.mjs";

const LOCAL_SHEETS_CACHE_FILE = resolve(CACHE_DIR, "local_sheets_state.json");

export function loadLocalSheetsCache() {
  if (!existsSync(LOCAL_SHEETS_CACHE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(LOCAL_SHEETS_CACHE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function saveLocalSheetsCache(payload) {
  try {
    writeFileSync(LOCAL_SHEETS_CACHE_FILE, JSON.stringify(payload, null, 2), "utf8");
  } catch {
    // ignore
  }
}

/**
 * Compute per-shift Regular & Overtime Hours and Billing according to Confluence Step 4:
 * - Regular Hours = total_regular_hours_worked
 * - Overtime Hours = total_overtime_hours_worked
 * - When Overtime Hours == 0:
 *     RegHrsBill = total_paid (if > 0) else Regular Hours * Partner Rate
 *     OTHrsBill = 0
 * - When Overtime Hours > 0:
 *     RegHrsBill = Regular Hours * Partner Rate
 *     OTHrsBill = Overtime Hours * Partner Rate * 1.5
 *   (If total_paid > 0 and RegHrsBill + OTHrsBill differs slightly from total_paid due to rounding,
 *    each shift's rate-based RegHrsBill and OTHrsBill is computed per shift before summing across pros/rates.)
 */
export function computeShiftBilling(shiftRow) {
  const regHours = round2(shiftRow.total_regular_hours_worked ?? shiftRow.regular_hours ?? shiftRow.hours ?? 0);
  const otHours = round2(shiftRow.total_overtime_hours_worked ?? shiftRow.overtime_hours ?? shiftRow.othours ?? 0);
  const partnerRate = round2(shiftRow.partner_rate ?? 0);
  const totalPaid = round2(shiftRow.total_paid ?? shiftRow.totalhrsbill ?? 0);

  let regBill = 0;
  let otBill = 0;

  if (otHours > 0) {
    regBill = round2(regHours * partnerRate);
    otBill = round2(otHours * partnerRate * 1.5);
  } else {
    regBill = totalPaid > 0 ? totalPaid : round2(regHours * partnerRate);
    otBill = 0;
  }

  const totalBill = round2(regBill + otBill);

  // Unrounded values are summed per (HotelCode, PositionCode, WorkDate) and rounded once,
  // matching ROUND(SUM(hours * rate), 2) in Mode query 270ea2111d26.
  const rawRegHours = Number(shiftRow.total_regular_hours_worked ?? shiftRow.regular_hours ?? shiftRow.hours ?? 0);
  const rawOtHours = Number(shiftRow.total_overtime_hours_worked ?? shiftRow.overtime_hours ?? shiftRow.othours ?? 0);
  const rawRate = Number(shiftRow.partner_rate ?? 0);
  return {
    regHours,
    otHours,
    partnerRate,
    totalPaid,
    regBill,
    otBill,
    totalBill,
    rawRegHours,
    rawOtHours,
    rawRegBill: rawRegHours * rawRate,
    rawOtBill: rawOtHours * rawRate * 1.5,
  };
}

/**
 * Run the full Sonesta Daily Labor Consolidation workflow (Confluence Steps 1–7, stopping at Ready File stage).
 */
export async function runSonestaLaborWorkflow({
  startDate = "",
  endDate = "",
  referenceDate = "",
  workDateFormat = "MM/DD/YYYY", // "MM/DD/YYYY" (WorkRecords standard) or "YYYY-MM-DD"
  includeSupplementaryPositions = false,
  refreshMode = false,
  writeToSheet = true,
} = {}) {
  const windowSpec = resolveRolling14DayWindow(endDate || referenceDate);
  const effectiveStart = toDateKey(startDate) || windowSpec.startDate;
  const effectiveEnd = toDateKey(endDate) || windowSpec.endDate;
  const compactStamp = toCompactYmd(effectiveEnd);

  const instaworkFileName = `SON_Labor-Instawork-${compactStamp}.csv`;
  const workRecordsFileName = `SON_Labor-WorkRecords-${compactStamp}.csv`;
  const workbookFileName = `SON_Labor-Workbook-${compactStamp}.xlsx`;
  const toBeCheckedFileName = `to_be_checked_sonesta_${compactStamp}.xlsx`;

  // 1. Fetch Mode / Redshift shift rows for [effectiveStart .. effectiveEnd] + Files.com WorkRecords listing
  const [modeData, ftpListing] = await Promise.all([
    fetchSonestaShiftRows({
      startDate: effectiveStart,
      endDate: effectiveEnd,
      refresh: refreshMode,
    }),
    fetchWorkRecordsFolderListing(),
  ]);

  const rawShifts = modeData.rows || [];
  const enrichedShifts = [];
  const exceptions = [];
  const consolidatedGroups = new Map();

  for (const row of rawShifts) {
    const workDateIso = toDateKey(row.work_date || row.date_of_shift_start || row.work_date_mdy || row.workdate);
    if (!workDateIso) continue;
    const workDateUs = toUsDate(workDateIso);
    const formattedWorkDate = workDateFormat === "YYYY-MM-DD" ? workDateIso : workDateUs;

    const hotelInfo = resolveHotelInfo(row);
    const posInfo = resolvePositionInfo(row.position, {
      includeSupplementary: includeSupplementaryPositions,
    });
    const billing = computeShiftBilling(row);

    // Skip blank or 0-hour & 0-bill shifts
    if (billing.regHours <= 0 && billing.otHours <= 0 && billing.totalBill <= 0) {
      continue;
    }

    const shiftRecord = {
      shiftId: String(row.shift || row.shift_id || ""),
      workDateIso,
      workDateUs,
      formattedWorkDate,
      companyId: String(row.company_id || ""),
      companyName: String(row.company_name || ""),
      location: String(row.location || ""),
      hotelCode: hotelInfo.hotelCode,
      propertyName: hotelInfo.propertyName,
      hotelMatchedBy: hotelInfo.matchedBy,
      instaworkPosition: String(row.position || ""),
      beelinePosition: posInfo.beelinePosition,
      positionCode: posInfo.positionCode,
      workRecordsJobName: posInfo.workRecordsJobName,
      isOfficialMapping: posInfo.isOfficialMapping,
      suggestedPositionCode: posInfo.suggestedCode,
      workerId: String(row.worker_id || ""),
      workerName: String(row.full_name || ""),
      shiftName: String(row.shift_name || ""),
      startTime: String(row.start_time || ""),
      endTime: String(row.end_time || ""),
      proRate: round2(row.pro_rate || 0),
      partnerRate: billing.partnerRate,
      regHours: billing.regHours,
      otHours: billing.otHours,
      regBill: billing.regBill,
      otBill: billing.otBill,
      totalBill: billing.totalBill,
      rawRegHours: billing.rawRegHours,
      rawOtHours: billing.rawOtHours,
      rawRegBill: billing.rawRegBill,
      rawOtBill: billing.rawOtBill,
      totalPaidRaw: billing.totalPaid,
      state: String(row.state || ""),
    };

    enrichedShifts.push(shiftRecord);

    if (!shiftRecord.hotelCode || !shiftRecord.positionCode) {
      const reason = !shiftRecord.hotelCode && !shiftRecord.positionCode
        ? "Missing HotelCode & PositionCode mapping"
        : !shiftRecord.hotelCode
          ? `Unmapped HotelCode for company "${shiftRecord.companyName}" / location "${shiftRecord.location}"`
          : `Position "${shiftRecord.instaworkPosition}" not in official IW_BL_WR table${shiftRecord.suggestedPositionCode ? ` (WorkRecords extract suggests ${shiftRecord.suggestedPositionCode} · ${shiftRecord.workRecordsJobName})` : ""}`;
      exceptions.push({
        ...shiftRecord,
        exceptionReason: reason,
      });
      continue;
    }

    // Group by (HotelCode, PositionCode, WorkDateIso) per Confluence Step 4:
    // "If there are multiple entries with the same Location, Position, and Shift Start Date,
    //  consolidate them into one row regardless of shift timings or the number of Pros."
    const groupKey = `${shiftRecord.hotelCode}|${shiftRecord.positionCode}|${shiftRecord.workDateIso}`;
    if (!consolidatedGroups.has(groupKey)) {
      consolidatedGroups.set(groupKey, {
        hotelCode: shiftRecord.hotelCode,
        propertyName: shiftRecord.propertyName,
        positionCode: shiftRecord.positionCode,
        instaworkPositions: new Set(),
        beelinePositions: new Set(),
        workRecordsJobName: shiftRecord.workRecordsJobName,
        workDateIso: shiftRecord.workDateIso,
        workDateUs: shiftRecord.workDateUs,
        formattedWorkDate: shiftRecord.formattedWorkDate,
        hours: 0,
        otHours: 0,
        regHrsBill: 0,
        otHrsBill: 0,
        totalHrsBill: 0,
        shiftCount: 0,
        workerIds: new Set(),
        workerNames: new Set(),
        partnerRates: new Set(),
        locations: new Set(),
      });
    }

    const grp = consolidatedGroups.get(groupKey);
    // Per Confluence SOP Step 5: sum regular hours, overtime hours, and per-shift billing
    // (total_paid when no OT exists; Regular Hours * Partner Rate + OT Hours * Partner Rate * 1.5 when OT > 0)
    grp.rawHours = (grp.rawHours || 0) + shiftRecord.rawRegHours;
    grp.rawOtHours = (grp.rawOtHours || 0) + shiftRecord.rawOtHours;
    grp.hours = round2(grp.rawHours);
    grp.otHours = round2(grp.rawOtHours);
    grp.regHrsBill = round2(grp.regHrsBill + shiftRecord.regBill);
    grp.otHrsBill = round2(grp.otHrsBill + shiftRecord.otBill);
    grp.totalHrsBill = round2(grp.regHrsBill + grp.otHrsBill);
    grp.shiftCount += 1;
    if (shiftRecord.instaworkPosition) grp.instaworkPositions.add(shiftRecord.instaworkPosition);
    if (shiftRecord.beelinePosition) grp.beelinePositions.add(shiftRecord.beelinePosition);
    if (shiftRecord.workerId) grp.workerIds.add(shiftRecord.workerId);
    if (shiftRecord.workerName) grp.workerNames.add(shiftRecord.workerName);
    if (shiftRecord.partnerRate) grp.partnerRates.add(`$${shiftRecord.partnerRate.toFixed(2)}`);
    if (shiftRecord.location) grp.locations.add(shiftRecord.location);
  }

  // Sort consolidated rows by HotelCode, then PositionCode, then WorkDate (matching WorkRecords upload template)
  const consolidatedList = Array.from(consolidatedGroups.values()).sort((a, b) => {
    if (a.hotelCode !== b.hotelCode) return a.hotelCode.localeCompare(b.hotelCode);
    if (a.positionCode !== b.positionCode) return a.positionCode.localeCompare(b.positionCode);
    return a.workDateIso.localeCompare(b.workDateIso);
  });

  // Exact 11-column WorkRecords CSV matrix (HotelDes & PositionDes intentionally blank)
  const csvMatrix = [
    WORKRECORDS_CSV_COLUMNS,
    ...consolidatedList.map((c) => [
      c.hotelCode,
      "", // HotelDes left blank per Confluence SOP
      c.positionCode,
      "", // PositionDes left blank per Confluence SOP
      c.hours,
      c.otHours,
      c.regHrsBill,
      c.otHrsBill,
      c.totalHrsBill,
      c.formattedWorkDate,
      "Instawork",
    ]),
  ];

  const csvText = serializeCsvMatrix(csvMatrix) + "\n";
  const instaworkCsvPath = resolve(WORKRECORDS_OUT_DIR, instaworkFileName);
  const workRecordsCsvPath = resolve(WORKRECORDS_OUT_DIR, workRecordsFileName);
  writeFileSync(instaworkCsvPath, csvText, "utf8");
  writeFileSync(workRecordsCsvPath, csvText, "utf8");

  // Build Audit Consolidated Matrix (with Property Name, Position Names, Shift/Pro counts, Partner Rates)
  const auditConsolidatedMatrix = [
    [
      "HotelCode",
      "Property_Name",
      "PositionCode",
      "Instawork_Position",
      "Beeline_Position",
      "Hours",
      "OTHours",
      "RegHrsBill",
      "OTHrsBill",
      "TotalHrsBill",
      "WorkDate",
      "WorkDate_ISO",
      "VendorID",
      "Consolidated_Shifts",
      "Distinct_Pros",
      "Partner_Rates",
      "Sub_Locations",
      "Pro_Names",
    ],
    ...consolidatedList.map((c) => [
      c.hotelCode,
      c.propertyName,
      c.positionCode,
      Array.from(c.instaworkPositions).join(" / "),
      Array.from(c.beelinePositions).join(" / "),
      c.hours,
      c.otHours,
      c.regHrsBill,
      c.otHrsBill,
      c.totalHrsBill,
      c.workDateUs,
      c.workDateIso,
      "Instawork",
      c.shiftCount,
      c.workerIds.size || c.shiftCount,
      Array.from(c.partnerRates).join(", "),
      Array.from(c.locations).join(" · "),
      Array.from(c.workerNames).join(", "),
    ]),
  ];

  // Build Raw Mode Shifts Matrix
  const rawShiftsMatrix = [
    [
      "WorkDate_ISO",
      "WorkDate_US",
      "HotelCode",
      "Property_Name",
      "Company_ID",
      "Location",
      "PositionCode",
      "Instawork_Position",
      "Beeline_Position",
      "Shift_ID",
      "Worker_ID",
      "Pro_Name",
      "Partner_Rate",
      "Pro_Rate",
      "Regular_Hours",
      "Overtime_Hours",
      "RegHrsBill",
      "OTHrsBill",
      "TotalHrsBill",
      "Raw_Total_Paid",
      "Start_Time",
      "End_Time",
      "State",
      "Mapping_Status",
    ],
    ...enrichedShifts.map((s) => [
      s.workDateIso,
      s.workDateUs,
      s.hotelCode || "UNMAPPED",
      s.propertyName,
      s.companyId,
      s.location,
      s.positionCode || "UNMAPPED",
      s.instaworkPosition,
      s.beelinePosition,
      s.shiftId,
      s.workerId,
      s.workerName,
      s.partnerRate,
      s.proRate,
      s.regHours,
      s.otHours,
      s.regBill,
      s.otBill,
      s.totalBill,
      s.totalPaidRaw,
      s.startTime,
      s.endTime,
      s.state,
      s.hotelCode && s.positionCode ? "MAPPED_OK" : "TO_BE_CHECKED",
    ]),
  ];

  // Build Active Properties Tab Matrix
  const activePropertiesMatrix = [
    [
      "HotelCode",
      "Fieldglass_Tag",
      "Company_ID",
      "Property_Name",
      "Instawork_Company_Name",
      "Brand",
      "State",
      "Sub_Locations",
    ],
    ...SONESTA_ACTIVE_PROPERTIES.map((p) => [
      p.hotelCode,
      p.fieldglassTag,
      p.companyId,
      p.propertyName,
      p.companyName,
      p.brand,
      p.state,
      p.locations.join(" | "),
    ]),
  ];

  // Build IW_BL_WR Mapping Tab Matrix
  const iwBlWrMatrix = [
    ["Beeline Position", "Instawork Position", "Work Records ID", "WorkRecords Job Name"],
    ...IW_BL_WR_TABLE.map((m) => [
      m.beelinePosition,
      m.instaworkPosition,
      m.positionCode,
      m.workRecordsJobName,
    ]),
  ];

  // Build Exceptions / To Be Checked Matrix
  const exceptionsMatrix = [
    [
      "WorkDate_US",
      "HotelCode",
      "Property_Name",
      "Location",
      "Instawork_Position",
      "Suggested_WorkRecords_ID",
      "Suggested_Job_Name",
      "Regular_Hours",
      "Overtime_Hours",
      "Total_Bill",
      "Pro_Name",
      "Shift_ID",
      "Reason",
    ],
    ...exceptions.map((ex) => [
      ex.workDateUs,
      ex.hotelCode || "MISSING",
      ex.propertyName,
      ex.location,
      ex.instaworkPosition,
      ex.suggestedPositionCode || "",
      ex.workRecordsJobName || "",
      ex.regHours,
      ex.otHours,
      ex.totalBill,
      ex.workerName,
      ex.shiftId,
      ex.exceptionReason,
    ]),
  ];

  // Build Property Breakdown Summary Matrix (for Sonesta Breakdown sheet)
  const byPropertyMap = new Map();
  for (const c of consolidatedList) {
    if (!byPropertyMap.has(c.hotelCode)) {
      byPropertyMap.set(c.hotelCode, {
        hotelCode: c.hotelCode,
        propertyName: c.propertyName,
        consolidatedRows: 0,
        shiftCount: 0,
        regHours: 0,
        otHours: 0,
        regBill: 0,
        otBill: 0,
        totalBill: 0,
        positions: new Set(),
        dates: new Set(),
      });
    }
    const p = byPropertyMap.get(c.hotelCode);
    p.consolidatedRows += 1;
    p.shiftCount += c.shiftCount;
    p.regHours = round2(p.regHours + c.hours);
    p.otHours = round2(p.otHours + c.otHours);
    p.regBill = round2(p.regBill + c.regHrsBill);
    p.otBill = round2(p.otBill + c.otHrsBill);
    p.totalBill = round2(p.totalBill + c.totalHrsBill);
    for (const pos of c.instaworkPositions) p.positions.add(`${pos} (${c.positionCode})`);
    p.dates.add(c.workDateIso);
  }

  const propertyBreakdownMatrix = [
    [
      "HotelCode",
      "Property_Name",
      "Active_Days_in_Window",
      "Consolidated_CSV_Rows",
      "Individual_Shifts",
      "Regular_Hours",
      "Overtime_Hours",
      "RegHrsBill_USD",
      "OTHrsBill_USD",
      "TotalHrsBill_USD",
      "Mapped_Positions",
    ],
    ...Array.from(byPropertyMap.values()).map((p) => [
      p.hotelCode,
      p.propertyName,
      p.dates.size,
      p.consolidatedRows,
      p.shiftCount,
      p.regHours,
      p.otHours,
      p.regBill,
      p.otBill,
      p.totalBill,
      Array.from(p.positions).join(", "),
    ]),
  ];

  // Build Files.com WorkRecords FTP Listing Matrix
  const ftpItems = [
    ...(ftpListing.workRecordsItems || []).map((i) => ({ ...i, folder: "/CustomerData/SON/WorkRecords" })),
    ...(ftpListing.holdItems || []).map((i) => ({ ...i, folder: "/CustomerData/SON/WorkRecords/HOLD" })),
  ];
  const ftpListingMatrix = [
    ["Folder_Path", "File_Name", "Type", "Size_Bytes", "Last_Modified_UTC"],
    ...ftpItems.map((item) => [
      item.folder,
      item.name,
      item.type,
      item.size,
      item.mtime,
    ]),
  ];

  // Save multi-tab Excel workbook locally
  const workbookSheets = [
    { name: compactStamp, rows: csvMatrix },
    { name: "Audit_Consolidated", rows: auditConsolidatedMatrix },
    { name: "Property_Breakdown", rows: propertyBreakdownMatrix },
    { name: "Raw_Mode_Shifts", rows: rawShiftsMatrix },
    { name: "Active Properties", rows: activePropertiesMatrix },
    { name: "IW_BL_WR", rows: iwBlWrMatrix },
    { name: "To_Be_Checked", rows: exceptionsMatrix },
    { name: "WorkRecords_FTP", rows: ftpListingMatrix },
  ];

  const workbookBuf = buildXlsxBuffer(workbookSheets);
  const workbookXlsxPath = resolve(WORKBOOKS_OUT_DIR, workbookFileName);
  writeFileSync(workbookXlsxPath, workbookBuf);

  let toBeCheckedXlsxPath = null;
  if (exceptions.length > 0) {
    const checkBuf = buildXlsxBuffer([{ name: "To_Be_Checked", rows: exceptionsMatrix }]);
    toBeCheckedXlsxPath = resolve(WORKRECORDS_OUT_DIR, toBeCheckedFileName);
    writeFileSync(toBeCheckedXlsxPath, checkBuf);
  }

  // Save local sheets state so the in-app Sheet Viewer always has instant access to all tabs
  const localSheetsState = {
    updatedAt: new Date().toISOString(),
    compactStamp,
    startDate: effectiveStart,
    endDate: effectiveEnd,
    workbooks: {
      labor: {
        sheetId: CONFIG.laborSheetId,
        confluenceSheetId: CONFIG.confluenceLaborSheetId,
        title: "SON_Labor-Instawork",
        tabs: [
          { title: compactStamp, rows: csvMatrix },
          { title: "Active Properties", rows: activePropertiesMatrix },
          { title: "IW_BL_WR", rows: iwBlWrMatrix },
          { title: "Audit_Consolidated", rows: auditConsolidatedMatrix },
          { title: "Raw_Mode_Shifts", rows: rawShiftsMatrix },
          { title: "To_Be_Checked", rows: exceptionsMatrix },
        ],
      },
      breakdown: {
        sheetId: CONFIG.breakdownSheetId,
        confluenceSheetId: CONFIG.confluenceBreakdownSheetId,
        title: "Sonesta Breakdown",
        tabs: [
          { title: "Property_Breakdown", rows: propertyBreakdownMatrix },
          { title: compactStamp, rows: csvMatrix },
          { title: "Audit_Consolidated", rows: auditConsolidatedMatrix },
          { title: "WorkRecords_FTP", rows: ftpListingMatrix },
        ],
      },
    },
  };
  saveLocalSheetsCache(localSheetsState);

  // Compute summary metrics for the 03 Ledger view
  const totalRegHours = round2(consolidatedList.reduce((acc, r) => acc + r.hours, 0));
  const totalOtHours = round2(consolidatedList.reduce((acc, r) => acc + r.otHours, 0));
  const totalRegBill = round2(consolidatedList.reduce((acc, r) => acc + r.regHrsBill, 0));
  const totalOtBill = round2(consolidatedList.reduce((acc, r) => acc + r.otHrsBill, 0));
  const totalBill = round2(consolidatedList.reduce((acc, r) => acc + r.totalHrsBill, 0));
  const distinctHotels = new Set(consolidatedList.map((r) => r.hotelCode)).size;
  const distinctPositions = new Set(consolidatedList.map((r) => r.positionCode)).size;
  const multiRateConsolidatedCount = consolidatedList.filter((r) => r.partnerRates.size > 1).length;
  const multiShiftConsolidatedCount = consolidatedList.filter((r) => r.shiftCount > 1).length;

  const summaryCounts = {
    startDate: effectiveStart,
    endDate: effectiveEnd,
    compactStamp,
    rawShiftCount: enrichedShifts.length,
    mappedShiftCount: enrichedShifts.length - exceptions.length,
    consolidatedRowCount: consolidatedList.length,
    exceptionCount: exceptions.length,
    distinctHotels,
    distinctPositions,
    multiShiftConsolidatedCount,
    multiRateConsolidatedCount,
    totalRegHours,
    totalOtHours,
    totalHours: round2(totalRegHours + totalOtHours),
    totalRegBill,
    totalOtBill,
    totalBill,
    ftpHoldCount: (ftpListing.holdItems || []).length,
    ftpWorkRecordsCount: (ftpListing.workRecordsItems || []).length,
    dataSource: modeData.source,
    modeRunToken: modeData.runToken,
  };

  const syncToSheet = async () => {
    const syncResults = { laborSynced: false, breakdownSynced: false, urls: [] };
    try {
      await writeTabsBatch(
        CONFIG.laborSheetId,
        localSheetsState.workbooks.labor.tabs.map((t) => ({
          title: t.title,
          values: t.rows,
          valueInputOption: t.title === compactStamp ? "RAW" : "USER_ENTERED",
        })),
        { removeDefaultSheet1: true }
      );
      syncResults.laborSynced = true;
      syncResults.urls.push(`https://docs.google.com/spreadsheets/d/${CONFIG.laborSheetId}/edit`);
    } catch (err) {
      syncResults.laborError = err.message;
    }

    try {
      await writeTabsBatch(
        CONFIG.breakdownSheetId,
        localSheetsState.workbooks.breakdown.tabs.map((t) => ({
          title: t.title,
          values: t.rows,
          valueInputOption: t.title === compactStamp ? "RAW" : "USER_ENTERED",
        })),
        { removeDefaultSheet1: true }
      );
      syncResults.breakdownSynced = true;
      syncResults.urls.push(`https://docs.google.com/spreadsheets/d/${CONFIG.breakdownSheetId}/edit`);
    } catch (err) {
      syncResults.breakdownError = err.message;
    }

    // Also attempt syncing to Confluence Sheet IDs if shared with service account
    for (const extId of [CONFIG.confluenceLaborSheetId, CONFIG.confluenceBreakdownSheetId]) {
      if (!extId || extId === CONFIG.laborSheetId || extId === CONFIG.breakdownSheetId) continue;
      try {
        await writeTabsBatch(
          extId,
          [{ title: compactStamp, values: csvMatrix, valueInputOption: "RAW" }],
          { removeDefaultSheet1: false }
        );
      } catch {
        // Ignore 403 on external sheet until user shares it with service account
      }
    }

    return syncResults;
  };

  if (writeToSheet) {
    await syncToSheet().catch(() => {});
  }

  return {
    ok: true,
    startDate: effectiveStart,
    endDate: effectiveEnd,
    compactStamp,
    instaworkFileName,
    instaworkCsvPath,
    workRecordsFileName,
    workRecordsCsvPath,
    workbookFileName,
    workbookXlsxPath,
    toBeCheckedFileName,
    toBeCheckedXlsxPath,
    summaryCounts,
    consolidatedList: consolidatedList.map((c) => ({
      hotelCode: c.hotelCode,
      propertyName: c.propertyName,
      positionCode: c.positionCode,
      instaworkPosition: Array.from(c.instaworkPositions).join(" / "),
      beelinePosition: Array.from(c.beelinePositions).join(" / "),
      hours: c.hours,
      otHours: c.otHours,
      regHrsBill: c.regHrsBill,
      otHrsBill: c.otHrsBill,
      totalHrsBill: c.totalHrsBill,
      workDate: c.formattedWorkDate,
      workDateIso: c.workDateIso,
      vendorId: "Instawork",
      shiftCount: c.shiftCount,
      proCount: c.workerIds.size || c.shiftCount,
      partnerRates: Array.from(c.partnerRates).join(", "),
      locations: Array.from(c.locations).join(" · "),
    })),
    exceptions,
    ftpListing,
    syncToSheet,
  };
}
