import { getRealTimeTodayKey, resolveRolling14DayWindow } from "./config.mjs";
import { uploadSonestaOutputsToDrive } from "./clients/drive.mjs";
import { launchFilesComBrowser } from "./clients/files-com.mjs";
import { runSonestaLaborWorkflow } from "./workflows/sonesta-labor.mjs";

const args = process.argv.slice(2);
const cmd = args[0] || "generate";
const anchorArg = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) || getRealTimeTodayKey();
const openBrowser = args.includes("--stage") || cmd === "stage" || cmd === "all";

(async () => {
  const win = resolveRolling14DayWindow(anchorArg);
  console.log(`[Sonesta CLI] Running 14-day rolling labor consolidation: ${win.startDate} -> ${win.endDate}`);
  const res = await runSonestaLaborWorkflow({
    startDate: win.startDate,
    endDate: win.endDate,
    referenceDate: win.anchorDate,
    writeToSheet: true,
  });

  console.log(`[Sonesta CLI] Summary:`, res.summaryCounts);
  console.log(`[Sonesta CLI] Ready CSV (Confluence naming): ${res.instaworkCsvPath}`);
  console.log(`[Sonesta CLI] Ready CSV (WorkRecords naming): ${res.workRecordsCsvPath}`);
  console.log(`[Sonesta CLI] Ready Workbook XLSX: ${res.workbookXlsxPath}`);

  const driveRes = await uploadSonestaOutputsToDrive({ laborRes: res }).catch((e) => ({ error: e.message }));
  console.log(`[Sonesta CLI] Google Drive Sync:`, driveRes);

  if (openBrowser) {
    console.log(`[Sonesta CLI] Verifying ciasoft.files.com /files/CustomerData/SON/WorkRecords session (read-only, no upload)...`);
    const session = await launchFilesComBrowser({ headless: true });
    const ok = await session.ensureAuthenticated("/files/CustomerData/SON/WorkRecords");
    console.log(`[Sonesta CLI] ciasoft.files.com login verified:`, ok);
    await session.context.close();
  }
})();
