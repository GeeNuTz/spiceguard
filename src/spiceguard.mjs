#!/usr/bin/env node
/**
 * SpiceGuard — version guard + full backup for a Spicetify install.
 *
 * Two jobs:
 *   1. Keep Spotify inside the version window Spicetify supports. Frozen by default
 *      (flatpak mask), with a guarded updater that rolls back if it overshoots.
 *   2. Snapshot everything that makes the install *yours* — config, extensions,
 *      themes, custom apps, Marketplace/theme UI state — and put it back.
 *
 * No dependencies. Node >= 20.
 *
 * Layout on disk (override the root with SPICEGUARD_HOME for tests):
 *   ~/.local/share/spiceguard/state.json      cached range + last status
 *   ~/.local/share/spiceguard/backups/<id>/   manifest.json + files.tar.gz
 *   ~/.local/share/spiceguard/rollback/<ts>/  copy of what a restore replaced
 */
import { platform as PLAT } from './platform.mjs';
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const APP_ID = "com.spotify.Client";
const SPICETIFY_REPO = "spicetify/cli";
const RANGE_TTL_MS = 6 * 60 * 60 * 1000;
// Used only when GitHub is unreachable and nothing is cached. Source:
// spicetify/cli v2.46.7 release notes → "Spotify for Linux: 1.2.14 -> 1.3.8".
const FALLBACK_RANGE = { min: "1.2.14", max: "1.3.8" };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.SPICEGUARD_HOME || os.homedir();
// Where a platform keeps tool data:
//   linux  ~/.local/share/spiceguard
//   win32  %APPDATA%\spiceguard
//   darwin ~/Library/Application Support/spiceguard
const DATA_ROOT =
  process.platform === "win32"
    ? path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "spiceguard")
    : process.platform === "darwin"
      ? path.join(HOME, "Library", "Application Support", "spiceguard")
      : path.join(HOME, ".local/share/spiceguard");
const DATA_DIR = process.env.SPICEGUARD_DATA || DATA_ROOT;
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const ROLLBACK_DIR = path.join(DATA_DIR, "rollback");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const PID_FILE = path.join(DATA_DIR, "server.pid");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

// The dot folder (~/.spicetify) is Spicetify's own install: the CLI binary plus
// stock assets a reinstall of the recorded version reproduces. It is therefore
// opt-in (`runtime`), not part of `full`. Enabled items that live *only* there
// (currently lyrics-plus) are captured by the extensions/apps groups regardless.
const PRESETS = {
  full:   ["configfile", "extensions", "themes", "apps", "prefs", "localstorage", "indexeddb"],
  config: ["configfile", "extensions", "themes", "apps"],
  state:  ["localstorage", "indexeddb"],
};

function defaultSettings() {
  return {
    profile_name: os.userInfo().username,
    backup_dir: BACKUP_DIR,
    default_preset: "full",
    avatar: "",
  };
}
function readSettings() {
  try { return { ...defaultSettings(), ...JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) }; }
  catch { return defaultSettings(); }
}
function writeSettings(patch) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const next = { ...readSettings(), ...patch };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2));
  return next;
}
function backupRoot() {
  const dir = readSettings().backup_dir || BACKUP_DIR;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function safeId(id) {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(String(id || ""))) throw new Error("invalid snapshot id");
  return id;
}
function readIni() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(P.spiceCfg, "config-xpui.ini"), "utf8").split("\n")) {
      const m = line.match(/^([A-Za-z_][\w.-]*)\s*=\s*(.*)$/);
      if (m) out[m[1]] = m[2].trim();
    }
  } catch {}
  return out;
}
function dirSize(target) {
  try {
    const st = fs.statSync(target);
    if (st.isFile()) return { files: 1, bytes: st.size };
  } catch { return { files: 0, bytes: 0 }; }
  let files = 0, bytes = 0;
  for (const f of walk(target)) { try { bytes += fs.statSync(f).size; files++; } catch {} }
  return { files, bytes };
}
function accountInfo() {
  const st = readSettings();
  let spotifyId = null;
  try {
    const prefs = fs.readFileSync(P.spotifyPrefs, "utf8");
    // Only the obfuscated account id — never touch autologin.saved_credentials.
    spotifyId = (prefs.match(/^autologin\.username="?([^"\n]+)"?/m) || [])[1] ?? null;
  } catch {}
  return {
    name: st.profile_name,
    avatar: st.avatar || null,
    initials: (st.profile_name || "?").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase(),
    spotify_id: spotifyId,
    system_user: os.userInfo().username,
  };
}
function storageInfo() {
  const ls = webStateSources().filter((s) => s.dest.includes("local-storage"));
  const idb = webStateSources().filter((s) => s.dest.includes("indexeddb"));
  const rows = [
    { key: "configfile", label: "Config file", path: path.join(P.spiceCfg, "config-xpui.ini") },
    { key: "extensions", label: "Extensions", path: path.join(P.spiceCfg, "Extensions") },
    { key: "themes", label: "Themes", path: path.join(P.spiceCfg, "Themes") },
    { key: "apps", label: "Custom apps", path: path.join(P.spiceCfg, "CustomApps") },
    { key: "runtime", label: "Spicetify runtime", path: P.spiceHome },
  ];
  for (const s of ls) rows.push({ key: "localstorage", label: s.label, path: s.src });
  for (const s of idb) rows.push({ key: "indexeddb", label: s.label, path: s.src });
  rows.push({ key: "backups", label: "Backups", path: backupRoot() });
  return rows.filter((r) => fs.existsSync(r.path)).map((r) => {
    const { files, bytes } = dirSize(r.path);
    return { ...r, files, bytes };
  });
}
function themesInfo() {
  const seen = new Set();
  for (const d of [path.join(P.spiceCfg, "Themes"), path.join(P.spiceHome, "Themes")]) {
    if (!fs.existsSync(d)) continue;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) seen.add(e.name);
  }
  const ini = readIni();
  return {
    current: ini.current_theme || null,
    scheme: ini.color_scheme || null,
    themes: [...seen].sort(),
    dir: path.join(P.spiceCfg, "Themes"),
  };
}
function inventory() {
  const ini = readIni();
  const split = (v) => (v ? v.split("|").map((x) => x.trim()).filter(Boolean) : []);
  const jsIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".js")).length : 0);
  return {
    extensions_enabled: split(ini.extensions),
    custom_apps: split(ini.custom_apps),
    extensions_on_disk: jsIn(path.join(P.spiceCfg, "Extensions")),
    apps_on_disk: fs.existsSync(path.join(P.spiceCfg, "CustomApps"))
      ? fs.readdirSync(path.join(P.spiceCfg, "CustomApps"), { withFileTypes: true }).filter((e) => e.isDirectory()).length
      : 0,
    // what a snapshot actually captures: dirs in the config folder plus enabled
    // apps that exist only in ~/.spicetify (lyrics-plus today)
    apps_captured: (() => {
      const cfg = path.join(P.spiceCfg, "CustomApps");
      const local = fs.existsSync(cfg)
        ? new Set(fs.readdirSync(cfg, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name))
        : new Set();
      const extra = split(ini.custom_apps).filter(
        (a) => !local.has(a) && fs.existsSync(path.join(P.spiceHome, "CustomApps", a)),
      );
      return local.size + extra.length;
    })(),
  };
}

