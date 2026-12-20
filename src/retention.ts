import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config, parseRetentionDays } from "./config.js";
import { withDataLock } from "./data-lock.js";
import { callerNumberFrom } from "./caller-number.js";
import {
  CALLER_NAMES_FILE,
  cleanCallerName,
  latestContactAt,
  memoryName,
  memoryNumbers,
} from "./caller-memory.js";
import {
  CALLS_FILE,
  CHAT_LEADS_FILE,
  DSS_DIR,
  FORMULA_JON_DIR,
  LEADS_FILE,
  LEGACY_FORMULA_JON_CALLS_FILE,
  LEGACY_FORMULA_JON_LEADS_FILE,
  LEGACY_FORMULA_JON_NAMES_FILE,
  NAMES_FILE,
  RETENTION_META_FILE,
} from "./data-layout.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const KNOWN_FILES = new Set([
  CALLS_FILE,
  LEADS_FILE,
  CALLER_NAMES_FILE,
  CHAT_LEADS_FILE,
  LEGACY_FORMULA_JON_CALLS_FILE,
  LEGACY_FORMULA_JON_LEADS_FILE,
  LEGACY_FORMULA_JON_NAMES_FILE,
  RETENTION_META_FILE,
  DSS_DIR,
  FORMULA_JON_DIR,
  ".gitkeep",
]);

type BusinessScope = "dss" | "formula_jon";

type StoreDef = {
  calls: string;
  leads: readonly string[];
  names: string;
  scope: BusinessScope;
  /** Lead files that expire without feeding caller-name memory. */
  namelessLeads: ReadonlySet<string>;
};

/** Legacy root files stay on the shared period. Business folders use their own. */
const LEGACY_STORES: readonly StoreDef[] = [
  { calls: CALLS_FILE, leads: [LEADS_FILE], names: NAMES_FILE, scope: "dss", namelessLeads: new Set() },
  {
    calls: LEGACY_FORMULA_JON_CALLS_FILE,
    leads: [LEGACY_FORMULA_JON_LEADS_FILE],
    names: LEGACY_FORMULA_JON_NAMES_FILE,
    scope: "formula_jon",
    namelessLeads: new Set(),
  },
];

const DSS_STORE: StoreDef = {
  calls: CALLS_FILE,
  leads: [LEADS_FILE],
  names: NAMES_FILE,
  scope: "dss",
  namelessLeads: new Set(),
};

const FORMULA_JON_STORE: StoreDef = {
  calls: CALLS_FILE,
  leads: [LEADS_FILE, CHAT_LEADS_FILE],
  names: NAMES_FILE,
  scope: "formula_jon",
  namelessLeads: new Set([CHAT_LEADS_FILE]),
};

export const RETENTION_INTERVAL_MS = DAY_MS;

export type PurgeResult = {
  callsPurged: number;
  leadsPurged: number;
  namesPurged: number;
  timestampsBackfilled: number;
  unreadablePurged: number;
  tempFilesRemoved: number;
  otherFiles: number;
};

export type PurgeOptions = {
  now?: Date;
  dataDir?: string;
  retentionDays?: number;
  /**
   * Test hook. Runs inside the data lock after the store is read and before
   * it is replaced. Must not take the data lock (that would deadlock).
   */
  afterRead?: () => Promise<void> | void;
};

type NameAcc = {
  name?: string;
  nameAtMs: number;
  lastHeardMs: number;
};

type NameEntry = {
  name: string;
  nameAt: string;
  lastHeardAt: string;
};

type Line =
  | { kind: "blank" }
  | { kind: "unreadable"; raw: string }
  | { kind: "record"; raw: string; record: Record<string, unknown> };

type Meta = { unreadable: Record<string, string> };

const EMPTY: PurgeResult = {
  callsPurged: 0,
  leadsPurged: 0,
  namesPurged: 0,
  timestampsBackfilled: 0,
  unreadablePurged: 0,
  tempFilesRemoved: 0,
  otherFiles: 0,
};

/**
 * Delete personal data Amber has written under DATA_DIR once it is older than
 * the retention period.
 *
 * Call transcripts, summaries and lead lines are aged from that record's own
 * contact time (the latest of startedAt / receivedAt / endedAt). Caller-name
 * memory is not a separate store today: a name is whatever the newest named
 * lead or call line said. Deleting that line would forget someone who rang
 * again more recently and did not repeat their name. The purge therefore
 * keeps a minimal caller-names.json entry (number, name, when the name was
 * captured, when we last heard from that number) and drops the entry only
 * when the most recent call or lead from that number is itself past retention.
 * The name file has no transcript.
 *
 * A record with no usable timestamp is dated on first sight (receivedAt) and
 * kept for one full period, rather than deleted immediately or kept forever.
 * An unreadable line is hashed and dated the same way, then deleted. The hash
 * file stores no personal data.
 */
