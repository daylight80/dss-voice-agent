/**
 * Per-business files under DATA_DIR.
 *
 * DSS (Amber and Mirra) writes DATA_DIR/dss/.
 * Formula Jon voice and ADI chat write DATA_DIR/formula-jon/.
 * bank-holidays.json stays at the DATA_DIR root. The receptionist product
 * does not write here; it uses Postgres.
 *
 * Files that already live at the root are copied, never moved or deleted.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { withDataLock } from "./data-lock.js";

export const DSS_DIR = "dss";
export const FORMULA_JON_DIR = "formula-jon";

export const LEADS_FILE = "leads.jsonl";
export const CALLS_FILE = "calls.jsonl";
export const NAMES_FILE = "caller-names.json";
export const CHAT_LEADS_FILE = "chat-leads.jsonl";
export const RETENTION_META_FILE = "retention-meta.json";

export const DSS_LEADS_FILE = path.join(DSS_DIR, LEADS_FILE);
export const DSS_CALLS_FILE = path.join(DSS_DIR, CALLS_FILE);
export const DSS_NAMES_FILE = path.join(DSS_DIR, NAMES_FILE);

export const FORMULA_JON_LEADS_FILE = path.join(FORMULA_JON_DIR, LEADS_FILE);
export const FORMULA_JON_CALLS_FILE = path.join(FORMULA_JON_DIR, CALLS_FILE);
export const FORMULA_JON_NAMES_FILE = path.join(FORMULA_JON_DIR, NAMES_FILE);
export const FORMULA_JON_CHAT_LEADS_FILE = path.join(FORMULA_JON_DIR, CHAT_LEADS_FILE);

/** Names used before business folders. Left in place and still expired. */
export const LEGACY_FORMULA_JON_LEADS_FILE = "formula-jon-leads.jsonl";
export const LEGACY_FORMULA_JON_CALLS_FILE = "formula-jon-calls.jsonl";
export const LEGACY_FORMULA_JON_NAMES_FILE = "formula-jon-caller-names.json";

const JSONL_COPIES: ReadonlyArray<readonly [string, string]> = [
  [LEADS_FILE, DSS_LEADS_FILE],
  [CALLS_FILE, DSS_CALLS_FILE],
  [LEGACY_FORMULA_JON_LEADS_FILE, FORMULA_JON_LEADS_FILE],
  [LEGACY_FORMULA_JON_CALLS_FILE, FORMULA_JON_CALLS_FILE],
];

const JSON_COPIES: ReadonlyArray<readonly [string, string]> = [
  [NAMES_FILE, DSS_NAMES_FILE],
  [LEGACY_FORMULA_JON_NAMES_FILE, FORMULA_JON_NAMES_FILE],
];

/**
 * Copy legacy root files into the business folders.
 * Safe to run on every startup: source files are only read, a destination
 * that already holds a line is not given that line again, and lines written
 * to the destination after the first copy are left where they are.
 */
export async function copyLegacyBusinessData(dataDir: string): Promise<void> {
  await withDataLock(() => copyLocked(dataDir));
}

/** Default Amber/Mirra filenames stay the short names; storage is under dss/. */
export function resolveDataRelative(filename: string): string {
  if (filename === LEADS_FILE) return DSS_LEADS_FILE;
  if (filename === CALLS_FILE) return DSS_CALLS_FILE;
  if (filename === NAMES_FILE) return DSS_NAMES_FILE;
  return filename;
}

async function copyLocked(dataDir: string): Promise<void> {
  let dirStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    dirStat = await fs.stat(dataDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (!dirStat.isDirectory()) return;

  for (const [from, to] of JSONL_COPIES) {
    await copyJsonl(path.join(dataDir, from), path.join(dataDir, to));
  }
  for (const [from, to] of JSON_COPIES) {
    await copyJsonObject(path.join(dataDir, from), path.join(dataDir, to));
  }
}

async function copyJsonl(src: string, dest: string): Promise<void> {
  const sourceText = await readOptional(src);
  if (sourceText == null) return;
  const sourceLines = nonEmptyLines(sourceText);
  if (!sourceLines.length) return;

  const destText = await readOptional(dest);
  const destLines = destText == null ? [] : nonEmptyLines(destText);
  const destSet = new Set(destLines);
  const missing = sourceLines.some((line) => !destSet.has(line));
  if (!missing) return;

  const sourceSet = new Set(sourceLines);
  const extras = destLines.filter((line) => !sourceSet.has(line));
  await atomicWrite(dest, `${[...sourceLines, ...extras].join("\n")}\n`);
}

async function copyJsonObject(src: string, dest: string): Promise<void> {
  const sourceText = await readOptional(src);
  if (sourceText == null || !sourceText.trim()) return;
  const destText = await readOptional(dest);
  if (destText == null) {
    await atomicWrite(dest, sourceText.endsWith("\n") ? sourceText : `${sourceText}\n`);
    return;
  }

  const source = parseObject(sourceText);
  const destination = parseObject(destText);
  if (!source || !destination) {
    console.error("[data] skipped name-file copy because a file was not a JSON object");
    return;
  }

  let changed = false;
  const merged: Record<string, unknown> = { ...destination };
  for (const [key, value] of Object.entries(source)) {
    if (Object.prototype.hasOwnProperty.call(destination, key)) continue;
    merged[key] = value;
    changed = true;
  }
  if (!changed) return;
  await atomicWrite(dest, `${JSON.stringify(merged)}\n`);
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function atomicWrite(file: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.retention-tmp`);
  const handle = await fs.open(tmp, "w", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => undefined);
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await handle.close();
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
