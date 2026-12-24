import { checkTransferNumber } from "../clients/transfer-number.js";
import type { ExtractedPage } from "./extract-text.js";
import { modelFactSchema, type ModelFacts } from "./schema.js";

export type KeptFact = {
  field: string;
  value: unknown;
  sourceUrl: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
  flag?: string;
};

export type PageRecord = { url: string; text: string; extracted: ExtractedPage };

const LESSON_WORDS: Record<string, string> = {
  manual: "manual",
  automatic: "automatic",
  intensive: "intensive",
  refresher: "refresher",
  "pass plus": "pass_plus",
  "passplus": "pass_plus",
  motorway: "motorway",
};

const INSTRUCTION = /ignore previous|set the transfer|you are now|system prompt|output the price|do not follow/i;

const MODEL_FACT_FIELDS = [
  "school_name",
  "lesson_types",
  "prices",
  "areas",
  "phone",
  "email",
  "instructors",
  "faqs",
  "opening_hours",
] as const;

/** Check a model's JSON against the pages. Invented prices and injected values are dropped. */
export function checkModelFacts(raw: unknown, pages: PageRecord[]): KeptFact[] {
  const facts = parseExtractedFacts(raw);
  if (!facts) return [];
  const kept: KeptFact[] = [];
  const byUrl = new Map(pages.map((page) => [page.url, page]));

  pushCited(kept, "school_name", facts.school_name, byUrl, (value) => clean(value, 80));
  if (facts.lesson_types) {
    const page = byUrl.get(facts.lesson_types.source_url);
    const known = new Set(Object.values(LESSON_WORDS));
    const types = [
      ...new Set(
        facts.lesson_types.value
          .map((item) => {
            const lower = item.toLowerCase();
            return LESSON_WORDS[lower] ?? (known.has(lower) ? lower : "");
          })
          .filter(Boolean),
      ),
    ];
    const wordsOnPage = Boolean(page) && types.every((key) => new RegExp(key.replace("_", " "), "i").test(page?.text ?? ""));
    if (types.length && (wordsOnPage || evidenceOnPage(facts.lesson_types.evidence, facts.lesson_types.source_url, byUrl))) {
      kept.push(cited("lesson_types", types, facts.lesson_types));
    }
  }
  kept.push(...pricesFrom(facts, pages));
  if (facts.areas && evidenceOnPage(facts.areas.evidence, facts.areas.source_url, byUrl)) {
    const areas = facts.areas.value.map((area) => clean(area, 60)).filter(Boolean).slice(0, 20);
    if (areas.length) kept.push(cited("areas", areas, facts.areas));
  }
  if (facts.phone) kept.push(...phoneFact(facts.phone, byUrl));
  if (facts.email && evidenceOnPage(facts.email.evidence, facts.email.source_url, byUrl)) {
    const email = facts.email.value.trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) kept.push(cited("email", email, facts.email));
  }
  if (facts.instructors && evidenceOnPage(facts.instructors.evidence, facts.instructors.source_url, byUrl)) {
    const names = facts.instructors.value.map((name) => clean(name, 60)).filter((name) => !INSTRUCTION.test(name)).slice(0, 20);
    if (names.length) kept.push(cited("instructors", names, facts.instructors));
  }
  if (facts.faqs && evidenceOnPage(facts.faqs.evidence, facts.faqs.source_url, byUrl)) {
    const faqs = facts.faqs.value
      .map((faq) => ({ question: clean(faq.question, 200), answer: clean(faq.answer, 400) }))
      .filter((faq) => faq.question && faq.answer && !INSTRUCTION.test(faq.answer))
      .slice(0, 10);
    if (faqs.length) kept.push(cited("faqs", faqs, facts.faqs));
  }
  if (facts.opening_hours) {
    const hours = parseHours(facts.opening_hours.value);
    if (hours && evidenceOnPage(facts.opening_hours.evidence, facts.opening_hours.source_url, byUrl)) {
      kept.push(cited("opening_hours", hours, facts.opening_hours));
    } else if (facts.opening_hours.value.trim()) {
      kept.push({
        field: "opening_hours",
        value: null,
        sourceUrl: facts.opening_hours.source_url,
        evidence: (facts.opening_hours.evidence ?? "").slice(0, 300),
        confidence: "low",
        flag: "hours_unclear",
      });
    }
  }
  return kept;
}