export async function purgePersonalData(options?: PurgeOptions): Promise<PurgeResult> {
  const now = options?.now ?? new Date();
  const legacyDays =
    options?.retentionDays == null ? config.dataRetentionDays : parseRetentionDays(String(options.retentionDays));
  const dssDays = options?.retentionDays == null ? config.dssDataRetentionDays : legacyDays;
  const formulaJonDays = options?.retentionDays == null ? config.formulaJonDataRetentionDays : legacyDays;
  const dataDir = options?.dataDir ?? config.dataDir;
  const result = await withDataLock(() =>
    purgeLocked(dataDir, now, { legacyDays, dssDays, formulaJonDays }, options?.afterRead),
  );
  let line = formatPurgeLog(result, legacyDays);
  if (dssDays !== legacyDays || formulaJonDays !== legacyDays) {
    line += `; dss ${formatDays(dssDays)} days, formula-jon ${formatDays(formulaJonDays)} days`;
  }
  console.log(line);
  return result;
}

export function formatPurgeLog(result: PurgeResult, days: number): string {
  let line =
    `[retention] purged ${result.callsPurged} call records, ` +
    `${result.leadsPurged} lead records, ${result.namesPurged} caller names`;
  if (result.timestampsBackfilled) line += `; backfilled ${result.timestampsBackfilled} timestamps`;
  if (result.unreadablePurged) line += `; purged ${result.unreadablePurged} unreadable lines`;
  if (result.tempFilesRemoved) line += `; removed ${result.tempFilesRemoved} temp files`;
  if (result.otherFiles) line += `; left ${result.otherFiles} other files`;
  line += ` (retention ${formatDays(days)} days)`;
  return line;
}

function formatDays(days: number): string {
  if (Number.isInteger(days)) return String(days);
  return String(days);
}

type RetentionController = { stop: () => void };

let active: RetentionController | undefined;

/**
 * Purge shortly after startup, then once a day, without blocking the HTTP
 * server. A second call returns the controller already running. Overlapping
 * ticks are skipped. Timers are unref'd so they do not keep a finished
 * process alive.
 */
export function startPersonalDataRetention(options?: {
  intervalMs?: number;
  purge?: () => Promise<PurgeResult>;
}): RetentionController {
  if (active) return active;

  const intervalMs = options?.intervalMs ?? RETENTION_INTERVAL_MS;
  const purge = options?.purge ?? (() => purgePersonalData());
  let running = false;
  let stopped = false;

  const run = () => {
    if (stopped || running) {
      if (running) console.log("[retention] purge already running; skipped");
      return;
    }
    running = true;
    void Promise.resolve()
      .then(() => purge())
      .catch((err: unknown) => {
        console.error("[retention] purge failed", err);
      })
      .finally(() => {
        running = false;
      });
  };

  const startup = setTimeout(run, 0);
  startup.unref?.();
  const interval = setInterval(run, intervalMs);
  interval.unref?.();

  const controller: RetentionController = {
    stop: () => {
      stopped = true;
      clearTimeout(startup);
      clearInterval(interval);
      if (active === controller) active = undefined;
    },
  };
  active = controller;
  const dssDays = config.dssDataRetentionDays;
  const formulaJonDays = config.formulaJonDataRetentionDays;
  let started = `[retention] personal data retention is ${formatDays(config.dataRetentionDays)} days`;
  if (dssDays !== config.dataRetentionDays || formulaJonDays !== config.dataRetentionDays) {
    started += `; dss ${formatDays(dssDays)} days, formula-jon ${formatDays(formulaJonDays)} days`;
  }
  console.log(started);
  return controller;
}

type RetentionDays = { legacyDays: number; dssDays: number; formulaJonDays: number };

type LocationDef = {
  dir: string;
  days: number;
  stores: readonly StoreDef[];
};