/** Identity of the code on disk right now; differs from a long-running process's. */
function currentBuild() {
  try {
    const st = fs.statSync(fileURLToPath(import.meta.url));
    return `${Math.round(st.mtimeMs)}-${st.size}`;
  } catch { return "unknown"; }
}
const BUILD = currentBuild();

const ROOT = path.join(HERE, "..");
const VERSION = (() => {
  try { return fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim(); } catch { return "0.0.0"; }
})();

/**
 * CHANGELOG.md is the single source of truth: the in-app changelog and the GitHub
 * release notes both come from here. Nothing is written twice.
 */
function changelog() {
  let text = "";
  try { text = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"); } catch { return []; }
  const versions = [];
  let cur = null, sect = null;
  for (const raw of text.split("\n")) {
    const head = raw.match(/^##\s+\[([^\]]+)\]\s*-\s*(\S+)/);
    if (head) { cur = { version: head[1], date: head[2], sections: {} }; versions.push(cur); sect = null; continue; }
    const sec = raw.match(/^###\s+(\w+)/);
    if (sec && cur) { sect = sec[1]; cur.sections[sect] = []; continue; }
    if (!cur || !sect) continue;
    const bullet = raw.match(/^[-*]\s+(.*)$/);
    if (bullet) { cur.sections[sect].push(bullet[1].trim()); continue; }
    if (/^\s{2,}\S/.test(raw) && cur.sections[sect].length) {
      const i = cur.sections[sect].length - 1;
      cur.sections[sect][i] += " " + raw.trim();
    }
  }
  return versions;
}

// Spotify's CEF profile. Everything a Spicetify plugin persists lives in here:
//   Local Storage  -> Spicetify.LocalStorage / localStorage wrappers
//   IndexedDB      -> Marketplace catalogue+installed DB, Syncify database, listening-stats history
// NOTE: the XPUI renderer uses the **Browser** profile, not Default. Backing up
// Default/Local Storage captures an almost-empty store and silently loses settings.
const CEF = path.join(HOME, ".var/app", APP_ID, "cache/spotify");
const P = {
  spiceCfg: path.join(HOME, ".config/spicetify"),
  spiceHome: path.join(HOME, ".spicetify"),
  spotifyPrefs: path.join(HOME, ".var/app", APP_ID, "config/spotify/prefs"),
  cefLocalStorageBrowser: path.join(CEF, "Browser/Local Storage/leveldb"),
  cefLocalStorageDefault: path.join(CEF, "Default/Local Storage/leveldb"),
  cefIndexedDB: path.join(CEF, "Browser/IndexedDB"),
};

// ---------------------------------------------------------------- utilities

const log = [];
function note(line) {
  log.push(line);
  if (!process.env.SPICEGUARD_QUIET) console.log(line);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sh(cmd, args, opts = {}) {
  try {
    return {
      ok: true,
      out: execFileSync(cmd, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: opts.timeout ?? 120_000,
        env: { ...process.env },
      }).trim(),
    };
  } catch (e) {
    return { ok: false, out: (e.stdout || "").trim(), err: (e.stderr || e.message || "").trim() };
  }
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}
function writeState(patch) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const next = { ...readState(), ...patch };
  fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
  return next;
}

/** "1.2.95.453.g0eeebbed" -> [1,2,95] */
function verParts(v) {
  const m = String(v || "").match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}
function cmpVer(a, b) {
  const x = verParts(a), y = verParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
function shortVer(v) { return verParts(v).join("."); }

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}
function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}
function bytesHuman(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

// ------------------------------------------------------------------ probes

function spotifyInfo() {
  if (PLAT.name !== "linux") return PLAT.info();
  const r = sh("flatpak", ["info", APP_ID]);
  if (!r.ok) return { installed: false, version: null, commit: null };
  const g = (k) => (r.out.match(new RegExp(`^\\s*${k}:\\s*(.+)$`, "m")) || [])[1]?.trim() ?? null;
  return { installed: true, version: g("Version"), commit: g("Commit"), branch: g("Branch") };
}

function spicetifyVersion() {
  const bin = path.join(P.spiceHome, "spicetify");
  if (!fs.existsSync(bin)) return null;
  const r = sh(bin, ["--version"], { timeout: 20_000 });
  return r.ok ? r.out.split(/\s+/).pop() : null;
}

function isMasked() {
  if (PLAT.name !== "linux") return PLAT.isMasked();
  const r = sh("flatpak", ["mask"]);
  return r.ok && r.out.split("\n").some((l) => l.trim() === APP_ID);
}

function spotifyRunning() {
  if (PLAT.name !== "linux") return PLAT.running();
  const r = sh("pgrep", ["-f", `${APP_ID}|spotify`]);
  return r.ok && r.out.length > 0;
}

async function spicetifyRange({ refresh = false } = {}) {
  const st = readState();
  const cached = st.range;
  const fresh = cached && Date.now() - (cached.fetched_at ?? 0) < RANGE_TTL_MS;
  if (cached && fresh && !refresh) return { ...cached, source: `${cached.source} (cached)` };

  try {
    const res = await fetch(`https://api.github.com/repos/${SPICETIFY_REPO}/releases/latest`, {
      headers: { "user-agent": "spiceguard" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rel = await res.json();
    const m = String(rel.body || "").match(
      /Spotify for \*\*Linux\*\*:\s*`([0-9.]+)`\s*->\s*`([0-9.]+)`/i,
    );
    if (!m) throw new Error("no Linux compatibility line in release notes");
    const range = {
      min: m[1],
      max: m[2],
      spicetify_release: rel.tag_name,
      source: `GitHub ${rel.tag_name} release notes`,
      fetched_at: Date.now(),
    };
    writeState({ range });
    return range;
  } catch (e) {
    if (cached?.max) return { ...cached, stale: true, source: `${cached.source} (stale: ${e.message})` };
    return { ...FALLBACK_RANGE, stale: true, source: `built-in fallback (${e.message})` };
  }
}

function compatibility(spotifyVersion, range) {
  if (!spotifyVersion) return "unknown";
  const v = shortVer(spotifyVersion);
  if (cmpVer(v, range.min) < 0) return "too-old";
  if (cmpVer(v, range.max) > 0) return "too-new";
  return "ok";
}

function applySettings(body = {}) {
  const patch = {};
  if (typeof body.profile_name === "string") {
    const v = body.profile_name.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
    if (!v) throw new Error("profile name cannot be empty");
    patch.profile_name = v;
  }
  if (typeof body.backup_dir === "string" && body.backup_dir.trim()) {
    const v = body.backup_dir.trim().replace(/^~(?=\/)/, HOME);
    if (!path.isAbsolute(v)) throw new Error("backup dir must be an absolute path");
    fs.mkdirSync(v, { recursive: true });
    patch.backup_dir = v;
  }
  if (typeof body.default_preset === "string") {
    if (body.default_preset !== "custom" && !(body.default_preset in PRESETS)) {
      throw new Error("unknown preset");
    }
    patch.default_preset = body.default_preset;
  }
  if (typeof body.avatar === "string") {
    const v = body.avatar.trim().replace(/^~(?=\/)/, HOME);
    if (v && !fs.existsSync(v)) throw new Error("avatar file not found");
    patch.avatar = v;
  }
  const saved = writeSettings(patch);
  note("settings saved");
  return saved;
}

async function status() {
  const range = await spicetifyRange();
  const sp = spotifyInfo();
  return {
    spotify: sp,
    spicetify: { version: spicetifyVersion() },
    range,
    compatibility: compatibility(sp.version, range),
    masked: isMasked(),
    frozen: isMasked(),
    backups: listBackups(),
    settings: readSettings(),
    account: accountInfo(),
    storage: storageInfo(),
    themes: themesInfo(),
    inventory: inventory(),
    version: VERSION,
    server: { build: BUILD, pid: process.pid, started: STARTED_AT },
    data_dir: DATA_DIR,
    running: spotifyRunning(),
  };
}

// ------------------------------------------------------------------- guard

async function freeze() {
  if (PLAT.name !== "linux") {
    const r = PLAT.freeze();
    note(r.already ? "already frozen" : "frozen: Spotify will not update on its own");
    return { masked: true, platform: PLAT.name, path: r.path };
  }
  if (isMasked()) { note("already frozen"); return { masked: true }; }
  const r = sh("flatpak", ["mask", APP_ID]);
  if (!r.ok) throw new Error(`flatpak mask failed: ${r.err}`);
  note(`frozen: ${APP_ID} will not update on its own`);
  return { masked: true };
}

async function unfreeze() {
  if (PLAT.name !== "linux") {
    const r = PLAT.unfreeze();
    note(r.already ? "not frozen" : "unfrozen: Spotify may update again");
    return { masked: false, platform: PLAT.name };
  }
  if (!isMasked()) { note("not frozen"); return { masked: false }; }
  const r = sh("flatpak", ["mask", "--remove", APP_ID]);
  if (!r.ok) throw new Error(`flatpak mask --remove failed: ${r.err}`);
  note("unfrozen: Spotify may update again (re-freeze when done)");
  return { masked: false };
}

/**
 * Guarded update: unfreeze -> update -> if it overshot the ceiling, roll the
 * flatpak back to the exact commit it was on -> re-freeze -> re-apply Spicetify.
 */
async function guardedUpdate() {
  const range = await spicetifyRange({ refresh: true });
  const before = spotifyInfo();
  if (!before.installed) throw new Error("Spotify flatpak not installed");
  note(`before: ${before.version}  (ceiling ${range.max})`);

  let rolledBack = false;
  try {
    await unfreeze();
    note("updating via flatpak…");
    const r = sh("flatpak", ["update", "-y", APP_ID], { timeout: 900_000 });
    note(r.ok ? "flatpak update finished" : `flatpak update reported: ${r.err || r.out}`);

    const after = spotifyInfo();
    note(`after : ${after.version ?? "<unknown>"}`);

    if (!after.version || cmpVer(shortVer(after.version), range.max) > 0) {
      note(`REFUSED: ${after.version} is above the Spicetify ceiling ${range.max}`);
      if (before.commit) {
        note(`rolling back to ${before.version} (${before.commit.slice(0, 12)})…`);
        const rb = sh("flatpak", ["update", "-y", `--commit=${before.commit}`, APP_ID], { timeout: 900_000 });
        note(rb.ok ? "rollback finished" : `rollback reported: ${rb.err || rb.out}`);
        rolledBack = true;
      } else {
        note("no previous commit recorded — cannot roll back automatically");
      }
    }
  } finally {
    await freeze();
  }

  if (spotifyRunning()) {
    note("Spotify is running — close it before Spicetify can re-apply (it patches the app bundle)");
  } else {
    const bin = path.join(P.spiceHome, "spicetify");
    if (fs.existsSync(bin)) {
      note("re-applying Spicetify patches (an update wipes them)…");
      const a = sh(bin, ["apply"], { timeout: 180_000 });
      note(a.ok ? "spicetify apply ok" : `spicetify apply failed: ${a.err || a.out}`);
    } else {
      note(`note: ${bin} missing, run spicetify apply yourself`);
    }
  }

  const finalState = spotifyInfo();
  return {
    before: before.version,
    after: finalState.version,
    rolled_back: rolledBack,
    ceiling: range.max,
    masked: isMasked(),
  };
}

// ------------------------------------------------------------------ backup

/**
 * Enumerate every CEF profile that has web storage, instead of hardcoding one.
 * Cost of guessing wrong here: a "successful" backup that silently contains no
 * plugin settings at all (the Default profile is nearly empty; XPUI uses Browser).
 */
function webStateSources() {
  const base = path.join(HOME, ".var/app", APP_ID, "cache/spotify");
  const out = [];
  if (!fs.existsSync(base)) return out;
  for (const profile of fs.readdirSync(base).sort()) {
    const slug = profile.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const ls = path.join(base, profile, "Local Storage/leveldb");
    const idb = path.join(base, profile, "IndexedDB");
    if (fs.existsSync(ls)) {
      out.push({ src: ls, dest: `spotify/local-storage-${slug}`, kind: "dir", label: `${profile} Local Storage` });
    }
    if (fs.existsSync(idb)) {
      out.push({ src: idb, dest: `spotify/indexeddb-${slug}`, kind: "dir", label: `${profile} IndexedDB` });
    }
  }
  return out;
}

/** Every Local Storage / IndexedDB directory currently on disk. */
function liveStoreDirs() {
  const dirs = [];
  for (const s of webStateSources()) dirs.push({ dir: s.src, label: s.label });
  return dirs;
}

/**
 * Keys the installed plugins actually use, read out of their own source.
 * Heuristic by nature (a key built at runtime will be missed) — reported as such.
 */
function pluginStorageKeys() {
  const files = [];
  for (const root of [P.spiceCfg, P.spiceHome]) {
    if (!fs.existsSync(root)) continue;
    for (const f of walk(root)) {
      if (!/\.js$/.test(f)) continue;
      if (/\/CustomApps\/marketplace\//.test(f)) continue; // vendor code, not user config
      files.push(f);
    }
  }
  const patterns = [
    /Spicetify\.LocalStorage\.(?:get|set|remove|clear)\(\s*['"]([^'"]{1,64})['"]/g,
    /localStorage\.(?:getItem|setItem|removeItem)\(\s*['"]([^'"]{1,64})['"]/g,
    /localStorage\[\s*['"]([^'"]{1,64})['"]\s*\]/g,
    /indexedDB\.open\(\s*['"]([^'"]{1,64})['"]/g,
  ];
  const map = new Map();
  for (const f of files) {
    let text = "";
    try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        const key = m[1];
        if (!map.has(key)) map.set(key, new Set());
        map.get(key).add(path.relative(HOME, f));
      }
    }
  }
  return map;
}

/** Recompute every snapshot's archive hash and compare it with its manifest. */
function deleteBackup(id) {
  safeId(id);
  const dir = path.join(backupRoot(), id);
  if (!fs.existsSync(dir)) throw new Error("no such snapshot");
  fs.rmSync(dir, { recursive: true, force: true });
  note(`deleted ${id}`);
  return { id };
}

/** Open a known location in the file manager. Keys, never arbitrary paths. */
function revealLocation(key) {
  const rows = storageInfo();
  const extra = { data: DATA_DIR };
  const target = rows.find((r) => r.key === key)?.path || extra[key];
  if (!target) throw new Error("unknown location");
  const opened = sh("xdg-open", [target]);
  if (!opened.ok) throw new Error(`could not open ${target}`);
  note(`opened ${target}`);
  return { key, path: target };
}

function archiveIntegrity() {
  const out = [];
  for (const b of listBackups()) {
    const dir = path.join(backupRoot(), b.id);
    const tar = path.join(dir, "files.tar.gz");
    let manifest = {};
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")); } catch {}
    const present = fs.existsSync(tar);
    const actual = present ? sha256File(tar) : null;
    // A manifest can claim web state while the archive predates the fix that
    // actually included it — check what is inside, not what was declared.
    let reallyHasBrowserStore = false;
    if (present) {
      const ls = sh("tar", ["-tzf", tar], { timeout: 120_000 });
      reallyHasBrowserStore = ls.ok && ls.out.includes("spotify/local-storage-browser");
    }
    out.push({
      id: b.id,
      present,
      expected: manifest.archive_sha256 ?? null,
      actual,
      ok: present && !!manifest.archive_sha256 && actual === manifest.archive_sha256,
      files: manifest.file_count ?? null,
      has_browser_store: reallyHasBrowserStore,
      has_web_state: !!(manifest.includes_web_state ?? manifest.includes_leveldb),
    });
  }
  return out;
}

/** Binary-safe "does any file under dir contain this string" (UTF-8 or UTF-16LE). */
function dirContains(dir, needle) {
  const variants = [Buffer.from(needle, "utf8"), Buffer.from(needle, "utf16le")];
  for (const f of walk(dir)) {
    let buf;
    try { buf = fs.readFileSync(f); } catch { continue; }
    if (variants.some((v) => buf.includes(v))) return true;
  }
  return false;
}

/**
 * Prove coverage per key: is it in the live store, and is it in the newest backup?
 * This is the check that turned up the wrong-profile bug — run it after every
 * Spicetify/Spotify upgrade, not just when something breaks.
 */
async function verifyState({ against = "latest" } = {}) {
  const keys = pluginStorageKeys();
  const live = liveStoreDirs();

  let archiveDir = null;
  let comparedTo = null;
  const backups = listBackups();
  if (backups.length) {
    const id = against === "latest" ? backups[0].id : against;
    comparedTo = id;
    const tar = path.join(backupRoot(), id, "files.tar.gz");
    if (fs.existsSync(tar)) {
      archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), "spiceguard-verify-"));
      const r = sh("tar", ["-xzf", tar, "-C", archiveDir], { timeout: 300_000 });
      if (!r.ok) { archiveDir = null; }
      else logger_once(`comparing against backup ${id}`);
    }
  }

  const rows = [];
  for (const [key, where] of [...keys.entries()].sort()) {
    const inLive = live.some((s) => dirContains(s.dir, key));
    const inBackup = archiveDir ? walk(archiveDir).filter((f) => f.includes("/spotify/")).some((f) => {
      let buf; try { buf = fs.readFileSync(f); } catch { return false; }
      return buf.includes(Buffer.from(key, "utf8")) || buf.includes(Buffer.from(key, "utf16le"));
    }) : null;
    rows.push({ key, defined_in: [...where].slice(0, 3), in_live: inLive, in_backup: inBackup });
  }
  if (archiveDir) fs.rmSync(archiveDir, { recursive: true, force: true });

  return {
    stores: live,
    compared_to: comparedTo,
    archives: archiveIntegrity(),
    backups: backups.length,
    rows,
    missing_live: rows.filter((r) => !r.in_live).map((r) => r.key),
    // A key that was never written cannot be missing from a backup. Only flag
    // "live but not archived" — that is the case that would actually lose state.
    missing_backup: rows.filter((r) => r.in_live && r.in_backup === false).map((r) => r.key),
    not_set: rows.filter((r) => !r.in_live).map((r) => r.key),
  };
}

function logger_once(msg) { note(msg); }

/**
 * Sources for a chosen set of groups: config | runtime | prefs | localstorage | indexeddb.
 * Prefs are sanitised on copy — Spotify's prefs contains an encrypted
 * autologin.saved_credentials blob that has no business in a backup archive.
 */
function backupSources(groups = PRESETS.full) {
  const want = new Set(groups);
  const list = [];
  const ini = readIni();
  const split = (v) => (v ? v.split("|").map((x) => x.trim()).filter(Boolean) : []);
  const cfgDir = (sub) => path.join(P.spiceCfg, sub);

  if (want.has("configfile")) {
    const f = cfgDir("config-xpui.ini");
    if (fs.existsSync(f)) list.push({ src: f, dest: "config-spicetify/config-xpui.ini", kind: "file", group: "configfile" });
  }
  if (want.has("extensions")) {
    const d = cfgDir("Extensions");
    if (fs.existsSync(d)) list.push({ src: d, dest: "config-spicetify/Extensions", kind: "dir", group: "extensions" });
    // an extension enabled in the ini but present only in the dot folder
    for (const e of split(ini.extensions)) {
      const dot = path.join(P.spiceHome, "Extensions", e);
      if (fs.existsSync(dot) && !fs.existsSync(path.join(d, e))) {
        list.push({ src: dot, dest: `dot-spicetify/enabled/Extensions/${e}`, kind: "file", group: "extensions" });
      }
    }
  }
  if (want.has("themes")) {
    const d = cfgDir("Themes");
    if (fs.existsSync(d)) list.push({ src: d, dest: "config-spicetify/Themes", kind: "dir", group: "themes" });
  }
  if (want.has("apps")) {
    const d = cfgDir("CustomApps");
    if (fs.existsSync(d)) list.push({ src: d, dest: "config-spicetify/CustomApps", kind: "dir", group: "apps" });
    for (const a of split(ini.custom_apps)) {
      const dot = path.join(P.spiceHome, "CustomApps", a);
      if (fs.existsSync(dot) && !fs.existsSync(path.join(d, a))) {
        list.push({ src: dot, dest: `dot-spicetify/enabled/CustomApps/${a}`, kind: "dir", group: "apps" });
      }
    }
  }
  if (want.has("runtime")) {
    for (const sub of ["Extensions", "Themes", "CustomApps", "jsHelper", "globals.d.ts", "css-map.json"]) {
      const src = path.join(P.spiceHome, sub);
      if (fs.existsSync(src)) {
        list.push({
          src, dest: `dot-spicetify/${sub}`, group: "runtime",
          kind: fs.statSync(src).isDirectory() ? "dir" : "file",
        });
      }
    }
  }
  if (want.has("prefs") && fs.existsSync(P.spotifyPrefs)) {
    list.push({ src: P.spotifyPrefs, dest: "spotify/prefs", kind: "file", group: "prefs", sanitize: "prefs" });
  }
  for (const s of webStateSources()) {
    const g = s.dest.includes("indexeddb") ? "indexeddb" : "localstorage";
    if (want.has(g)) list.push({ ...s, group: g });
  }
  return list;
}

function listBackups() {
  const root = backupRoot();
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const dir = path.join(root, d.name);
      let m = {};
      try { m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")); } catch {}
      let bytes = 0;
      try { bytes = fs.statSync(path.join(dir, "files.tar.gz")).size; } catch {}
      return {
        id: d.name,
        created: m.created ?? null,
        note: m.note ?? "",
        preset: m.preset ?? null,
        groups: m.groups ?? [],
        spotify: m.spotify?.version ?? null,
        spicetify: m.spicetify?.version ?? null,
        files: m.file_count ?? 0,
        bytes,
        has_web_state: !!(m.includes_web_state ?? m.includes_leveldb),
      };
    })
    .sort((a, b) => String(b.id).localeCompare(String(a.id)));
}

function backupName(preset) {
  const st = readSettings();
  const who = String(st.profile_name || "spotify").replace(/[^\p{L}\p{N}._-]+/gu, "") || "spotify";
  const day = new Date().toISOString().slice(0, 10);
  const base = `${who}-${day}-${preset}`;
  let name = base, n = 2;
  while (fs.existsSync(path.join(backupRoot(), name))) name = `${base}-${n++}`;
  return name;
}

async function backup({ note: userNote = "", preset = null, groups = null } = {}) {
  const st = readSettings();
  const chosen = preset || (groups && groups.length ? "custom" : (st.default_preset || "full"));
  const include = groups && groups.length ? groups : (PRESETS[chosen] || PRESETS.full);
  const id = backupName(chosen);
  const dir = path.join(backupRoot(), id);
  const stage = path.join(dir, "stage");
  fs.mkdirSync(stage, { recursive: true });

  const entries = [];
  let fileCount = 0;
  let totalBytes = 0;

  for (const s of backupSources(include)) {
    if (!fs.existsSync(s.src)) { note(`skip (missing): ${s.src}`); continue; }
    const dst = path.join(stage, s.dest);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (s.sanitize === "prefs") {
      // never archive the encrypted saved_credentials blob
      const kept = fs.readFileSync(s.src, "utf8")
        .split("\n")
        .filter((l) => !l.startsWith("autologin.saved_credentials"))
        .join("\n");
      fs.writeFileSync(dst, kept);
      fileCount += 1;
      totalBytes += fs.statSync(dst).size;
      note(`+ ${s.dest} (credentials stripped)`);
      entries.push({ src: s.src, dest: s.dest, kind: s.kind, group: s.group });
      continue;
    }
    if (s.kind === "dir") {
      fs.cpSync(s.src, dst, { recursive: true, dereference: false });
      const files = walk(dst);
      fileCount += files.length;
      totalBytes += files.reduce((n, f) => n + fs.statSync(f).size, 0);
    } else {
      fs.copyFileSync(s.src, dst);
      fileCount += 1;
      totalBytes += fs.statSync(dst).size;
    }
    entries.push({ src: s.src, dest: s.dest, kind: s.kind, group: s.group });
    note(`+ ${s.dest}`);
  }

  if (!entries.length) throw new Error("nothing to back up — is Spicetify configured?");

  const tarPath = path.join(dir, "files.tar.gz");
  const tar = sh("tar", ["-czf", tarPath, "-C", stage, "."], { timeout: 300_000 });
  if (!tar.ok) throw new Error(`tar failed: ${tar.err}`);
  fs.rmSync(stage, { recursive: true, force: true });

  const range = await spicetifyRange();
  const sp = spotifyInfo();
  const manifest = {
    format: 2,
    id,
    name: id,
    created: new Date().toISOString(),
    note: userNote,
    preset: chosen,
    groups: include,
    account: accountInfo(),
    spotify: sp,
    spicetify: { version: spicetifyVersion(), binary_sha256: safeSha(path.join(P.spiceHome, "spicetify")) },
    range: { min: range.min, max: range.max, source: range.source },
    includes_web_state: include.some((g) => g === "localstorage" || g === "indexeddb"),
    includes_leveldb: include.some((g) => g === "localstorage" || g === "indexeddb"),
    entries,
    file_count: fileCount,
    unpacked_bytes: totalBytes,
    archive_sha256: sha256File(tarPath),
  };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  note(`backup ${id}: ${fileCount} files, ${bytesHuman(totalBytes)} → ${bytesHuman(manifest.archive_sha256 ? fs.statSync(tarPath).size : 0)} archive`);
  return manifest;
}

function safeSha(p) {
  try { return sha256File(p); } catch { return null; }
}

/**
 * Restore a snapshot. Existing live dirs are moved into rollback/<ts>/ instead of
 * being deleted, so a restore is itself undoable.
 */
async function restore(id, { apply = true } = {}) {
  const backups = listBackups();
  if (!backups.length) throw new Error("no backups yet");
  if (!id || id === "latest") id = backups[0].id;
  safeId(id);
  const dir = path.join(backupRoot(), id);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const tarPath = path.join(dir, "files.tar.gz");

  const got = sha256File(tarPath);
  if (manifest.archive_sha256 && got !== manifest.archive_sha256) {
    throw new Error(`archive hash mismatch (expected ${manifest.archive_sha256.slice(0, 12)}, got ${got.slice(0, 12)}) — refusing`);
  }

  const webState = manifest.includes_web_state ?? manifest.includes_leveldb;
  if (webState && spotifyRunning()) {
    throw new Error(
      "Spotify is running — quit it first: Local Storage and IndexedDB are locked by the client while it runs",
    );
  }

  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const rbDir = path.join(ROLLBACK_DIR, `pre-restore-${ts}`);
  const stage = path.join(DATA_DIR, `restore-stage-${ts}`);
  fs.mkdirSync(stage, { recursive: true });

  const untar = sh("tar", ["-xzf", tarPath, "-C", stage], { timeout: 300_000 });
  if (!untar.ok) throw new Error(`tar extract failed: ${untar.err}`);

  for (const e of manifest.entries) {
    const from = path.join(stage, e.dest);
    if (!fs.existsSync(from)) { note(`missing in archive, skipped: ${e.dest}`); continue; }
    if (fs.existsSync(e.src)) {
      const keep = path.join(rbDir, e.dest);
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.cpSync(e.src, keep, { recursive: true, dereference: false });
    }
    fs.rmSync(e.src, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(e.src), { recursive: true });
    fs.cpSync(from, e.src, { recursive: true, dereference: false });
    note(`restored ${e.dest}`);
  }

  fs.rmSync(stage, { recursive: true, force: true });

  if (apply) {
    const bin = path.join(P.spiceHome, "spicetify");
    if (fs.existsSync(bin)) {
      note("running spicetify apply…");
      const a = sh(bin, ["apply"], { timeout: 180_000 });
      note(a.ok ? "spicetify apply ok" : `spicetify apply failed: ${a.err || a.out}`);
    }
  }

  // A restore that brings back a different Spicetify version than the one that
  // made the backup is worth flagging, not silently accepting.
  const now = spicetifyVersion();
  if (manifest.spicetify?.version && now && now !== manifest.spicetify.version) {
    note(`warning: backup was made with Spicetify ${manifest.spicetify.version}, you have ${now}`);
  }
  note(`rollback copy of the previous state: ${rbDir}`);
  return { id, restored: manifest.entries.length, rollback: rbDir, manifest };
}

// -------------------------------------------------------------------- http

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
};
const readBody = (req) =>
  new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });

