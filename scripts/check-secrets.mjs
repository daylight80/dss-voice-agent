import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skipDirs = new Set(["node_modules", "dist", ".git", "coverage"]);
const patterns = [
  { name: "Stripe key", re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/ },
  { name: "Stripe webhook secret", re: /\bwhsec_[A-Za-z0-9+/=]{16,}/ },
  { name: "Twilio SID", re: /\b(?:AC|SK)[0-9a-fA-F]{32}\b/ },
  { name: "xAI API key", re: /\bxai-[A-Za-z0-9]{20,}/ },
];

const hits = [];
await walk(root);
if (hits.length) {
  console.error("Possible secrets (file and kind only):");
  for (const hit of hits) console.error(`${hit.file}:${hit.line} ${hit.name}`);
  process.exit(1);
}

async function walk(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    if (/\.(png|jpe?g|gif|webp|woff2?|ttf|otf|ico|pdf)$/i.test(entry.name)) continue;
    let text;
    try {
      text = await fs.readFile(full, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;
    const lines = text.split(/\n/);
    for (let index = 0; index < lines.length; index += 1) {
      for (const pattern of patterns) {
        if (pattern.re.test(lines[index])) {
          hits.push({ file: path.relative(root, full), line: index + 1, name: pattern.name });
        }
      }
    }
  }
}
