// Port of compact_ls (rtk/src/cmds/system/ls.rs:154-232)
// Input: `ls -la` style output. Output: compact "name/  (dirs)\nname  size"
// Only runs of real ls rows are compacted. Every other line is copied verbatim:
// a shell command often prints more than the listing (test failures, HTTP errors).
import { LS_EXT_SUMMARY_TOP, LS_MIN_RUN_ROWS, LS_NOISE_DIRS } from "../constants.js";

// Dirs, files and symlinks only; device/socket rows stay verbatim.
const LS_ROW_RE = /^[-dl][-rwxsStT]{9}[.+@]?\s/;
const LS_TOTAL_RE = /^total \S+$/;

// Rust LS_DATE_RE: month + day + (year|HH:MM)
const LS_DATE_RE = /\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+(\d{4}|\d{2}:\d{2})\s+/;

function humanSize(bytes) {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}M`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${bytes}B`;
}

function parseLsLine(line) {
  if (!LS_ROW_RE.test(line)) return null;
  const m = LS_DATE_RE.exec(line);
  if (!m) return null;
  const name = line.slice(m.index + m[0].length);
  const beforeDate = line.slice(0, m.index);
  const beforeParts = beforeDate.split(/\s+/).filter(Boolean);
  if (beforeParts.length < 4) return null;

  const perms = beforeParts[0];
  const fileType = perms.charAt(0);

  // size = rightmost parseable number before the date
  let size = 0;
  for (let i = beforeParts.length - 1; i >= 0; i--) {
    const n = Number(beforeParts[i]);
    if (Number.isInteger(n) && String(n) === beforeParts[i]) { size = n; break; }
  }
  return { fileType, size, name };
}

export function ls(input) {
  const out = [];
  let rows = [];     // parsed rows of the current run
  let rawRun = [];   // the same run as raw lines, including its "total N" header

  const flushRun = () => {
    const raw = rawRun.join("\n");
    const compact = rows.length >= LS_MIN_RUN_ROWS ? compactRows(rows) : raw;
    if (rawRun.length > 0) out.push(compact.length < raw.length ? compact : raw);
    rows = [];
    rawRun = [];
  };

  for (const line of input.split("\n")) {
    const parsed = parseLsLine(line);
    if (parsed) {
      rows.push(parsed);
      rawRun.push(line);
      continue;
    }
    flushRun();
    if (LS_TOTAL_RE.test(line)) rawRun.push(line);
    else out.push(line);
  }
  flushRun();
  return out.join("\n");
}

function compactRows(rows) {
  const dirs = [];
  const files = [];      // [name, sizeStr]
  const byExt = new Map();

  for (const parsed of rows) {
    if (parsed.name === "." || parsed.name === "..") continue;

    // Rust ls.rs: noise dirs stay visible by name, their contents are skipped
    if (parsed.fileType === "d" || LS_NOISE_DIRS.includes(parsed.name)) {
      dirs.push(parsed.name);
      continue;
    }

    const dot = parsed.name.lastIndexOf(".");
    const ext = dot > 0 ? parsed.name.slice(dot) : "no ext";
    byExt.set(ext, (byExt.get(ext) || 0) + 1);
    files.push([parsed.name, humanSize(parsed.size)]);
  }

  let out = "";
  for (const d of dirs) out += `${d}/\n`;
  for (const [name, size] of files) out += `${name}  ${size}\n`;

  // Summary line (Rust port)
  let summary = `\nSummary: ${files.length} files, ${dirs.length} dirs`;
  if (byExt.size > 0) {
    const ext = Array.from(byExt.entries()).sort((a, b) => b[1] - a[1]);
    const parts = ext.slice(0, LS_EXT_SUMMARY_TOP).map(([e, c]) => `${c} ${e}`);
    summary += ` (${parts.join(", ")}`;
    if (ext.length > LS_EXT_SUMMARY_TOP) {
      summary += `, +${ext.length - LS_EXT_SUMMARY_TOP} more`;
    }
    summary += ")";
  }

  return out + summary;
}

ls.filterName = "ls";
