#!/usr/bin/env node
// Release notes for one version, generated from CHANGELOG.md.
// Keeps LAW-25 honest: the app, the file and GitHub never diverge.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const want = process.argv[2] || fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
const HEAD = { Added: "Features", Changed: "Changes", Fixed: "Bug Fixes", Removed: "Removed" };

const text = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
const versions = [];
let cur = null, sect = null;
for (const raw of text.split("\n")) {
  const h = raw.match(/^##\s+\[([^\]]+)\]\s*-\s*(\S+)/);
  if (h) { cur = { version: h[1], date: h[2], sections: {} }; versions.push(cur); sect = null; continue; }
  const s = raw.match(/^###\s+(\w+)/);
  if (s && cur) { sect = s[1]; cur.sections[sect] = []; continue; }
  if (!cur || !sect) continue;
  const b = raw.match(/^[-*]\s+(.*)$/);
  if (b) { cur.sections[sect].push(b[1].trim()); continue; }
  if (/^\s{2,}\S/.test(raw) && cur.sections[sect].length) {
    const i = cur.sections[sect].length - 1;
    cur.sections[sect][i] += " " + raw.trim();
  }
}

const v = versions.find((x) => x.version === want);
if (!v) { console.error(`no changelog section for ${want}`); process.exit(1); }

const out = [`Released ${v.date}.`, ""];
for (const [name, items] of Object.entries(v.sections)) {
  if (!items.length) continue;
  out.push(`## ${HEAD[name] || name}`, "");
  for (const it of items) out.push(`- ${it}`);
  out.push("");
}
out.push("## Install", "", "```sh",
  "git clone https://github.com/GeeNuTz/spiceguard.git",
  "cd spiceguard && npm test && node src/spiceguard.mjs serve", "```", "");
out.push("Full history: [CHANGELOG.md](CHANGELOG.md).");
process.stdout.write(out.join("\n"));
