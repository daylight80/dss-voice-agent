import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { amberCssHref, amberCssVersion, amberPageHtml } from "../../src/receptionist/web/html.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const compiledHtml = path.join(root, "dist/receptionist/web/html.js");
const sourceCss = path.join(root, "src/receptionist/web/static/amber.css");

test("Amber pages cache-bust the stylesheet with a content hash", () => {
  const version = amberCssVersion();
  assert.match(version, /^[0-9a-f]{12}$/);
  assert.equal(amberCssHref(), `/amber/static/amber.css?v=${version}`);
  assert.match(amberPageHtml("Schools", "<p>Ready.</p>"), new RegExp(`/amber/static/amber\\.css\\?v=${version}`));
});

test("compiled dist Amber HTML resolves a hashed stylesheet URL", () => {
  const build = spawnSync("npm", ["run", "build"], { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  assert.equal(fs.existsSync(compiledHtml), true);

  const result = loadCompiledCss(compiledHtml);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^\/amber\/static\/amber\.css\?v=[0-9a-f]{12}\n$/);
  assert.equal(result.stderr.includes("ENOENT"), false);
});

test("Amber stylesheet lookup falls back when amber.css cannot be read", () => {
  if (!fs.existsSync(compiledHtml)) {
    const build = spawnSync("npm", ["run", "build"], { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
    assert.equal(build.status, 0, build.stderr || build.stdout);
  }

  const hidden = `${sourceCss}.hidden-for-test`;
  fs.renameSync(sourceCss, hidden);
  try {
    const result = loadCompiledCss(compiledHtml);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stdout, "/amber/static/amber.css\n");
    assert.match(result.stderr, /could not read amber\.css/);
  } finally {
    fs.renameSync(hidden, sourceCss);
  }
});

function loadCompiledCss(modulePath: string): { status: number | null; stdout: string; stderr: string } {
  const href = pathToFileURL(modulePath).href;
  const script = `
    import { amberCssHref, amberPageHtml } from ${JSON.stringify(href)};
    const cssHref = amberCssHref();
    const html = amberPageHtml("Schools", "<p>Ready.</p>");
    if (!html.includes('href="' + cssHref + '"')) {
      console.error("page HTML did not include stylesheet href", cssHref);
      process.exit(1);
    }
    console.log(cssHref);
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    encoding: "utf8",
  });
}
