import { callerNumberFrom } from "../caller-number.js";
import { encryptionKeyFromEncoded } from "./db/crypto.js";
import { assertPoolerMode } from "./db/pool.js";
import { parseOverage, parseTopupPrices } from "./plans.js";

/**
 * Receptionist settings. Read on use, so a test can set an environment
 * variable and see it. Nothing here is required while RECEPTIONIST_ENABLED
 * is off, which is the default, so the existing deploy keeps starting.
 *
 * Stripe and Twilio variables are read here but are not required to boot the
 * database and the per-client call path. Those features check them when they
 * start (later milestones).
 */
export const receptionistConfig = {
  get enabled(): boolean {
    return boolEnv("RECEPTIONIST_ENABLED", false);
  },
  get databaseUrl(): string {
    return process.env.DATABASE_URL?.trim() ?? "";
  },
  encryptionKey(): Buffer {
    return encryptionKeyFromEncoded(process.env.APP_ENCRYPTION_KEY ?? "");
  },
  get sessionSecret(): string {
    return process.env.SESSION_SECRET?.trim() ?? "";
  },
  get approvalSigningSecret(): string {
    return process.env.APPROVAL_SIGNING_SECRET?.trim() ?? "";
  },
  get adminEmail(): string {
    return process.env.ADMIN_EMAIL?.trim() ?? "";
  },
  get adminApprovalEmail(): string {
    return process.env.ADMIN_APPROVAL_EMAIL?.trim() ?? "";
  },
  /**
   * Copy address for receptionist admin fallback and usage-alert BCC.
   * Unset uses NOTIFY_TO_EMAIL. An empty value sends no copy.
   */
  get adminCopyEmail(): string {
    const raw = process.env.RECEPTIONIST_ADMIN_COPY_EMAIL;
    if (raw === undefined) return process.env.NOTIFY_TO_EMAIL?.trim() || "";
    return raw.trim();
  },
  /** Admin notice address: admin inbox, approval inbox, then the copy address. */
  get adminFallbackEmail(): string {
    return this.adminEmail || this.adminApprovalEmail || this.adminCopyEmail || "";
  },
  get stripeSecretKey(): string {
    return process.env.STRIPE_SECRET_KEY?.trim() ?? "";
  },
  get stripeWebhookSecret(): string {
    return process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  },
  get stripePriceEntry(): string {
    return process.env.STRIPE_PRICE_ENTRY?.trim() ?? "";
  },
  get stripePricePlan200(): string {
    return process.env.STRIPE_PRICE_PLAN200?.trim() ?? "";
  },
  get stripePricePlan300(): string {
    return process.env.STRIPE_PRICE_PLAN300?.trim() ?? "";
  },
  get stripeAllowPromoCodes(): boolean {
    return boolEnv("STRIPE_ALLOW_PROMO_CODES", false);
  },
  get stripePortalConfigurationId(): string {
    return process.env.STRIPE_PORTAL_CONFIGURATION_ID?.trim() ?? "";
  },
  get topupPricesConfirmed(): boolean {
    return boolEnv("TOPUP_PRICES_CONFIRMED", true);
  },
  get topupExpiryDays(): number {
    return intEnv("TOPUP_EXPIRY_DAYS", 90, 1, 3650);
  },
  get numberType(): "local" | "mobile" {
    return process.env.NUMBER_TYPE?.trim().toLowerCase() === "mobile" ? "mobile" : "local";
  },
  get numberFallbackType(): string {
    return process.env.NUMBER_FALLBACK_TYPE?.trim() || "mobile";
  },
  get localAreaCodes(): string[] {
    const raw = process.env.LOCAL_AREA_CODES?.trim();
    if (!raw) return ["01737"];
    return splitList(raw);
  },
  get numberReleaseGraceDays(): number {
    return intEnv("NUMBER_RELEASE_GRACE_DAYS", 30, 0, 3650);
  },
  get paymentFailedGraceDays(): number {
    return intEnv("PAYMENT_FAILED_GRACE_DAYS", 7, 0, 3650);
  },
  get failedPaymentNumberHoldDays(): number {
    return intEnv("FAILED_PAYMENT_NUMBER_HOLD_DAYS", 30, 0, 3650);
  },
  get trialNumberHoldDays(): number {
    return intEnv("TRIAL_NUMBER_HOLD_DAYS", 1, 0, 3650);
  },
  get numberPoolHoldDays(): number {
    return intEnv("NUMBER_POOL_HOLD_DAYS", 30, 0, 3650);
  },
  get numberPoolEnabled(): boolean {
    return boolEnv("NUMBER_POOL_ENABLED", true);
  },
  get maxNumberPurchasesPerDay(): number {
    return intEnv("MAX_NUMBER_PURCHASES_PER_DAY", 3, 0, 100);
  },
  get maxConcurrentCallsPerClient(): number {
    return intEnv("MAX_CONCURRENT_CALLS_PER_CLIENT", 2, 1, 20);
  },
  get maxCallSeconds(): number {
    return intEnv("MAX_CALL_SECONDS", 900, 30, 7200);
  },
  get defaultRetentionDays(): number {
    return intEnv("DEFAULT_RETENTION_DAYS", 30, 0, 3650);
  },
  get provisioningDryRun(): boolean {
    return boolEnv("PROVISIONING_DRY_RUN", true);
  },
  get verifyTransferNumber(): boolean {
    return boolEnv("VERIFY_TRANSFER_NUMBER", false);
  },
  get bankHolidaysEnabled(): boolean {
    return boolEnv("BANK_HOLIDAYS_ENABLED", false);
  },
  get dualControlApiBase(): string {
    return process.env.DUALCONTROL_API_BASE?.trim() || "https://adiapp-backend.onrender.com/api";
  },
  get wpProductUrl(): string {
    return process.env.WP_PRODUCT_URL?.trim() ?? "";
  },
  get wpThankYouUrl(): string {
    return process.env.WP_THANK_YOU_URL?.trim() ?? "";
  },
  get scanEnabled(): boolean {
    return boolEnv("SCAN_ENABLED", true);
  },
  get scanModel(): string {
    return process.env.SCAN_MODEL?.trim() || "grok-4.3";
  },
  get scanMaxPages(): number {
    return intEnv("SCAN_MAX_PAGES", 15, 1, 50);
  },
  get scanMaxBytesPerPage(): number {
    return intEnv("SCAN_MAX_BYTES_PER_PAGE", 2_000_000, 1_000, 10_000_000);
  },
  get scanTimeoutMs(): number {
    return intEnv("SCAN_TIMEOUT_MS", 10_000, 1_000, 60_000);
  },
  get scanTotalBudgetMs(): number {
    return intEnv("SCAN_TOTAL_BUDGET_MS", 120_000, 1_000, 600_000);
  },
  get scanMaxRunsPerClient(): number {
    return intEnv("SCAN_MAX_RUNS_PER_CLIENT", 3, 1, 20);
  },
  get scanUserAgent(): string {
    return (
      process.env.SCAN_USER_AGENT?.trim() ||
      "AmberSetup/1.0 (Driving School Solutions; +https://drivingschoolsolutions.co.uk/)"
    );
  },
  get scanMaxInputTokens(): number {
    return intEnv("SCAN_MAX_INPUT_TOKENS", 60_000, 1_000, 200_000);
  },
  get gbpMode(): "link_only" | "api" {
    return process.env.GBP_MODE?.trim().toLowerCase() === "api" ? "api" : "link_only";
  },
  get trialEnabled(): boolean {
    return boolEnv("TRIAL_ENABLED", true);
  },
  get trialDays(): number {
    return intEnv("TRIAL_DAYS", 7, 1, 60);
  },
  get trialMinutes(): number {
    return intEnv("TRIAL_MINUTES", 30, 1, 10_000);
  },
  /** go_live: the card-backed trial starts when Grant approves the school. checkout: it starts at Checkout. */
  get trialClockStart(): "go_live" | "checkout" {
    return process.env.TRIAL_CLOCK_START?.trim().toLowerCase() === "checkout" ? "checkout" : "go_live";
  },
  get trialRequiresCard(): boolean {
    return boolEnv("TRIAL_REQUIRES_CARD", false);
  },
  get onboardingEtaText(): string {
    return process.env.ONBOARDING_ETA_TEXT?.trim() || "usually within two working days";
  },
  get featureMyAmber(): boolean {
    return boolEnv("FEATURE_MY_AMBER", false);
  },
  get copyDssDefault(): boolean {
    return boolEnv("CLIENTS_COPY_DSS", false);
  },
  /** Unset, extra minutes are only recorded. Set, periods ending on or after this date are charged. */
  get overageChargingFrom(): Date | undefined {
    const raw = process.env.OVERAGE_CHARGING_FROM?.trim() ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
    const date = new Date(`${raw}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? undefined : date;
  },
  get twilioAccountSid(): string {
    return process.env.TWILIO_ACCOUNT_SID?.trim() ?? "";
  },
  get twilioApiKeySid(): string {
    return process.env.TWILIO_API_KEY_SID?.trim() ?? "";
  },
  get twilioApiKeySecret(): string {
    return process.env.TWILIO_API_KEY_SECRET?.trim() ?? "";
  },
  get twilioLocalBundleSid(): string {
    return process.env.TWILIO_LOCAL_BUNDLE_SID?.trim() ?? "";
  },
  get twilioMobileBundleSid(): string {
    return process.env.TWILIO_MOBILE_BUNDLE_SID?.trim() ?? "";
  },
  get twilioAddressSid(): string {
    return process.env.TWILIO_ADDRESS_SID?.trim() ?? "";
  },
  get twilioTestCallerNumber(): string {
    return normaliseNumber(process.env.TWILIO_TEST_CALLER_NUMBER);
  },
  get testAllowedNumbers(): string[] {
    return splitList(process.env.TEST_ALLOWED_NUMBERS ?? "")
      .map((value) => callerNumberFrom(value) ?? "")
      .filter(Boolean);
  },
  /** Names an ADI cannot give the receptionist. Amber itself is allowed. */
  get reservedAssistantNames(): string[] {
    const raw = process.env.RESERVED_ASSISTANT_NAMES?.trim();
    if (!raw) return ["Mirra", "Alexa", "Siri", "Cortana", "Google Assistant"];
    return splitList(raw);
  },
  /** Per-client webhook budget. Not in the spec's variable table; see the pull request. */
  get clientWebhookRatePerMinute(): number {
    return intEnv("CLIENT_WEBHOOK_RATE_PER_MINUTE", 60, 1, 600);
  },
  get calendarEnabled(): boolean {
    return boolEnv("CALENDAR_CONNECTIONS_ENABLED", false);
  },
  get calendarPlans(): string[] {
    const raw = process.env.CALENDAR_PLANS?.trim();
    return raw ? splitList(raw) : ["entry", "plan200", "plan300"];
  },
  get googleCalendarClientId(): string {
    return process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() ?? "";
  },
  get googleCalendarClientSecret(): string {
    return process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() ?? "";
  },
  get calendarLookupTimeoutMs(): number {
    return intEnv("CALENDAR_LOOKUP_TIMEOUT_MS", 2000, 100, 10_000);
  },
  get publicBaseUrl(): string {
    return (process.env.PUBLIC_BASE_URL?.trim() || "").replace(/\/+$/, "");
  },
};

/**
 * Names of variables the database and per-client call path need.
 * The values are not included.
 */
export function missingRequired(): string[] {
  const missing: string[] = [];
  if (!receptionistConfig.databaseUrl) missing.push("DATABASE_URL");
  if (!process.env.APP_ENCRYPTION_KEY?.trim()) missing.push("APP_ENCRYPTION_KEY");
  return missing;
}

/** Throw when the module is on and a required variable is absent or unusable. */
export function assertReceptionistReady(): void {
  if (!receptionistConfig.enabled) return;
  const missing = missingRequired();
  if (missing.length > 0) {
    throw new Error(`Missing required environment variable: ${missing.join(", ")}`);
  }
  receptionistConfig.encryptionKey();
  assertPoolerMode();
  const topups = process.env.TOPUP_PRICES_JSON?.trim();
  if (topups) parseTopupPrices(topups);
  const overage = process.env.OVERAGE_RATES_PENCE_JSON?.trim();
  if (overage) parseOverage(overage);
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase() ?? "";
  if (!raw) return fallback;
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  return fallback;
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim() ?? "";
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function normaliseNumber(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  return callerNumberFrom(trimmed) ?? "";
}