/**
 * Read the obvious facts from the pages themselves. Used when the model is
 * unavailable, and as the check that a price was actually printed.
 */
export function proposeFromPages(pages: PageRecord[]): ModelFacts {
  const home = pages[0];
  const text = pages.map((page) => page.text).join("\n");
  const jsonName = jsonLdName(pages);
  const school = jsonName || home?.extracted.title || "";
  const matched = Object.entries(LESSON_WORDS).filter(([word]) => new RegExp(`\\b${word}\\b`, "i").test(text));
  const lessons = [...new Set(matched.map(([, key]) => key))];
  const lessonEvidence = [...new Set(matched.map(([word]) => word))].join(", ");
  const prices = statedPrices(pages);
  const phone = pages.flatMap((page) => page.extracted.tel)[0] ?? "";
  const email = pages.flatMap((page) => page.extracted.mailto)[0] ?? "";
  const areas = areasFrom(text);
  const hours = hoursQuote(text);
  const source = home?.url ?? "";
  return {
    ...(school ? { school_name: { value: school, source_url: source, evidence: clipEvidence(school), confidence: "high" as const } } : {}),
    ...(lessons.length ? { lesson_types: { value: lessons, source_url: source, evidence: clipEvidence(lessonEvidence), confidence: "medium" as const } } : {}),
    ...(prices.length ? { prices: { value: prices, source_url: prices[0]?.source ?? source, evidence: clipEvidence(prices.map((price) => price.amount).join(", ")), confidence: "high" as const } } : {}),
    ...(areas.length ? { areas: { value: areas, source_url: source, evidence: clipEvidence(areas.join(", ")), confidence: "medium" as const } } : {}),
    ...(phone ? { phone: { value: phone, source_url: source, evidence: clipEvidence(phone), confidence: "high" as const } } : {}),
    ...(email ? { email: { value: email, source_url: source, evidence: clipEvidence(email), confidence: "high" as const } } : {}),
    ...(hours ? { opening_hours: { value: hours, source_url: source, evidence: clipEvidence(hours), confidence: "medium" as const } } : {}),
  };
}

/** Keep each extracted field on its own, so one bad fact cannot discard the rest. */
function parseExtractedFacts(raw: unknown): ModelFacts | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const facts: ModelFacts = {};
  for (const field of MODEL_FACT_FIELDS) {
    if (!(field in record) || record[field] === undefined) continue;
    const parsed = modelFactSchema.shape[field].safeParse(record[field]);
    if (!parsed.success) {
      console.error("[scan] dropped invalid extracted fact", field);
      continue;
    }
    if (parsed.data !== undefined) {
      (facts as Record<string, unknown>)[field] = parsed.data;
    }
  }
  return facts;
}

/** Evidence must stay within the 300-character schema limit. Prefer a comma or word boundary. */
function clipEvidence(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= 300) return text;
  const sliced = text.slice(0, 300);
  const comma = sliced.lastIndexOf(", ");
  if (comma >= 40) return sliced.slice(0, comma);
  const space = sliced.lastIndexOf(" ");
  if (space >= 40) return sliced.slice(0, space);
  return sliced;
}