async function purgeLocked(
  dataDir: string,
  now: Date,
  days: RetentionDays,
  afterRead?: () => Promise<void> | void,
): Promise<PurgeResult> {
  const result: PurgeResult = { ...EMPTY };
  let dirStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    dirStat = await fs.stat(dataDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw err;
  }
  if (!dirStat.isDirectory()) {
    throw new Error("Data path is not a directory");
  }

  const locations = await retentionLocations(dataDir, days);
  for (const location of locations) {
    result.tempFilesRemoved += await removeStaleTemps(location.dir);
  }

  const loaded = await Promise.all(locations.map((location) => loadLocation(location)));
  if (afterRead) await afterRead();

  const nowIso = now.toISOString();
  for (const location of loaded) {
    const cutoff = now.getTime() - location.days * DAY_MS;
    const keptHashes: Array<Set<string>> = [];
    for (const store of location.stores) {
      const names = new Map<string, NameAcc>();
      const callsOut = settleFile(store.calls, cutoff, nowIso, names, result, "callsPurged", location.meta, store.scope);
      keptHashes.push(callsOut.keptHashes);
      for (const lead of store.leads) {
        const remember = store.namelessLeads.has(lead.file) ? null : names;
        const leadsOut = settleFile(lead.loaded, cutoff, nowIso, remember, result, "leadsPurged", location.meta, store.scope);
        keptHashes.push(leadsOut.keptHashes);
        await writeJsonl(lead.path, lead.loaded.existed, lead.loaded.text, leadsOut.lines);
      }

      if (store.existingNames.ok) absorbNameFile(store.existingNames.entries, names);
      const nextNames = nameStoreToKeep(names, cutoff, now, result);
      const previousKeys = store.existingNames.ok ? Object.keys(store.existingNames.entries) : [];
      const droppedNames = new Set<string>();
      for (const rawKey of previousKeys) {
        const key = normalNameKey(rawKey);
        if (!key || !nextNames[key]) droppedNames.add(key ?? rawKey);
      }
      result.namesPurged += droppedNames.size;
      if (!store.existingNames.ok && store.existingNames.existed) result.unreadablePurged += 1;

      await writeNameFile(store.namesPath, nextNames, store.existingNames.existed);
      await writeJsonl(store.callsPath, store.calls.existed, store.calls.text, callsOut.lines);
    }
    const nextMeta = compactMeta(location.meta, ...keptHashes);
    await writeMeta(location.metaPath, nextMeta, location.meta.existed);
  }

  result.otherFiles = await countOtherFiles(dataDir);
  return result;
}

