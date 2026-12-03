import { AGENCY } from "../../agency-facts.js";
import { pounds } from "../script/render.js";

type Email = { subject: string; text: string };

const SIGN_OFF = "Amber, Driving School Solutions";
const body = (...paragraphs: string[]) => [...paragraphs, `Questions? Email ${AGENCY.email}.`, SIGN_OFF].join("\n\n");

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
