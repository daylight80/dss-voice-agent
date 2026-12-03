// Fail if a tracked or new file holds something shaped like a live Stripe, Twilio or xAI key.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PATTERNS = [
  /\b[sr]k_(live|test)_[A-Za-z0-9]{16,}/, // Stripe secret or restricted key
  /\bwhsec_[A-Za-z0-9+/=]{20,}/, // webhook signing secret
  /\bSK[0-9a-f]{32}\b/, // Twilio API key
  /\bAC[0-9a-f]{32}\b/, // Twilio account SID
  /\bxai-[A-Za-z0-9]{20,}/, // xAI API key
];

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
  .split("\n")
  .filter((name) => name && name !== "package-lock.json");

const hits = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  text.split("\n").forEach((line, index) => {
    // Report the place only: printing the match would put the secret in a log.
    if (PATTERNS.some((pattern) => pattern.test(line))) hits.push(`${file}:${index + 1}`);
  });
}

if (hits.length) {
  console.error(`Possible secrets in:\n${hits.join("\n")}`);
  process.exit(1);
}
console.log(`check-secrets: ${files.length} files, nothing found`);
