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

async function findExistingDriveFilesByName(token, { name, folderId }) {
  const escapedName = String(name).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const q = `'${folderId}' in parents and name = '${escapedName}' and trashed = false`;
  const url =
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
    `&supportsAllDrives=true&includeItemsFromAllDrives=true` +
    `&fields=files(id,name,modifiedTime,webViewLink)&orderBy=modifiedTime desc&pageSize=20`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data.files) ? data.files : [];
}

async function trashDriveFile(token, fileId) {
  await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
      signal: AbortSignal.timeout(15000),
    }
  ).catch(() => {});
}

export async function uploadBufferToDrive({
  name,
  buffer,
  folderId = CONFIG.driveFolderId,
  mimeType = XLSX_MIME,
}) {
  const token = await getGoogleAccessToken({ subject: CONFIG.driveImpersonateUser });
  const existing = await findExistingDriveFilesByName(token, { name, folderId });

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // If a file with the same name already exists in this folder, update it in place and trash duplicates
      if (existing.length > 0) {
        const primary = existing[0];
        const patchRes = await fetch(
          `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(primary.id)}?uploadType=media&supportsAllDrives=true&fields=id,name,webViewLink`,
          {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": mimeType,
            },
            body: buffer,
            signal: AbortSignal.timeout(45000),
          }
        );
        if (patchRes.ok) {
          for (const dup of existing.slice(1)) {
            await trashDriveFile(token, dup.id);
          }
          return patchRes.json();
        }
        const patchErr = await patchRes.text().catch(() => "");
        if (patchRes.status === 403 || patchRes.status === 401) {
          throw new Error(
            `Drive update of "${name}" denied (${patchRes.status} — grant Editor/Content Manager access to ${CONFIG.serviceAccountEmail}): ${patchErr.slice(0, 260)}`
          );
        }
      }

      const boundary = `sonesta-labor-${Date.now().toString(36)}-${attempt}`;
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
      if (res.ok) {
        return res.json();
      }
      const errText = await res.text().catch(() => "");
      const err = new Error(`Drive upload of "${name}" failed (${res.status}): ${errText.slice(0, 300)}`);
      if (res.status === 403 || res.status === 401 || res.status === 400 || res.status === 404) {
        throw err;
      }
      lastErr = err;
    } catch (err) {
      lastErr = err;
      if (/(403|401|insufficientParentPermissions|denied)/i.test(String(err?.message || ""))) {
        throw err;
      }
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  throw lastErr || new Error(`Drive upload of "${name}" failed after retries.`);
}

export async function uploadSonestaOutputsToDrive({ laborRes }) {
  if (!CONFIG.driveUploadEnabled || !laborRes) {
    return { uploaded: [], failed: [], attempted: 0 };
  }

  // Guardrail: never upload blank 0-row CSVs or blank workbooks to Google Drive
  const consolidatedCount = Number(laborRes?.summaryCounts?.consolidatedRowCount ?? 0);
  if (consolidatedCount <= 0) {
    return {
      folderId: CONFIG.driveFolderId,
      folderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveFolderId}`,
      csvFolderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveCsvFolderId}`,
      workbookFolderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveWorkbookFolderId}`,
      attempted: 0,
      uploaded: [],
      failed: [{ kind: "guardrail", name: laborRes.workbookFileName || "workbook", error: "Skipped Drive upload because consolidatedRowCount is 0 (prevents blank files in Drive)." }],
    };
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

  const permissionDenied = failed.some((f) => /(403|insufficientParentPermissions|denied)/i.test(String(f.error || "")));
  return {
    folderId: CONFIG.driveFolderId,
    folderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveFolderId}`,
    csvFolderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveCsvFolderId}`,
    workbookFolderUrl: `https://drive.google.com/drive/folders/${CONFIG.driveWorkbookFolderId}`,
    attempted: jobs.length,
    allSucceeded: failed.length === 0 && uploaded.length > 0,
    permissionDenied,
    uploaded,
    failed,
  };
}