const STARTED_AT = new Date().toISOString();

function startServer({ port = 8787 } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        const html = fs.readFileSync(path.join(HERE, "ui.html"));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      if (url.pathname === "/api/changelog") {
        return json(res, 200, { ok: true, version: VERSION, versions: changelog() });
      }
      if (url.pathname === "/api/health") {
        return json(res, 200, { ok: true, build: BUILD, pid: process.pid, started: STARTED_AT });
      }
      if (url.pathname === "/api/status") return json(res, 200, await status());
      if (url.pathname === "/api/backups") return json(res, 200, { backups: listBackups() });
      if (url.pathname === "/api/verify") return json(res, 200, await verifyState());
      if (url.pathname === "/api/settings") {
        if (req.method === "POST") { log.length = 0; return json(res, 200, { ok: true, settings: applySettings(await readBody(req)), log }); }
        return json(res, 200, readSettings());
      }
      if (url.pathname === "/api/avatar") {
        const st = readSettings();
        if (!st.avatar || !fs.existsSync(st.avatar)) return json(res, 404, { ok: false, error: "no avatar" });
        const ext = path.extname(st.avatar).toLowerCase();
        const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
        const buf = fs.readFileSync(st.avatar);
        res.writeHead(200, { "content-type": mime, "content-length": buf.length, "cache-control": "no-store" });
        return res.end(buf);
      }
      if (url.pathname === "/api/reveal" && req.method === "POST") {
        const b = await readBody(req);
        log.length = 0;
        return json(res, 200, { ok: true, ...revealLocation(b.key), log });
      }
      if (url.pathname === "/api/delete" && req.method === "POST") {
        const b = await readBody(req);
        log.length = 0;
        return json(res, 200, { ok: true, ...deleteBackup(b.id), log, backups: listBackups() });
      }
      if (url.pathname === "/api/backup" && req.method === "POST") {
        const b = await readBody(req);
        log.length = 0;
        const m = await backup({ note: b.note || "", preset: b.preset || null, groups: b.groups || null });
        return json(res, 200, { ok: true, id: m.id, log, backups: listBackups() });
      }
      if (url.pathname === "/api/restore" && req.method === "POST") {
        const b = await readBody(req);
        log.length = 0;
        const r = await restore(b.id, { apply: b.apply !== false });
        return json(res, 200, { ok: true, ...r, log, backups: listBackups() });
      }
      if (url.pathname === "/api/freeze" && req.method === "POST") {
        log.length = 0; await freeze(); return json(res, 200, { ok: true, log });
      }
      if (url.pathname === "/api/unfreeze" && req.method === "POST") {
        log.length = 0; await unfreeze(); return json(res, 200, { ok: true, log });
      }
      if (url.pathname === "/api/update" && req.method === "POST") {
        log.length = 0;
        const r = await guardedUpdate();
        return json(res, 200, { ok: true, ...r, log });
      }
      if (url.pathname === "/api/range" && req.method === "POST") {
        return json(res, 200, await spicetifyRange({ refresh: true }));
      }
      json(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      json(res, 500, { ok: false, error: String(e.message || e), log });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port, build: BUILD, started: STARTED_AT }));
      } catch {}
      const bye = () => { try { fs.unlinkSync(PID_FILE); } catch {}; process.exit(0); };
      for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, bye);
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function isUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch { return false; }
}

