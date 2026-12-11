import { existsSync, readFileSync } from "node:fs";
import XLSX from "xlsx";
import { CONFIG } from "../config.mjs";
import { getGoogleAccessToken } from "./sheets.mjs";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const CSV_MIME = "text/csv";

function sanitizeSheetName(name) {
  return String(name || "Sheet1").replace(/[\\/?*[\]:]/g, "_").slice(0, 31) || "Sheet1";
}

function sizeColumns(rows) {
  const widths = [];
  const sample = Array.isArray(rows) ? rows.slice(0, 200) : [];
  for (const row of sample) {
    (row || []).forEach((v, i) => {
      widths[i] = Math.min(52, Math.max(widths[i] || 10, String(v ?? "").length + 2));
    });
  }
  return widths.map((wch) => ({ wch }));
}

export function buildXlsxBuffer(sheets) {
  const wb = XLSX.utils.book_new();
  const usedNames = new Set();
  for (const { name, rows } of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(rows && rows.length ? rows : [[""]]);
    ws["!cols"] = sizeColumns(rows || []);
    let tabName = sanitizeSheetName(name);
    let suffix = 2;
    while (usedNames.has(tabName.toLowerCase())) {
      const sfx = `_${suffix++}`;
      tabName = `${sanitizeSheetName(name).slice(0, 31 - sfx.length)}${sfx}`;
    }
    usedNames.add(tabName.toLowerCase());
    XLSX.utils.book_append_sheet(wb, ws, tabName);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

export async function uploadBufferToDrive({
  name,
  buffer,
  folderId = CONFIG.driveFolderId,
  mimeType = XLSX_MIME,
}) {
  const token = await getGoogleAccessToken({ subject: CONFIG.driveImpersonateUser });
  const boundary = `sonesta-labor-${Date.now().toString(36)}`;
  const metadata = JSON.stringify({ name, parents: [folderId], mimeType });
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
    ),
    buffer,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const res = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body,
      signal: AbortSignal.timeout(45000),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Drive upload of "${name}" failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  return res.json();
}

export async function uploadSonestaOutputsToDrive({ laborRes }) {
  if (!CONFIG.driveUploadEnabled || !laborRes) {
    return { uploaded: [], failed: [], attempted: 0 };
  }

  const jobs = [];
  if (laborRes.instaworkCsvPath && existsSync(laborRes.instaworkCsvPath)) {
    jobs.push({
      kind: "csv_instawork",
      folderId: CONFIG.driveCsvFolderId,
      name: laborRes.instaworkFileName,
      mimeType: CSV_MIME,
      buffer: () => readFileSync(laborRes.instaworkCsvPath),
    });
  }
  if (laborRes.workRecordsCsvPath && existsSync(laborRes.workRecordsCsvPath)) {
    jobs.push({
      kind: "csv_workrecords",
      folderId: CONFIG.driveCsvFolderId,
      name: laborRes.workRecordsFileName,
      mimeType: CSV_MIME,
      buffer: () => readFileSync(laborRes.workRecordsCsvPath),
    });
  }
  if (laborRes.workbookXlsxPath && existsSync(laborRes.workbookXlsxPath)) {
    jobs.push({
      kind: "workbook",
      folderId: CONFIG.driveWorkbookFolderId,
      name: laborRes.workbookFileName,
      mimeType: XLSX_MIME,
      buffer: () => readFileSync(laborRes.workbookXlsxPath),
    });
  }
  if (laborRes.toBeCheckedXlsxPath && existsSync(laborRes.toBeCheckedXlsxPath)) {
    jobs.push({
      kind: "exceptions",
      folderId: CONFIG.driveWorkbookFolderId,
      name: laborRes.toBeCheckedFileName,
      mimeType: XLSX_MIME,
      buffer: () => readFileSync(laborRes.toBeCheckedXlsxPath),
    });
  }

  const uploaded = [];
  const failed = [];
  for (const job of jobs) {
    try {
      const file = await uploadBufferToDrive({
        name: job.name,
        buffer: job.buffer(),
        folderId: job.folderId || CONFIG.driveFolderId,
        mimeType: job.mimeType,
      });
      uploaded.push({
        kind: job.kind,
        name: job.name,
        id: file.id,
        webViewLink: file.webViewLink,
      });
    } catch (err) {
      failed.push({ kind: job.kind, name: job.name, error: String(err?.message || err) });
    }
  }

  return {
    folderId: CONFIG.driveFolderId,
    folderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveFolderId}`,
    csvFolderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveCsvFolderId}`,
    workbookFolderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveWorkbookFolderId}`,
    attempted: jobs.length,
    uploaded,
    failed,
  };
}