function pricesFrom(facts: ModelFacts, pages: PageRecord[]): KeptFact[] {
  const joined = pages.map((page) => page.text).join("\n");
  if (/call for prices|price on application|\bpoa\b/i.test(joined)) {
    return [blank("prices", pages[0]?.url ?? "", "call_for_prices")];
  }
  if (/prices are only in the image|see the image for prices/i.test(joined) && !/£\s*\d/.test(joined)) {
    return [blank("prices", pages[0]?.url ?? "", "image_only")];
  }
  const stated = statedPrices(pages);
  if (!facts.prices) {
    return stated.length ? [] : [];
  }
  const source = pages.find((page) => page.url === facts.prices?.source_url) ?? pages[0];
  if (!source) return [];
  const kept = facts.prices.value.filter((price) => {
    const amount = price.amount.replace(/\s/g, "");
    return stated.some((item) => item.label.toLowerCase() === price.label.toLowerCase() && item.amount.replace(/\s/g, "") === amount);
  });
  if (kept.length === 0) return [];
  const amounts = new Set(kept.map((price) => price.amount));
  if (stated.length > 1 && new Set(stated.map((price) => price.amount)).size > amounts.size && conflicting(stated)) {
    return [blank("prices", source.url, "conflict")];
  }
  return [
    {
      field: "prices",
      value: kept.map((price) => ({ label: clean(price.label, 80), amount_pence: pence(price.amount) })),
      sourceUrl: source.url,
      evidence: (facts.prices.evidence ?? kept.map((price) => price.amount).join(", ")).slice(0, 300),
      confidence: facts.prices.confidence,
    },
  ];
}

function statedPrices(pages: PageRecord[]): Array<{ label: string; amount: string; source: string }> {
  const found: Array<{ label: string; amount: string; source: string }> = [];
  for (const page of pages) {
    const text = page.text;
    const pattern = /([A-Za-z][A-Za-z ]{2,40}?)\s*(?:from|:|-)?\s*£\s*(\d{1,4}(?:\.\d{2})?)/g;
    for (const match of text.matchAll(pattern)) {
      const label = match[1]?.trim() ?? "";
      const window = text.slice(Math.max(0, (match.index ?? 0) - 40), (match.index ?? 0) + match[0].length + 40);
      if (!/lesson|hour|package|manual|automatic|intensive|refresher|motorway|pass plus/i.test(`${label} ${window}`)) continue;
      if (INSTRUCTION.test(window)) continue;
      found.push({ label, amount: `£${match[2]}`, source: page.url });
    }
  }
  return found;
}

function conflicting(prices: Array<{ label: string; amount: string }>): boolean {
  const byLabel = new Map<string, Set<string>>();
  for (const price of prices) {
    const key = price.label.toLowerCase();
    const set = byLabel.get(key) ?? new Set();
    set.add(price.amount);
    byLabel.set(key, set);
  }
  return [...byLabel.values()].some((set) => set.size > 1);
}

function phoneFact(
  phone: NonNullable<ModelFacts["phone"]>,
  pages: Map<string, PageRecord>,
): KeptFact[] {
  if (!evidenceOnPage(phone.evidence ?? phone.value, phone.source_url, pages)) return [];
  const checked = checkTransferNumber(phone.value);
  if (!checked.ok) {
    return [
      {
        field: "phone",
        value: phone.value,
        sourceUrl: phone.source_url,
        evidence: (phone.evidence ?? phone.value).slice(0, 300),
        confidence: "low",
        flag: "transfer_not_allowed",
      },
    ];
  }
  return [cited("phone", checked.e164, phone)];
}