function openBrowser(url) {
  const opener = process.env.BROWSER || "xdg-open";
  try { spawn(opener, [url], { detached: true, stdio: "ignore" }).unref(); } catch {}
}

// --------------------------------------------------------------------- cli

function usage() {
  return `SpiceGuard — keep Spotify inside Spicetify's window, and snapshot everything.

  spiceguard status              versions, compatibility, frozen?, backups
  spiceguard freeze              stop Spotify from auto-updating (flatpak mask)
  spiceguard unfreeze            allow updates again
  spiceguard update              guarded update: rolls back if it exceeds the ceiling
  spiceguard backup [--preset full|config|state] [--include config,runtime,prefs,localstorage,indexeddb] [--note "…"]
  spiceguard backups             list snapshots
  spiceguard verify [id]         prove each plugin's storage key is in the live store AND the backup
  spiceguard restore [id|latest] restore a snapshot (keeps an undo copy)
  spiceguard delete <id>         remove a snapshot
  spiceguard reveal <key>        open config|runtime|localstorage|indexeddb|backups|data in the file manager
  spiceguard settings [k=v …]    show or set profile_name / backup_dir / default_preset / avatar
  spiceguard changelog           print CHANGELOG.md as parsed by the app
  spiceguard range [--refresh]   show where the supported window came from
  spiceguard ui                  open the local web UI (starts it if needed)
  spiceguard serve [--port N]    run the UI server in the foreground

Data: ${DATA_DIR}`;
}

