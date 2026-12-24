/** A school's rule for callers who already have a practical test booked soon. */

import { zonedClock } from "../../london-time.js";

export const SHORT_NOTICE_POLICIES = ["allow", "assessment_required", "decline"] as const;
export type ShortNoticePolicy = (typeof SHORT_NOTICE_POLICIES)[number];
export const DEFAULT_SHORT_NOTICE_WEEKS = 6;

type Rule = { short_notice_test_weeks?: number | null; short_notice_test_policy?: ShortNoticePolicy };

export function isShortNoticeWeeks(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 12;
}

export function isShortNoticePolicy(value: unknown): value is ShortNoticePolicy {
  return (SHORT_NOTICE_POLICIES as readonly unknown[]).includes(value);
}

/** The rule in force, or undefined when the school accepts short-notice tests as normal. */
export function shortNoticeRule(facts: Rule): { weeks: number; policy: "assessment_required" | "decline" } | undefined {
  const policy = facts.short_notice_test_policy;
  const weeks = facts.short_notice_test_weeks;
  if ((policy !== "assessment_required" && policy !== "decline") || !isShortNoticeWeeks(weeks)) return undefined;
  return { weeks, policy };
}

/**
 * A full test date decides it. Without one (such as "next month") the receptionist's own answer is used.
 */
export function isShortNoticeTest(args: Record<string, unknown>, facts: Rule, now: Date): boolean {
  const rule = shortNoticeRule(facts);
  if (!rule) return false;
  const text = typeof args.test_date === "string" ? args.test_date.trim() : "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const test = Date.parse(`${text}T00:00:00Z`);
    const today = Date.parse(`${zonedClock(now, "Europe/London").isoDate}T00:00:00Z`);
    if (!Number.isNaN(test)) {
      const days = Math.round((test - today) / 86_400_000);
      return days >= 0 && days <= rule.weeks * 7;
    }
  }
  return args.short_notice_test === true;
}
