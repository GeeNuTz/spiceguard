#!/usr/bin/env node
// Pre-publish gate: version consistency, changelog truth, README assets, no secrets, tests.
// Run before any push/tag: `npm run verify`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const skipTests = argv.includes("--no-tests");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`  ok   ${m}`); };
const bad = (m) => { fail++; console.log(`  FAIL ${m}`); };
const check = (m, cond) => (cond ? ok(m) : bad(m));

const VERSION = read("VERSION").trim();
const pkg = JSON.parse(read("package.json"));
const vjson = JSON.parse(read("version.json"));
const changelog = read("CHANGELOG.md");

console.log("== version");
check(`VERSION = ${VERSION}`, /^\d+\.\d+\.\d+$/.test(VERSION));
check("package.json matches VERSION", pkg.version === VERSION);
check("version.json matches VERSION", vjson.version === VERSION);
check("version.json has a date", /^\d{4}-\d{2}-\d{2}$/.test(vjson.date ?? ""));
check("source VERSION is read from file", /readFileSync\(path\.join\(ROOT, "VERSION"\)/.test(read("src/spiceguard.mjs")));

console.log("== changelog");
check(`CHANGELOG has a ${VERSION} section`, new RegExp(`^## \\[${VERSION.replace(/\./g, "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}`, "m").test(changelog));
check("CHANGELOG groups entries", /^### (Added|Changed|Fixed|Removed)/m.test(changelog));
check("no placeholder text", !/\b(TBD|TODO|placeholder|Lorem)\b/i.test(changelog));
check("app parses the same file", (() => {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, "src/spiceguard.mjs"), "changelog"], { encoding: "utf8" });
    return out.includes(VERSION);
  } catch { return false; }
})());

console.log("== readme");
const images = [...read("README.md").matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1]);
check(`README references ${images.length} image(s)`, images.length > 0);
for (const img of images) check(`asset exists: ${img}`, fs.existsSync(path.join(ROOT, img)));
check("LICENSE present", fs.existsSync(path.join(ROOT, "LICENSE")));

console.log("== secrets / privacy");
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (["node_modules", ".git", "docs"].includes(e.name)) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === "verify.mjs") continue; // holds the patterns themselves
    else if (/\.(mjs|js|json|md|yml|sh)$/.test(e.name) || e.name === "VERSION") files.push(p);
  }
})(ROOT);
const text = files.map((f) => `\n${f}\n${fs.readFileSync(f, "utf8")}`).join("");
check("no private key blocks", !/BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY/.test(text));
check("no GitHub tokens", !/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_)/.test(text));
check("no real email addresses", !/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text.replace(/@users\.noreply\.github\.com/g, "")));

if (!skipTests) {
  console.log("== tests");
  try {
    const out = execFileSync("bash", [path.join(ROOT, "test/e2e.sh")], { encoding: "utf8" });
    const m = out.match(/passed (\d+), failed (\d+)/);
    check(`e2e suite (${m ? m[1] + " passed" : "output?"})`, m && m[2] === "0");
  } catch (e) {
    bad("e2e suite exited non-zero");
  }
}

console.log(`\n${fail === 0 ? "VERIFY PASS" : "VERIFY FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