/**
 * SpiceGuard drives the Spotify *flatpak*: freeze = `flatpak mask`, update = `flatpak update`,
 * rollback = `flatpak update --commit=…`. Flatpak exists on Linux only, so on Windows and macOS
 * there is nothing for it to control — say that plainly instead of failing with ENOENT later.
 */
function assertSupportedPlatform() {
  const platform = process.env.SPICEGUARD_FAKE_PLATFORM || process.platform;
  const known = ["linux", "win32", "darwin"];

  if (!known.includes(platform)) {
    console.error(`SpiceGuard does not know how to manage Spotify on "${platform}". Nothing has been changed.`);
    process.exit(2);
  }

  // Linux drives Flatpak; the other platforms do not need it.
  if (platform === "linux") {
    const fp = sh("flatpak", ["--version"]);
    if (!fp.ok && process.env.SPICEGUARD_ALLOW_UNSUPPORTED !== "1") {
      console.error("SpiceGuard on Linux needs the `flatpak` command, and it is not installed. Nothing has been changed.");
      process.exit(2);
    }
  }
}

async function main() {
  assertSupportedPlatform();

  const [cmd = "status", ...rest] = process.argv.slice(2);
  const flag = (n) => rest.includes(n);
  const value = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };

  switch (cmd) {
    case "status": {
      const s = await status();
      console.log(`Spotify      : ${s.spotify.version ?? "<not installed>"}${s.spotify.commit ? ` (${s.spotify.commit.slice(0, 12)})` : ""}`);
      console.log(`Spicetify    : ${s.spicetify.version ?? "<unknown>"}`);
      console.log(`Window       : ${s.range.min} .. ${s.range.max}`);
      console.log(`Compatible   : ${s.compatibility}`);
      console.log(`Auto-update  : ${s.masked ? "FROZEN" : "ENABLED"}`);
      console.log(`Backups      : ${s.backups.length}${s.backups.length ? ` (latest ${s.backups[0].id})` : ""}`);
      console.log(`Range source : ${s.range.source}`);
      if (s.spotify.commit) console.log(`Commit       : ${s.spotify.commit}`);
      break;
    }
    case "freeze": await freeze(); break;
    case "unfreeze": await unfreeze(); break;
    case "update": {
      const r = await guardedUpdate();
      console.log(`\nresult: ${r.before} → ${r.after}${r.rolled_back ? " (rolled back)" : ""}, frozen=${r.masked}`);
      break;
    }
    case "backup": {
      const preset = value("--preset") || null;
      const inc = value("--include");
      const m = await backup({
        note: value("--note") || "",
        preset: inc ? null : preset,
        groups: inc ? inc.split(",").map((x) => x.trim()).filter(Boolean) : null,
      });
      console.log(`\nok: ${m.id}`);
      break;
    }
    case "verify": {
      const v = await verifyState({ against: rest[0] || "latest" });
      const liveN = v.stores.map((s) => s.label).join(", ") || "none";
      console.log(`live stores : ${liveN}`);
      console.log(`keys found  : ${v.rows.length}   in live: ${v.rows.filter((r) => r.in_live).length}`);
      for (const r of v.rows) {
        const mark = r.in_live ? "ok " : "-- ";
        const b = !r.in_live ? "not set" : r.in_backup === null ? "no backup" : r.in_backup ? "backed up" : "MISSING";
        console.log(`  ${mark}${r.key.padEnd(28)} ${b.padEnd(9)} ${r.defined_in[0] ?? ""}`);
      }
      if (v.missing_backup.length) console.log(`\nNOT IN BACKUP: ${v.missing_backup.join(", ")}`);
      console.log("\narchives:");
      for (const a of v.archives) {
        const scope = a.has_browser_store ? "" : "  ⚠ no Browser Local Storage (made before the profile fix — settings not included)";
        console.log(`  ${a.ok ? "ok  " : "BAD "}${a.id}  ${a.files ?? "?"} files  ${a.ok ? "" : a.present ? "hash mismatch" : "archive missing"}${scope}`);
      }
      if (v.missing_backup.length) console.log(`\nLIVE BUT NOT IN BACKUP (real gap): ${v.missing_backup.join(", ")}`);
      if (v.not_set.length) console.log(`\ndeclared in code, never written (defaults / unused): ${v.not_set.length} keys`);
      break;
    }
    case "changelog": {
      const vs = changelog();
      if (!vs.length) return console.log("no changelog");
      for (const v of vs) {
        console.log(`${v.version}  ${v.date}`);
        for (const [name, items] of Object.entries(v.sections)) {
          console.log(`  ${name}`);
          for (const it of items) console.log(`    - ${it}`);
        }
      }
      break;
    }
    case "settings": {
      const pairs = rest.filter((a) => a.includes("="));
      if (pairs.length) {
        const body = {};
        for (const p of pairs) { const [k, ...v] = p.split("="); body[k] = v.join("="); }
        applySettings(body);
      }
      console.log(JSON.stringify(readSettings(), null, 2));
      break;
    }
    case "delete": {
      deleteBackup(rest[0]);
      break;
    }
    case "reveal": {
      revealLocation(rest[0]);
      break;
    }
    case "backups": {
      const bs = listBackups();
      if (!bs.length) return console.log("no backups yet");
      for (const b of bs) {
        console.log(`${b.id}  ${b.spotify ?? "?"}  ${String(b.files).padStart(4)} files  ${bytesHuman(b.bytes).padStart(9)}  ${b.note}`);
      }
      break;
    }
    case "restore": {
      const r = await restore(rest[0], { apply: !flag("--no-apply") });
      console.log(`\nrestored ${r.id} (${r.restored} entries)`);
      break;
    }
    case "range": {
      const r = await spicetifyRange({ refresh: flag("--refresh") });
      console.log(`${r.min} .. ${r.max}\n  ${r.source}`);
      break;
    }
    case "serve": {
      const port = Number(value("--port") || process.env.SPICEGUARD_PORT || 8787);
      const { url } = await startServer({ port });
      console.log(`SpiceGuard UI: ${url}`);
      break;
    }
    case "ui": {
      const port = Number(process.env.SPICEGUARD_PORT || 8787);
      // A long-running server keeps its old code in memory. Reusing it means the
      // page talks to a different build than the one on disk — that is exactly how
      // a missing endpoint turned into "Cannot read properties of undefined".
      if (await isUp(port)) {
        let stale = false, theirPid = null;
        try {
          const h = await (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) })).json();
          stale = h.build !== BUILD;
          theirPid = h.pid;
        } catch { stale = true; } // older builds have no /api/health at all
        if (stale) {
          console.log(`restarting stale server on :${port}${theirPid ? ` (pid ${theirPid})` : ""}`);
          try {
            const cmd = fs.readFileSync(`/proc/${theirPid}/cmdline`, "utf8").replace(/\0/g, " ");
            if (cmd.includes("spiceguard.mjs")) process.kill(theirPid, "SIGTERM");
          } catch {}
          for (let i = 0; i < 40 && (await isUp(port)); i++) await sleep(150);
          if (await isUp(port) && theirPid) { try { process.kill(theirPid, "SIGKILL"); } catch {} await sleep(300); }
        }
      }
      if (!(await isUp(port))) {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "serve", "--port", String(port)], {
          detached: true, stdio: "ignore",
        });
        child.unref();
        for (let i = 0; i < 40 && !(await isUp(port)); i++) await sleep(150);
      }
      const url = `http://127.0.0.1:${port}`;
      openBrowser(url);
      console.log(`opened ${url}`);
      break;
    }
    case "help": case "--help": case "-h": console.log(usage()); break;
    default:
      console.error(`unknown command: ${cmd}\n`);
      console.log(usage());
      process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(`error: ${e.message || e}`);
  process.exitCode = 1;
});