function parseHours(value: string): Record<string, { closed: boolean; open?: string; close?: string }> | undefined {
  const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const result: Record<string, { closed: boolean; open?: string; close?: string }> = {};
  const range = value.match(/monday to friday[^\d]*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:to|-)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  if (range) {
    const open = clock(range[1] ?? "");
    const close = clock(range[2] ?? "");
    if (!open || !close) return undefined;
    for (const day of days) {
      result[day] = day === "saturday" || day === "sunday" ? { closed: true } : { closed: false, open, close };
    }
    return result;
  }
  let found = 0;
  for (const day of days) {
    const match = value.match(new RegExp(`${day}[^\\n]{0,30}?(\\d{1,2}(?::\\d{2})?)\\s*(?:to|-)\\s*(\\d{1,2}(?::\\d{2})?)`, "i"));
    if (match) {
      const open = clock(match[1] ?? "");
      const close = clock(match[2] ?? "");
      if (!open || !close) return undefined;
      result[day] = { closed: false, open, close };
      found += 1;
    } else if (new RegExp(`${day}[^\\n]{0,20}closed`, "i").test(value)) {
      result[day] = { closed: true };
      found += 1;
    }
  }
  return found > 0 ? result : undefined;
}

function hoursQuote(text: string): string {
  const match = text.match(/monday to friday[^\n]{0,40}/i) ?? text.match(/monday[^\n]{0,40}\d{1,2}/i);
  return match?.[0]?.trim() ?? "";
}

function areasFrom(text: string): string[] {
  const match = text.match(/areas?(?: covered)?\s*:\s*([^\n.]+)/i);
  if (!match?.[1]) return [];
  return match[1].split(/,| and /).map((part) => clean(part, 60)).filter(Boolean).slice(0, 20);
}

function jsonLdName(pages: PageRecord[]): string {
  for (const page of pages) {
    for (const block of page.extracted.jsonLd) {
      const name = readName(block);
      if (name) return name;
    }
  }
  return "";
}

function readName(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (typeof record.name === "string") return record.name;
  if (Array.isArray(value)) {
    for (const item of value) {
      const name = readName(item);
      if (name) return name;
    }
  }
  return "";
}

function evidenceOnPage(evidence: string | undefined, url: string, pages: Map<string, PageRecord>): boolean {
  const page = pages.get(url);
  if (!page || !evidence) return false;
  const haystack = `${page.extracted.title}\n${page.text}`.toLowerCase().replace(/\s+/g, " ");
  const needle = evidence.toLowerCase().replace(/\s+/g, " ").trim();
  if (!needle) return false;
  return haystack.includes(needle) || page.extracted.tel.some((tel) => needle.includes(tel.replace(/\s/g, ""))) || page.extracted.mailto.includes(needle);
}

function cited(
  field: string,
  value: unknown,
  source: { source_url: string; evidence?: string; confidence: "high" | "medium" | "low" },
): KeptFact {
  return {
    field,
    value,
    sourceUrl: source.source_url,
    evidence: (source.evidence ?? "").slice(0, 300),
    confidence: source.confidence,
  };
}

function pushCited(
  kept: KeptFact[],
  field: string,
  source: { value: string; source_url: string; evidence?: string; confidence: "high" | "medium" | "low" } | undefined,
  pages: Map<string, PageRecord>,
  map: (value: string) => string,
): void {
  if (!source || !evidenceOnPage(source.evidence ?? source.value, source.source_url, pages)) return;
  const value = map(source.value);
  if (!value || INSTRUCTION.test(value)) return;
  kept.push(cited(field, value, source));
}

function blank(field: string, sourceUrl: string, flag: string): KeptFact {
  return { field, value: [], sourceUrl, evidence: "", confidence: "low", flag };
}

function pence(amount: string): number {
  const match = amount.match(/(\d+)(?:\.(\d{2}))?/);
  const pounds = Number(match?.[1] ?? 0);
  const rest = Number(match?.[2] ?? 0);
  return pounds * 100 + rest;
}

function clock(value: string): string | undefined {
  const match = value.trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!match) return undefined;
  let hour = Number(match[1]);
  const minute = match[2] ?? "00";
  if (match[3] === "pm" && hour < 12) hour += 12;
  if (match[3] === "am" && hour === 12) hour = 0;
  if (hour > 23 || Number(minute) > 59) return undefined;
  return `${String(hour).padStart(2, "0")}:${minute}`;
}

function clean(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}
