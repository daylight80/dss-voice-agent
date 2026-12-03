import { AGENCY } from "../../agency-facts.js";
import type { Summary } from "../approval/summary.js";
import type { BillingConfig, CapBehaviour } from "../config.js";
import { PACK_SIZES, PLANS } from "../plans.js";
import { pounds, spokenGreeting } from "../script/render.js";

type Email = { subject: string; text: string };

const SIGN_OFF = "Amber, Driving School Solutions";
const body = (...paragraphs: string[]) =>
  [...paragraphs, `Questions? Email ${AGENCY.email}.`, SIGN_OFF].filter(Boolean).join("\n\n");

export function onboardingLink(link: string): Email {
  return {
    subject: "Set up your AI receptionist",
    text: body(
      "Thank you. Your payment has gone through.",
      `Tell us about your driving school here:\n${link}`,
      "The link works once and lasts 7 days.",
    ),
  };
}

export function detailsReceived(etaText: string): Email {
  return {
    subject: "We have your details",
    text: body(
      "Thank you. We are setting up your AI receptionist.",
      `We will email you when it is ready, ${etaText}.`,
    ),
  };
}

export function paymentFailed(graceDays: number): Email {
  return {
    subject: "Your AI receptionist payment did not go through",
    text: body(
      "We could not take your latest monthly payment.",
      `Please update your payment within ${graceDays} days. After that your receptionist is paused and stops answering calls.`,
    ),
  };
}

export function topupReceipt(minutes: number, pricePence: number, expires: string | undefined): Email {
  return {
    subject: `Your ${minutes} extra minutes are ready`,
    text: body(
      `We have added ${minutes} minutes to your account. You paid ${pounds(pricePence)}.`,
      expires ? `Use them by ${expires}.` : "They stay on your account until used.",
    ),
  };
}

export function changesRequested(note: string, link: string): Email {
  return {
    subject: "A change is needed before your AI receptionist goes live",
    text: body(
      "We have checked your set-up and need a change:",
      note,
      `Edit your details here, then submit them again:\n${link}`,
      "The link works once and lasts 7 days.",
    ),
  };
}

const AT_CAP: Record<CapBehaviour, string> = {
  message_only: "your receptionist only takes the caller's name, number and a short message",
  transfer: "calls in your opening hours are put straight through to you, and at other times a short message is taken",
  voicemail_hangup: "callers are told their call cannot be taken and the call ends",
};

/** 07700 900123 reads better than +447700900123. */
const localNumber = (e164: string) => e164.replace(/^\+44(\d{4})(\d+)$/, "0$1 $2");

export function welcome(summary: Summary, billing: BillingConfig, capBehaviour: CapBehaviour): Email {
  const plan = PLANS[summary.plan];
  const { privacy, terms, dataProcessing } = billing.links;
  const links = [
    privacy && `Privacy notice: ${privacy}`,
    terms && `Terms: ${terms}`,
    dataProcessing && `Data processing agreement: ${dataProcessing}`,
  ].filter(Boolean).join("\n");
  const topups = billing.topupPricesConfirmed
    ? `You can buy more minutes: ${PACK_SIZES.map((p) => `${p} for ${pounds(billing.topupPrices[summary.plan][p])}`).join(", or ")}. We email you the links when you are running low.`
    : "";
  return {
    subject: "Your AI receptionist is live",
    text: body(
      `Your new number is ${localNumber(summary.number)}. Forward your calls to it, or put it on your car, cards and adverts.`,
      `Your receptionist is called ${summary.assistantName}. Callers hear:\n${spokenGreeting(summary.greeting, new Date())}`,
      `Enquiries, callbacks and messages are emailed to: ${summary.notifyEmails.join(", ")}`,
      `Your plan includes ${plan.minutes} minutes a month. We email you at 80%. When they are used up, ${AT_CAP[capBehaviour]} until they renew.`,
      topups,
      `To change anything, email ${AGENCY.email}.`,
      "Calls are recorded and transcribed. Your receptionist tells every caller this at the start of the call.",
      "You may like to tell your pupils: \"When you ring us, our AI receptionist may answer. It takes your details so we can call you back.\"",
      links,
    ),
  };
}
