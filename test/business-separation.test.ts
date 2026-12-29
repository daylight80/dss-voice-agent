import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import nodemailer from "nodemailer";
import { saveAdiEnquiry } from "../src/adi-enquiry.js";
import { lookupCallerMemory } from "../src/caller-memory.js";
import { config, mailProfile } from "../src/config.js";
import { copyLegacyBusinessData } from "../src/data-layout.js";
import { createApp } from "../src/index.js";
import { deliverEmail, notifyGrant, type LeadRecord } from "../src/notify.js";
import { dispatchUsageAlerts, type UsageAlerts } from "../src/receptionist/calls/usage.js";
import { receptionistConfig } from "../src/receptionist/config.js";
import { purgePersonalData } from "../src/retention.js";
import { selectVoiceClient } from "../src/voice-client.js";

const DAY = 24 * 60 * 60 * 1000;
const PHONE = "+447700900687";

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function remember(names: string[]): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const name of names) saved[name] = process.env[name];
  return saved;
}

async function writeLines(file: string, lines: string[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, lines.length ? `${lines.join("\n")}\n` : "");
}

function line(record: Record<string, unknown>): string {
  return JSON.stringify(record);
}

test("startup copy is idempotent and leaves legacy files in place", async () => {
  const dir = await tempDir("sep-copy-");
  try {
    const dssLead = line({ type: "lead", name: "Jane Smith", phone: PHONE, receivedAt: "2026-12-01T10:00:00.000Z" });
    const dssCall = line({ type: "call_summary", callerName: "Jane Smith", callerNumber: PHONE, startedAt: "2026-12-01T10:00:00.000Z" });
    const fjLead = line({ client: "formula_jon", name: "Priya Shah", phone: PHONE, receivedAt: "2026-12-02T10:00:00.000Z" });
    const fjCall = line({ client: "formula_jon", callerName: "Priya Shah", callerNumber: PHONE, startedAt: "2026-12-02T10:00:00.000Z" });
    const dssNames = `${JSON.stringify({ [PHONE]: { name: "Jane Smith", nameAt: "2026-12-01T10:00:00.000Z", lastHeardAt: "2026-12-01T10:00:00.000Z" } })}\n`;
    const fjNames = `${JSON.stringify({ [PHONE]: { name: "Priya Shah", nameAt: "2026-12-02T10:00:00.000Z", lastHeardAt: "2026-12-02T10:00:00.000Z" } })}\n`;
    await fs.writeFile(path.join(dir, "leads.jsonl"), `${dssLead}\n`);
    await fs.writeFile(path.join(dir, "calls.jsonl"), `${dssCall}\n`);
    await fs.writeFile(path.join(dir, "caller-names.json"), dssNames);
    await fs.writeFile(path.join(dir, "formula-jon-leads.jsonl"), `${fjLead}\n`);
    await fs.writeFile(path.join(dir, "formula-jon-calls.jsonl"), `${fjCall}\n`);
    await fs.writeFile(path.join(dir, "formula-jon-caller-names.json"), fjNames);
    await fs.writeFile(path.join(dir, "bank-holidays.json"), "{\"england-and-wales\":[]}\n");

    await copyLegacyBusinessData(dir);

    assert.equal(await fs.readFile(path.join(dir, "dss/leads.jsonl"), "utf8"), `${dssLead}\n`);
    assert.equal(await fs.readFile(path.join(dir, "dss/calls.jsonl"), "utf8"), `${dssCall}\n`);
    assert.equal(await fs.readFile(path.join(dir, "dss/caller-names.json"), "utf8"), dssNames);
    assert.equal(await fs.readFile(path.join(dir, "formula-jon/leads.jsonl"), "utf8"), `${fjLead}\n`);
    assert.equal(await fs.readFile(path.join(dir, "formula-jon/calls.jsonl"), "utf8"), `${fjCall}\n`);
    assert.equal(await fs.readFile(path.join(dir, "formula-jon/caller-names.json"), "utf8"), fjNames);
    assert.equal(await fs.readFile(path.join(dir, "leads.jsonl"), "utf8"), `${dssLead}\n`);
    assert.equal(await fs.readFile(path.join(dir, "formula-jon-leads.jsonl"), "utf8"), `${fjLead}\n`);
    assert.equal(await fs.readFile(path.join(dir, "bank-holidays.json"), "utf8"), "{\"england-and-wales\":[]}\n");
    await assert.rejects(fs.access(path.join(dir, "receptionist")));

    const newer = line({ type: "lead", name: "New Write", phone: "+447700900111", receivedAt: "2026-12-10T10:00:00.000Z" });
    await fs.appendFile(path.join(dir, "dss/leads.jsonl"), `${newer}\n`);
    await fs.appendFile(path.join(dir, "formula-jon/leads.jsonl"), `${newer}\n`);
    const partial = path.join(dir, "dss/calls.jsonl");
    await fs.writeFile(partial, `${dssCall}\n${newer}\n`);
    const namesBefore = JSON.parse(await fs.readFile(path.join(dir, "dss/caller-names.json"), "utf8")) as Record<string, { name: string }>;
    namesBefore[PHONE] = { name: "Updated Jane" };
    namesBefore["+447700900222"] = { name: "Kept Name" };
    await fs.writeFile(path.join(dir, "dss/caller-names.json"), `${JSON.stringify(namesBefore)}\n`);

    await copyLegacyBusinessData(dir);
    await copyLegacyBusinessData(dir);

    const dssLeads = (await fs.readFile(path.join(dir, "dss/leads.jsonl"), "utf8")).trim().split("\n");
    assert.deepEqual(dssLeads, [dssLead, newer]);
    const fjLeads = (await fs.readFile(path.join(dir, "formula-jon/leads.jsonl"), "utf8")).trim().split("\n");
    assert.deepEqual(fjLeads, [fjLead, newer]);
    const calls = (await fs.readFile(partial, "utf8")).trim().split("\n");
    assert.deepEqual(calls, [dssCall, newer]);
    const names = JSON.parse(await fs.readFile(path.join(dir, "dss/caller-names.json"), "utf8")) as Record<string, { name: string }>;
    assert.equal(names[PHONE].name, "Updated Jane");
    assert.equal(names["+447700900222"].name, "Kept Name");
    assert.equal(await fs.readFile(path.join(dir, "leads.jsonl"), "utf8"), `${dssLead}\n`);
    assert.equal(await fs.readFile(path.join(dir, "caller-names.json"), "utf8"), dssNames);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a partial copy is completed without duplicating lines or dropping newer ones", async () => {
  const dir = await tempDir("sep-partial-");
  try {
    const a = line({ id: "a" });
    const b = line({ id: "b" });
    const c = line({ id: "c" });
    const extra = line({ id: "extra" });
    await fs.writeFile(path.join(dir, "leads.jsonl"), `${a}\n${b}\n${c}\n`);
    await fs.mkdir(path.join(dir, "dss"));
    await fs.writeFile(path.join(dir, "dss/leads.jsonl"), `${a}\n${extra}\n`);
    await copyLegacyBusinessData(dir);
    assert.deepEqual((await fs.readFile(path.join(dir, "dss/leads.jsonl"), "utf8")).trim().split("\n"), [a, b, c, extra]);
    assert.equal(await fs.readFile(path.join(dir, "leads.jsonl"), "utf8"), `${a}\n${b}\n${c}\n`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ADI chat writes only the Formula Jon chat file and the lead reads stay separated", async () => {
  const dir = await tempDir("sep-leads-");
  const saved = remember([
    "DATA_DIR",
    "LEADS_READ_TOKEN",
    "DSS_LEADS_READ_TOKEN",
    "FORMULA_JON_LEADS_READ_TOKEN",
    "EMAIL_WEBHOOK_URL",
    "SMTP_HOST",
    "NOTIFY_TO_EMAIL",
    "XAI_API_KEY",
    "XAI_WEBHOOK_SECRET",
    "DSS_XAI_WEBHOOK_SECRET",
    "FORMULA_JON_WEBHOOK_SECRET",
    "FORMULA_JON_TWILIO_NUMBER",
    "ADI_DUALCONTROL_FORM_KEY",
    "FORMULA_JON_DUALCONTROL_FORM_KEY",
  ]);
  process.env.DATA_DIR = dir;
  delete process.env.LEADS_READ_TOKEN;
  delete process.env.DSS_LEADS_READ_TOKEN;
  delete process.env.FORMULA_JON_LEADS_READ_TOKEN;
  delete process.env.EMAIL_WEBHOOK_URL;
  delete process.env.SMTP_HOST;
  process.env.NOTIFY_TO_EMAIL = "grant@example.com";
  delete process.env.ADI_DUALCONTROL_FORM_KEY;
  delete process.env.FORMULA_JON_DUALCONTROL_FORM_KEY;

  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  try {
    const savedEnquiry = await saveAdiEnquiry({
      tool: "save_lead",
      conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      now: new Date("2026-12-11T12:00:00.000Z"),
      args: { name: "Alex Patel", phone: "07700 900222", lesson_type: "manual" },
    });
    assert.equal(savedEnquiry.saved, true);
    const chat = await fs.readFile(path.join(dir, "formula-jon/chat-leads.jsonl"), "utf8");
    assert.match(chat, /Alex Patel/);
    await assert.rejects(fs.access(path.join(dir, "dss/leads.jsonl")));
    await assert.rejects(fs.access(path.join(dir, "leads.jsonl")));

    const duplicate = JSON.parse(chat.trim()) as Record<string, unknown>;
    const legacyOnly = {
      ...duplicate,
      conversationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      callId: "chat:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      name: "Legacy Adi",
      receivedAt: "2026-12-01T12:00:00.000Z",
    };
    const dssRow = {
      type: "lead",
      source: "phone",
      callId: "call-dss",
      name: "Jane Smith",
      phone: PHONE,
      receivedAt: "2026-12-10T12:00:00.000Z",
    };
    const mirraRow = {
      type: "callback",
      source: "website_chat",
      client: "mirra",
      callId: "chat:mirra",
      name: "Sam Taylor",
      receivedAt: "2026-12-09T12:00:00.000Z",
    };
    await writeLines(path.join(dir, "leads.jsonl"), [line(duplicate), line(legacyOnly), line(dssRow)]);
    await writeLines(path.join(dir, "dss/leads.jsonl"), [line(dssRow), line(mirraRow), line(duplicate)]);

    const closedMirra = await fetch(`${base}/mirra/leads`);
    const closedAdi = await fetch(`${base}/adi/leads`);
    assert.equal(closedMirra.status, 503);
    assert.equal(closedAdi.status, 503);

    process.env.LEADS_READ_TOKEN = "shared-token";
    const sharedMirra = await fetch(`${base}/mirra/leads`, { headers: { Authorization: "Bearer shared-token" } });
    const sharedAdi = await fetch(`${base}/adi/leads`, { headers: { Authorization: "Bearer shared-token" } });
    const sharedMirraBody = (await sharedMirra.json()) as { leads: Array<{ name?: string; client?: string }> };
    const sharedAdiBody = (await sharedAdi.json()) as { leads: Array<{ name?: string }> };
    assert.equal(sharedMirra.status, 200);
    assert.equal(sharedAdi.status, 200);
    assert.deepEqual(sharedMirraBody.leads.map((row) => row.name).sort(), ["Jane Smith", "Sam Taylor"]);
    assert.equal(sharedMirraBody.leads.some((row) => row.client === "adi" || row.name === "Alex Patel"), false);
    assert.deepEqual(sharedAdiBody.leads.map((row) => row.name).sort(), ["Alex Patel", "Legacy Adi"]);

    process.env.DSS_LEADS_READ_TOKEN = "dss-token";
    process.env.FORMULA_JON_LEADS_READ_TOKEN = "fj-token";
    assert.equal((await fetch(`${base}/mirra/leads`, { headers: { Authorization: "Bearer dss-token" } })).status, 200);
    assert.equal((await fetch(`${base}/adi/leads`, { headers: { Authorization: "Bearer fj-token" } })).status, 200);
    assert.equal((await fetch(`${base}/mirra/leads`, { headers: { Authorization: "Bearer fj-token" } })).status, 401);
    assert.equal((await fetch(`${base}/adi/leads`, { headers: { Authorization: "Bearer dss-token" } })).status, 401);
    assert.equal((await fetch(`${base}/mirra/leads`, { headers: { Authorization: "Bearer shared-token" } })).status, 401);
    assert.equal((await fetch(`${base}/adi/leads`, { headers: { Authorization: "Bearer shared-token" } })).status, 401);

    delete process.env.FORMULA_JON_LEADS_READ_TOKEN;
    delete process.env.LEADS_READ_TOKEN;
    assert.equal((await fetch(`${base}/mirra/leads`, { headers: { Authorization: "Bearer dss-token" } })).status, 200);
    assert.equal((await fetch(`${base}/adi/leads`)).status, 503);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    restoreEnv(saved);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Amber caller memory never returns an ADI or Formula Jon name", async () => {
  const dir = await tempDir("sep-memory-");
  try {
    const recent = new Date().toISOString();
    const later = new Date(Date.now() + 60_000).toISOString();
    await writeLines(path.join(dir, "dss/leads.jsonl"), [
      line({ type: "lead", name: "Jane Smith", phone: PHONE, receivedAt: recent }),
      line({ type: "lead", client: "adi", name: "Copied Adi", phone: PHONE, receivedAt: recent }),
    ]);
    await writeLines(path.join(dir, "dss/calls.jsonl"), [
      line({ type: "call_summary", callerName: "Older Jane", callerNumber: PHONE, startedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    await writeLines(path.join(dir, "leads.jsonl"), [
      line({ type: "lead", client: "adi", name: "Legacy Adi", phone: PHONE, receivedAt: recent }),
      line({ type: "lead", client: "formula_jon", name: "Legacy Jon", phone: PHONE, receivedAt: recent }),
      line({ type: "lead", name: "Root Dana", phone: "+447700900333", receivedAt: recent }),
    ]);
    await writeLines(path.join(dir, "formula-jon/leads.jsonl"), [
      line({ client: "formula_jon", name: "Priya Shah", phone: PHONE, receivedAt: recent }),
    ]);
    await writeLines(path.join(dir, "formula-jon/chat-leads.jsonl"), [
      line({ client: "adi", name: "Alex Patel", phone: PHONE, receivedAt: recent }),
    ]);
    await fs.writeFile(
      path.join(dir, "formula-jon/caller-names.json"),
      `${JSON.stringify({ [PHONE]: { name: "Formula Name", nameAt: later, lastHeardAt: later } })}\n`,
    );
    await writeLines(path.join(dir, "formula-jon-leads.jsonl"), [
      line({ client: "formula_jon", name: "Legacy Voice", phone: "+447700900444", receivedAt: recent }),
    ]);

    const amber = await lookupCallerMemory(PHONE, { dataDir: dir, timeoutMs: 2000 });
    assert.equal(amber?.name, "Jane Smith");
    assert.equal(await lookupCallerMemory("+447700900555", { dataDir: dir, timeoutMs: 2000 }), undefined);
    assert.equal((await lookupCallerMemory("+447700900333", { dataDir: dir, timeoutMs: 2000 }))?.name, "Root Dana");
    const onlyAdi = "+447700900777";
    await fs.appendFile(
      path.join(dir, "leads.jsonl"),
      `${line({ type: "lead", client: "adi", name: "Only Adi", phone: onlyAdi, receivedAt: recent })}\n`,
    );
    assert.equal(await lookupCallerMemory(onlyAdi, { dataDir: dir, timeoutMs: 2000 }), undefined);

    const formulaJon = await lookupCallerMemory(PHONE, {
      dataDir: dir,
      timeoutMs: 2000,
      leadsFile: path.join("formula-jon", "leads.jsonl"),
      callsFile: "formula-jon/calls.jsonl",
      namesFile: "formula-jon/caller-names.json",
    });
    assert.equal(formulaJon?.name, "Formula Name");
    const legacyVoice = await lookupCallerMemory("+447700900444", {
      dataDir: dir,
      timeoutMs: 2000,
      leadsFile: path.join("formula-jon", "leads.jsonl"),
      callsFile: "formula-jon/calls.jsonl",
      namesFile: "formula-jon/caller-names.json",
    });
    assert.equal(legacyVoice?.name, "Legacy Voice");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("retention is per business, with legacy root files still expiring", async () => {
  const dir = await tempDir("sep-retain-");
  const saved = remember(["DATA_RETENTION_DAYS", "DSS_DATA_RETENTION_DAYS", "FORMULA_JON_DATA_RETENTION_DAYS"]);
  process.env.DATA_RETENTION_DAYS = "30";
  process.env.DSS_DATA_RETENTION_DAYS = "10";
  process.env.FORMULA_JON_DATA_RETENTION_DAYS = "40";
  try {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const at = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
    await writeLines(path.join(dir, "dss/leads.jsonl"), [
      line({ type: "lead", name: "Old Dss", phone: "+447700900001", receivedAt: at(15) }),
      line({ type: "lead", name: "New Dss", phone: "+447700900002", receivedAt: at(5) }),
      line({ type: "lead", client: "adi", name: "Adi In Dss", phone: PHONE, receivedAt: at(1) }),
    ]);
    await writeLines(path.join(dir, "formula-jon/leads.jsonl"), [
      line({ client: "formula_jon", name: "Old Jon", phone: "+447700900003", receivedAt: at(45) }),
      line({ client: "formula_jon", name: "Kept Jon", phone: "+447700900004", receivedAt: at(35) }),
    ]);
    await writeLines(path.join(dir, "formula-jon/chat-leads.jsonl"), [
      line({ client: "adi", name: "Old Chat", phone: "+447700900005", receivedAt: at(45) }),
      line({ client: "adi", name: "Kept Chat", phone: "+447700900006", receivedAt: at(5) }),
    ]);
    await writeLines(path.join(dir, "leads.jsonl"), [
      line({ type: "lead", name: "Old Root", phone: "+447700900007", receivedAt: at(35) }),
      line({ type: "lead", name: "Kept Root", phone: "+447700900008", receivedAt: at(10) }),
      line({ type: "lead", client: "adi", name: "Root Adi", phone: PHONE, receivedAt: at(1) }),
    ]);
    await writeLines(path.join(dir, "formula-jon-leads.jsonl"), [
      line({ client: "formula_jon", name: "Old Legacy Jon", phone: "+447700900009", receivedAt: at(35) }),
    ]);
    await fs.writeFile(path.join(dir, "dss/calls.jsonl"), "not json dss\n");
    await fs.writeFile(path.join(dir, "formula-jon/calls.jsonl"), "not json fj\n");
    await fs.writeFile(path.join(dir, "calls.jsonl"), "not json root\n");

    await purgePersonalData({ dataDir: dir, now });

    const dssLeads = await fs.readFile(path.join(dir, "dss/leads.jsonl"), "utf8");
    assert.equal(dssLeads.includes("Old Dss"), false);
    assert.match(dssLeads, /New Dss/);
    assert.match(dssLeads, /Adi In Dss/);
    const dssNames = JSON.parse(await fs.readFile(path.join(dir, "dss/caller-names.json"), "utf8")) as Record<string, { name: string }>;
    assert.equal(dssNames["+447700900002"].name, "New Dss");
    assert.equal(JSON.stringify(dssNames).includes("Adi"), false);
    const fjLeads = await fs.readFile(path.join(dir, "formula-jon/leads.jsonl"), "utf8");
    assert.equal(fjLeads.includes("Old Jon"), false);
    assert.match(fjLeads, /Kept Jon/);
    const chat = await fs.readFile(path.join(dir, "formula-jon/chat-leads.jsonl"), "utf8");
    assert.equal(chat.includes("Old Chat"), false);
    assert.match(chat, /Kept Chat/);
    const fjNames = JSON.parse(await fs.readFile(path.join(dir, "formula-jon/caller-names.json"), "utf8")) as Record<
      string,
      { name: string }
    >;
    assert.equal(fjNames["+447700900004"].name, "Kept Jon");
    assert.equal(fjNames["+447700900006"], undefined);
    assert.equal(JSON.stringify(fjNames).includes("Kept Chat"), false);
    const root = await fs.readFile(path.join(dir, "leads.jsonl"), "utf8");
    assert.equal(root.includes("Old Root"), false);
    assert.match(root, /Kept Root/);
    assert.equal(await fs.readFile(path.join(dir, "formula-jon-leads.jsonl"), "utf8"), "");

    const dssMeta = await fs.readFile(path.join(dir, "dss/retention-meta.json"), "utf8");
    const fjMeta = await fs.readFile(path.join(dir, "formula-jon/retention-meta.json"), "utf8");
    const rootMeta = await fs.readFile(path.join(dir, "retention-meta.json"), "utf8");
    assert.notEqual(dssMeta, fjMeta);
    assert.notEqual(dssMeta, rootMeta);
    assert.equal(dssMeta.includes("not json"), false);

    const later = new Date(now.getTime() + 11 * DAY);
    await purgePersonalData({ dataDir: dir, now: later });
    assert.equal((await fs.readFile(path.join(dir, "dss/calls.jsonl"), "utf8")).includes("not json dss"), false);
    assert.match(await fs.readFile(path.join(dir, "formula-jon/calls.jsonl"), "utf8"), /not json fj/);
    assert.match(await fs.readFile(path.join(dir, "calls.jsonl"), "utf8"), /not json root/);
  } finally {
    restoreEnv(saved);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("webhook secrets bind to the dialled business when they differ", async () => {
  const saved = remember([
    "XAI_API_KEY",
    "XAI_WEBHOOK_SECRET",
    "DSS_XAI_WEBHOOK_SECRET",
    "FORMULA_JON_WEBHOOK_SECRET",
    "FORMULA_JON_TWILIO_NUMBER",
    "DSS_PHONE_NUMBER",
  ]);
  delete process.env.XAI_API_KEY;
  delete process.env.DSS_XAI_WEBHOOK_SECRET;
  process.env.XAI_WEBHOOK_SECRET = "amber-secret";
  process.env.FORMULA_JON_TWILIO_NUMBER = "+441737000111";
  delete process.env.FORMULA_JON_WEBHOOK_SECRET;

  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  let n = 0;

  const post = (secret: string, to?: string) => {
    n += 1;
    const payload = JSON.stringify({
      type: "realtime.call.incoming",
      data: {
        call_id: `sep-${n}`,
        sip_headers: [
          ...(to ? [{ name: "To", value: to }] : []),
          { name: "From", value: "<sip:+447700900000@pstn.twilio.com>" },
        ],
      },
    });
    const id = `msg_${n}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
      .createHmac("sha256", Buffer.from(secret, "binary"))
      .update(`${id}.${timestamp}.${payload}`)
      .digest("base64");
    return fetch(`${base}/webhooks/xai/incoming`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
      },
      body: payload,
    });
  };

  const dss = "<sip:+442081941993@sip.voice.x.ai>";
  const fj = "<sip:+441737000111@sip.voice.x.ai>";
  const unknown = "<sip:+441189999999@sip.voice.x.ai>";

  try {
    assert.equal((await post("amber-secret", dss)).status, 200);
    assert.equal((await post("amber-secret", fj)).status, 200);
    assert.equal((await post("amber-secret")).status, 200);

    process.env.FORMULA_JON_WEBHOOK_SECRET = "amber-secret";
    assert.equal((await post("amber-secret", fj)).status, 200);

    process.env.FORMULA_JON_WEBHOOK_SECRET = "fj-secret";
    assert.equal((await post("amber-secret", dss)).status, 200);
    assert.equal((await post("amber-secret", unknown)).status, 200);
    assert.equal((await post("amber-secret")).status, 200);
    assert.equal((await post("fj-secret", fj)).status, 200);
    assert.equal((await post("fj-secret", dss)).status, 401);
    assert.equal((await post("amber-secret", fj)).status, 401);
    assert.equal((await post("fj-secret", unknown)).status, 401);
    assert.equal((await post("fj-secret")).status, 401);

    process.env.DSS_XAI_WEBHOOK_SECRET = "dss-override";
    assert.equal((await post("dss-override", dss)).status, 200);
    assert.equal((await post("amber-secret", dss)).status, 401);
    assert.equal((await post("fj-secret", fj)).status, 200);
    assert.equal((await post("dss-override", fj)).status, 401);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    restoreEnv(saved);
  }
});

test("email sender and transport fall back, then follow each business override", async () => {
  const saved = remember([
    "NOTIFY_FROM_EMAIL",
    "NOTIFY_TO_EMAIL",
    "RESEND_API_KEY",
    "RESEND_FROM_EMAIL",
    "EMAIL_WEBHOOK_URL",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_SECURE",
    "SMTP_USER",
    "SMTP_PASS",
    "DSS_NOTIFY_FROM_EMAIL",
    "DSS_EMAIL_WEBHOOK_URL",
    "DSS_SMTP_HOST",
    "DSS_SMTP_PORT",
    "DSS_SMTP_SECURE",
    "DSS_SMTP_USER",
    "DSS_SMTP_PASS",
    "FORMULA_JON_NOTIFY_FROM_EMAIL",
    "FORMULA_JON_EMAIL_WEBHOOK_URL",
    "FORMULA_JON_SMTP_HOST",
    "FORMULA_JON_NOTIFY_BCC_EMAIL",
    "ADI_NOTIFY_BCC_EMAIL",
    "RECEPTIONIST_NOTIFY_FROM_EMAIL",
    "RECEPTIONIST_EMAIL_WEBHOOK_URL",
    "RECEPTIONIST_SMTP_HOST",
    "RECEPTIONIST_ADMIN_COPY_EMAIL",
    "ADMIN_EMAIL",
    "ADMIN_APPROVAL_EMAIL",
    "DUALCONTROL_API_BASE",
    "ADI_DUALCONTROL_API_BASE",
  ]);
  const clear = [
    "DSS_NOTIFY_FROM_EMAIL",
    "DSS_EMAIL_WEBHOOK_URL",
    "DSS_SMTP_HOST",
    "DSS_SMTP_PORT",
    "DSS_SMTP_SECURE",
    "DSS_SMTP_USER",
    "DSS_SMTP_PASS",
    "FORMULA_JON_NOTIFY_FROM_EMAIL",
    "FORMULA_JON_EMAIL_WEBHOOK_URL",
    "FORMULA_JON_SMTP_HOST",
    "FORMULA_JON_NOTIFY_BCC_EMAIL",
    "ADI_NOTIFY_BCC_EMAIL",
    "RECEPTIONIST_NOTIFY_FROM_EMAIL",
    "RECEPTIONIST_EMAIL_WEBHOOK_URL",
    "RECEPTIONIST_SMTP_HOST",
    "RECEPTIONIST_ADMIN_COPY_EMAIL",
    "ADMIN_EMAIL",
    "ADMIN_APPROVAL_EMAIL",
    "DUALCONTROL_API_BASE",
    "SMTP_HOST",
    "SMTP_USER",
    "SMTP_PASS",
    "RESEND_API_KEY",
    "RESEND_FROM_EMAIL",
  ];
  for (const name of clear) delete process.env[name];
  process.env.NOTIFY_FROM_EMAIL = "amber@example.test";
  process.env.NOTIFY_TO_EMAIL = "grant@example.com";
  process.env.EMAIL_WEBHOOK_URL = "https://example.test/shared";
  process.env.SMTP_PORT = "587";
  process.env.SMTP_SECURE = "false";
  process.env.ADI_DUALCONTROL_API_BASE = "https://adi.example/api";

  const posts: Array<{ url: string; body: { from?: string; to?: string; bcc?: string } }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) as { from?: string; bcc?: string } });
    return new Response("ok", { status: 202 });
  }) as typeof fetch;

  const amber: LeadRecord = { type: "lead", callId: "c1", receivedAt: "2026-12-01T00:00:00.000Z", name: "Jane" };
  const adi: LeadRecord = { ...amber, client: "adi", callId: "c2" };
  const voice: LeadRecord = { ...amber, client: "formula_jon", callId: "c3" };

  try {
    await notifyGrant(amber);
    await notifyGrant(adi, { to: config.adiNotifyToEmail, bcc: config.adiNotifyBccEmail || undefined });
    await notifyGrant(voice, { to: config.formulaJonNotifyToEmail, bcc: config.formulaJonNotifyBccEmail || undefined });
    await deliverEmail({
      business: "receptionist",
      subject: "Receptionist",
      text: "hello",
      record: { type: "usage_alert" },
      to: "school@example.com",
      logContext: { type: "usage_alert" },
    });
    assert.deepEqual(posts.map((post) => post.url), Array(4).fill("https://example.test/shared"));
    assert.deepEqual(posts.map((post) => post.body.from), Array(4).fill("amber@example.test"));
    assert.equal(posts[1].body.bcc, "grant@example.com");
    assert.equal(posts[2].body.bcc, "grant@example.com");
    assert.equal(posts[0].body.bcc, undefined);

    posts.length = 0;
    process.env.DSS_NOTIFY_FROM_EMAIL = "dss@example.test";
    process.env.DSS_EMAIL_WEBHOOK_URL = "https://example.test/dss";
    process.env.FORMULA_JON_NOTIFY_FROM_EMAIL = "fj@example.test";
    process.env.FORMULA_JON_EMAIL_WEBHOOK_URL = "https://example.test/fj";
    process.env.RECEPTIONIST_NOTIFY_FROM_EMAIL = "reception@example.test";
    process.env.RECEPTIONIST_EMAIL_WEBHOOK_URL = "https://example.test/reception";
    await notifyGrant(amber);
    await notifyGrant(adi, { to: config.adiNotifyToEmail, bcc: config.adiNotifyBccEmail || undefined });
    await deliverEmail({
      business: "receptionist",
      subject: "Receptionist",
      text: "hello",
      record: { type: "usage_alert" },
      to: "school@example.com",
      logContext: { type: "usage_alert" },
    });
    assert.deepEqual(posts.map((post) => [post.url, post.body.from]), [
      ["https://example.test/dss", "dss@example.test"],
      ["https://example.test/fj", "fj@example.test"],
      ["https://example.test/reception", "reception@example.test"],
    ]);
    assert.equal(posts[1].body.bcc, "grant@example.com");

    delete process.env.EMAIL_WEBHOOK_URL;
    delete process.env.DSS_EMAIL_WEBHOOK_URL;
    delete process.env.FORMULA_JON_EMAIL_WEBHOOK_URL;
    delete process.env.RECEPTIONIST_EMAIL_WEBHOOK_URL;
    process.env.SMTP_HOST = "smtp.shared.test";
    process.env.SMTP_USER = "shared-user";
    process.env.SMTP_PASS = "shared-pass";
    process.env.DSS_SMTP_HOST = "smtp.dss.test";
    process.env.DSS_SMTP_PORT = "2525";
    process.env.DSS_SMTP_SECURE = "true";
    process.env.DSS_SMTP_USER = "dss-user";
    process.env.DSS_SMTP_PASS = "dss-pass";
    process.env.RECEPTIONIST_SMTP_HOST = "smtp.reception.test";

    const sent: Array<{ from?: string; bcc?: string }> = [];
    const transports: Array<{ host?: string; port?: number; secure?: boolean; auth?: { user?: string } }> = [];
    const mocked = test.mock.method(nodemailer, "createTransport", (options: Record<string, unknown>) => {
      transports.push(options as { host?: string; port?: number; secure?: boolean; auth?: { user?: string } });
      return {
        sendMail: async (message: { from?: string; bcc?: string }) => {
          sent.push(message);
        },
      } as ReturnType<typeof nodemailer.createTransport>;
    });
    try {
      await notifyGrant(amber);
      await notifyGrant(voice, { to: "info@formulajondrivingschool.co.uk", bcc: config.formulaJonNotifyBccEmail || undefined });
      await deliverEmail({
        business: "receptionist",
        subject: "Receptionist",
        text: "hello",
        record: { type: "usage_alert" },
        to: "school@example.com",
        logContext: { type: "usage_alert" },
      });
    } finally {
      mocked.mock.restore();
    }
    assert.equal(transports[0]?.host, "smtp.dss.test");
    assert.equal(transports[0]?.port, 2525);
    assert.equal(transports[0]?.secure, true);
    assert.equal(transports[0]?.auth?.user, "dss-user");
    assert.equal(sent[0]?.from, "dss@example.test");
    assert.equal(transports[1]?.host, "smtp.shared.test");
    assert.equal(transports[1]?.port, 587);
    assert.equal(transports[1]?.secure, false);
    assert.equal(sent[1]?.from, "fj@example.test");
    assert.equal(sent[1]?.bcc, "grant@example.com");
    assert.equal(transports[2]?.host, "smtp.reception.test");
    assert.equal(sent[2]?.from, "reception@example.test");

    assert.equal(mailProfile("dss").from, "dss@example.test");
    assert.equal(receptionistConfig.adminCopyEmail, "grant@example.com");
    assert.equal(receptionistConfig.adminFallbackEmail, "grant@example.com");
    process.env.RECEPTIONIST_ADMIN_COPY_EMAIL = "ops@example.com";
    assert.equal(receptionistConfig.adminCopyEmail, "ops@example.com");
    assert.equal(receptionistConfig.adminFallbackEmail, "ops@example.com");
    process.env.ADMIN_EMAIL = "admin@example.com";
    assert.equal(receptionistConfig.adminFallbackEmail, "admin@example.com");

    const alerts: UsageAlerts = {
      applied: true,
      eighty: true,
      cap: false,
      spendingLimit: false,
      trialCard: false,
      usedMinutes: 80,
      consumedMinutes: 80,
      remainingMinutes: 20,
      overageMinutes: 0,
      overagePence: 0,
      overageRatePence: 12,
    };
    let usageBcc = "";
    await dispatchUsageAlerts(alerts, {
      schoolName: "Test School",
      schoolEmails: ["school@example.com"],
      now: new Date("2026-12-15T12:00:00.000Z"),
      send: async (message) => {
        usageBcc = message.bcc ?? "";
      },
    });
    assert.equal(usageBcc, "ops@example.com");

    assert.equal(receptionistConfig.dualControlApiBase, "https://adiapp-backend.onrender.com/api");
    assert.equal(config.adiDualControlApiBase, "https://adi.example/api");
    process.env.DUALCONTROL_API_BASE = "https://reception.example/api";
    assert.equal(receptionistConfig.dualControlApiBase, "https://reception.example/api");
    assert.equal(config.adiDualControlApiBase, "https://adi.example/api");
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(saved);
  }
});

test("selectVoiceClient routes only the Formula Jon number away from Amber", () => {
  const saved = remember(["FORMULA_JON_TWILIO_NUMBER", "DSS_PHONE_NUMBER"]);
  delete process.env.DSS_PHONE_NUMBER;
  const rows: Array<{ to: string | undefined; number: string | undefined; expect: "amber" | "formula_jon" }> = [
    { to: "<sip:+442081941993@sip.voice.x.ai>", number: "+441737000111", expect: "amber" },
    { to: undefined, number: "+441737000111", expect: "amber" },
    { to: "<sip:+441189999999@sip.voice.x.ai>", number: "+441737000111", expect: "amber" },
    { to: "<sip:+441737000111@sip.voice.x.ai>", number: "+441737000111", expect: "formula_jon" },
    { to: "sip:+441737000111@sip.voice.x.ai", number: "+441737000111", expect: "formula_jon" },
    { to: "<sip:+441737000111@sip.voice.x.ai>", number: undefined, expect: "amber" },
  ];
  try {
    for (const row of rows) {
      if (row.number === undefined) delete process.env.FORMULA_JON_TWILIO_NUMBER;
      else process.env.FORMULA_JON_TWILIO_NUMBER = row.number;
      assert.equal(selectVoiceClient(row.to), row.expect, `${row.to ?? "missing"} / ${row.number ?? "unset"}`);
    }
  } finally {
    restoreEnv(saved);
  }
});