async function retentionLocations(dataDir: string, days: RetentionDays): Promise<LocationDef[]> {
  const locations: LocationDef[] = [{ dir: dataDir, days: days.legacyDays, stores: LEGACY_STORES }];
  if (await isDirectory(path.join(dataDir, DSS_DIR))) {
    locations.push({ dir: path.join(dataDir, DSS_DIR), days: days.dssDays, stores: [DSS_STORE] });
  }
  if (await isDirectory(path.join(dataDir, FORMULA_JON_DIR))) {
    locations.push({
      dir: path.join(dataDir, FORMULA_JON_DIR),
      days: days.formulaJonDays,
      stores: [FORMULA_JON_STORE],
    });
  }
  return locations;
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

type LoadedStore = Omit<StoreDef, "calls" | "leads"> & {
  callsPath: string;
  calls: LoadedLines;
  leads: Array<{ file: string; path: string; loaded: LoadedLines }>;
  namesPath: string;
  existingNames: NameFile;
};

async function loadLocation(
  location: LocationDef,
): Promise<{ dir: string; days: number; metaPath: string; meta: MetaFile; stores: LoadedStore[] }> {
  const metaPath = path.join(location.dir, RETENTION_META_FILE);
  const [meta, stores] = await Promise.all([
    readMeta(metaPath),
    Promise.all(location.stores.map((store) => loadStore(location.dir, store))),
  ]);
  return { dir: location.dir, days: location.days, metaPath, meta, stores };
}

async function loadStore(dir: string, store: StoreDef): Promise<LoadedStore> {
  return {
    names: store.names,
    scope: store.scope,
    namelessLeads: store.namelessLeads,
    callsPath: path.join(dir, store.calls),
    calls: await readLines(path.join(dir, store.calls)),
    leads: await Promise.all(
      store.leads.map(async (file) => ({
        file,
        path: path.join(dir, file),
        loaded: await readLines(path.join(dir, file)),
      })),
    ),
    namesPath: path.join(dir, store.names),
    existingNames: await readNameFile(path.join(dir, store.names)),
  };
}

function settleFile(
  loaded: LoadedLines,
  cutoff: number,
  nowIso: string,
  names: Map<string, NameAcc> | null,
  result: PurgeResult,
  purgedKey: "callsPurged" | "leadsPurged",
  meta: MetaFile,
  scope: BusinessScope,
): { lines: string[]; keptHashes: Set<string> } {
  const lines: string[] = [];
  const keptHashes = new Set<string>();

  for (const line of loaded.lines) {
    if (line.kind === "blank") continue;
    if (line.kind === "unreadable") {
      const hash = hashLine(line.raw);
      const firstSeen = meta.unreadable[hash];
      if (!firstSeen || !Number.isFinite(Date.parse(firstSeen))) {
        meta.unreadable[hash] = nowIso;
        result.timestampsBackfilled += 1;
        lines.push(line.raw);
        keptHashes.add(hash);
        continue;
      }
      if (Date.parse(firstSeen) < cutoff) {
        result.unreadablePurged += 1;
        continue;
      }
      lines.push(line.raw);
      keptHashes.add(hash);
      continue;
    }

    const at = latestContactAt(line.record);
    if (!at) {
      line.record.receivedAt = nowIso;
      result.timestampsBackfilled += 1;
      if (names) considerRecord(names, line.record, nowIso, scope);
      lines.push(JSON.stringify(line.record));
      continue;
    }

    if (names) considerRecord(names, line.record, at, scope);
    if (Date.parse(at) < cutoff) {
      result[purgedKey] += 1;
      continue;
    }
    lines.push(line.raw);
  }

  return { lines, keptHashes };
}

function considerRecord(
  names: Map<string, NameAcc>,
  record: Record<string, unknown>,
  atIso: string,
  scope: BusinessScope,
): void {
  if (!nameAllowed(scope, record)) return;
  const atMs = Date.parse(atIso);
  if (!Number.isFinite(atMs)) return;
  const numbers = memoryNumbers(record);
  if (!numbers.length) return;
  const name = memoryName(record);
  for (const number of numbers) {
    const acc = names.get(number) ?? freshAcc();
    if (atMs > acc.lastHeardMs) acc.lastHeardMs = atMs;
    if (name && atMs >= acc.nameAtMs) {
      acc.name = name;
      acc.nameAtMs = atMs;
    }
    names.set(number, acc);
  }
}

function nameAllowed(scope: BusinessScope, record: Record<string, unknown>): boolean {
  if (scope !== "dss") return true;
  const client = typeof record.client === "string" ? record.client.trim() : "";
  return client === "" || client === "mirra" || client === "dss";
}

function absorbNameFile(entries: Record<string, unknown>, names: Map<string, NameAcc>): void {
  for (const [rawKey, value] of Object.entries(entries)) {
    const key = normalNameKey(rawKey);
    if (!key || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const name = cleanCallerName(entry.name);
    const last = typeof entry.lastHeardAt === "string" ? Date.parse(entry.lastHeardAt) : NaN;
    const nameAt = typeof entry.nameAt === "string" ? Date.parse(entry.nameAt) : NaN;
    const acc = names.get(key) ?? freshAcc();
    if (Number.isFinite(last) && last > acc.lastHeardMs) acc.lastHeardMs = last;
    if (name && Number.isFinite(nameAt) && nameAt >= acc.nameAtMs) {
      acc.name = name;
      acc.nameAtMs = nameAt;
    } else if (name && !Number.isFinite(nameAt) && Number.isFinite(last) && last >= acc.nameAtMs) {
      acc.name = name;
      acc.nameAtMs = last;
    }
    names.set(key, acc);
  }
}

function nameStoreToKeep(
  names: Map<string, NameAcc>,
  cutoff: number,
  now: Date,
  result: PurgeResult,
): Record<string, NameEntry> {
  const next: Record<string, NameEntry> = {};
  for (const key of [...names.keys()].sort()) {
    const acc = names.get(key);
    if (!acc?.name) continue;
    let last = acc.lastHeardMs;
    if (!Number.isFinite(last) || last === Number.NEGATIVE_INFINITY) {
      last = now.getTime();
      result.timestampsBackfilled += 1;
    }
    if (last < cutoff) continue;
    const nameAt =
      Number.isFinite(acc.nameAtMs) && acc.nameAtMs !== Number.NEGATIVE_INFINITY ? acc.nameAtMs : last;
    next[key] = {
      name: acc.name,
      nameAt: new Date(nameAt).toISOString(),
      lastHeardAt: new Date(last).toISOString(),
    };
  }
  return next;
}

function freshAcc(): NameAcc {
  return { nameAtMs: Number.NEGATIVE_INFINITY, lastHeardMs: Number.NEGATIVE_INFINITY };
}

function normalNameKey(rawKey: string): string | undefined {
  return callerNumberFrom(rawKey) ?? (/^\+\d{8,15}$/.test(rawKey) ? rawKey : undefined);
}

function hashLine(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function compactMeta(meta: MetaFile, ...kept: Array<Set<string>>): Meta {
  const keep = new Set<string>();
  for (const set of kept) for (const hash of set) keep.add(hash);
  const unreadable: Record<string, string> = {};
  for (const [hash, seen] of Object.entries(meta.unreadable)) {
    if (keep.has(hash)) unreadable[hash] = seen;
  }
  return { unreadable };
}

type LoadedLines = { existed: boolean; text: string; lines: Line[] };

async function readLines(file: string): Promise<LoadedLines> {
  try {
    const text = await fs.readFile(file, "utf8");
    return { existed: true, text, lines: splitLines(text).map(parseLine) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { existed: false, text: "", lines: [] };
    throw err;
  }
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function parseLine(raw: string): Line {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "blank" };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unreadable", raw: trimmed };
    return { kind: "record", raw: trimmed, record: parsed as Record<string, unknown> };
  } catch {
    return { kind: "unreadable", raw: trimmed };
  }
}

type NameFile =
  | { ok: true; existed: boolean; entries: Record<string, unknown> }
  | { ok: false; existed: boolean };

async function readNameFile(file: string): Promise<NameFile> {
  try {
    const text = await fs.readFile(file, "utf8");
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, existed: true };
      return { ok: true, existed: true, entries: parsed as Record<string, unknown> };
    } catch {
      return { ok: false, existed: true };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, existed: false, entries: {} };
    throw err;
  }
}

type MetaFile = Meta & { existed: boolean };

async function readMeta(file: string): Promise<MetaFile> {
  try {
    const text = await fs.readFile(file, "utf8");
    try {
      const parsed = JSON.parse(text) as { unreadable?: unknown };
      const unreadable: Record<string, string> = {};
      if (parsed?.unreadable && typeof parsed.unreadable === "object" && !Array.isArray(parsed.unreadable)) {
        for (const [hash, seen] of Object.entries(parsed.unreadable)) {
          if (typeof seen === "string") unreadable[hash] = seen;
        }
      }
      return { existed: true, unreadable };
    } catch {
      return { existed: true, unreadable: {} };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { existed: false, unreadable: {} };
    throw err;
  }
}

async function writeJsonl(file: string, existed: boolean, previous: string, lines: string[]): Promise<void> {
  const next = lines.length ? `${lines.join("\n")}\n` : "";
  if (!existed && next === "") return;
  if (next === previous) return;
  await atomicReplace(file, next);
}

async function writeNameFile(
  file: string,
  entries: Record<string, NameEntry>,
  existed: boolean,
): Promise<void> {
  if (!Object.keys(entries).length) {
    if (existed) await fs.rm(file, { force: true });
    return;
  }
  const next = `${JSON.stringify(entries)}\n`;
  let previous = "";
  if (existed) {
    previous = await fs.readFile(file, "utf8").catch(() => "");
  }
  if (next === previous) return;
  await atomicReplace(file, next);
}

async function writeMeta(file: string, meta: Meta, existed: boolean): Promise<void> {
  if (!Object.keys(meta.unreadable).length) {
    if (existed) await fs.rm(file, { force: true });
    return;
  }
  const next = `${JSON.stringify(meta)}\n`;
  await atomicReplace(file, next);
}

async function atomicReplace(file: string, contents: string): Promise<void> {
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

async function removeStaleTemps(dataDir: string): Promise<number> {
  const names = await fs.readdir(dataDir);
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".retention-tmp")) continue;
    await fs.rm(path.join(dataDir, name), { force: true });
    removed += 1;
  }
  return removed;
}

async function countOtherFiles(dataDir: string): Promise<number> {
  const names = await fs.readdir(dataDir);
  let others = 0;
  for (const name of names) {
    if (KNOWN_FILES.has(name) || name.endsWith(".retention-tmp")) continue;
    others += 1;
  }
  return others;
}
