// Platform layer: everything that differs between Linux, Windows and macOS lives here.
//
// Linux  — Spotify via Flatpak: freeze = `flatpak mask`, updates/rollback = `flatpak update --commit`.
// Windows— Spotify from the spotify.com installer (NOT the Microsoft Store build: Spicetify cannot
//          patch a packaged appx). Freeze = block the updater folder. Updates are manual by design.
// macOS  — /Applications/Spotify.app. Version is readable; freezing the Sparkle updater is not
//          something this tool can guarantee, so it reports that instead of pretending.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLATFORM = process.env.SPICEGUARD_FAKE_PLATFORM || process.platform;

function sh(cmd, args, opts = {}) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: opts.timeout ?? 20000 }).trim() };
  } catch (e) {
    return { ok: false, out: (e.stdout || "").trim(), err: (e.stderr || e.message || "").trim() };
  }
}

// ------------------------------------------------------------------ Linux
const APP_ID = "com.spotify.Client";

const linux = {
  name: "linux",
  flavour: "flatpak",
  appId: APP_ID,
  updateNote: "flatpak update with --commit rollback",

  hasFlatpak() {
    return sh("flatpak", ["--version"]).ok;
  },

  info() {
    if (!linux.hasFlatpak()) {
      return { installed: false, version: null, commit: null, flavour: "none", note: "flatpak is not installed" };
    }
    const r = sh("flatpak", ["info", APP_ID]);
    if (!r.ok) return { installed: false, version: null, commit: null, flavour: "flatpak" };
    const g = (k) => (r.out.match(new RegExp(`^\\s*${k}:\\s*(.+)$`, "m")) || [])[1]?.trim() ?? null;
    return { installed: true, version: g("Version"), commit: g("Commit"), branch: g("Branch"), flavour: "flatpak" };
  },

  isMasked() {
    const r = sh("flatpak", ["mask"]);
    return r.ok && r.out.split("\n").some((l) => l.trim() === APP_ID);
  },

  freeze() {
    if (!linux.hasFlatpak()) throw new Error("flatpak is not installed — SpiceGuard needs it to freeze Spotify on Linux");
    if (linux.isMasked()) return { frozen: true, already: true };
    const r = sh("flatpak", ["mask", APP_ID], { timeout: 120000 });
    if (!r.ok) throw new Error(`flatpak mask failed: ${r.err}`);
    return { frozen: true };
  },

  unfreeze() {
    if (!linux.isMasked()) return { frozen: false, already: true };
    const r = sh("flatpak", ["mask", "--remove", APP_ID], { timeout: 120000 });
    if (!r.ok) throw new Error(`flatpak mask --remove failed: ${r.err}`);
    return { frozen: false };
  },

  running() {
    const r = sh("pgrep", ["-f", `${APP_ID}|spotify`]);
    return r.ok && r.out.length > 0;
  },

  updateSupported: true,
};

// ---------------------------------------------------------------- Windows
const win = {
  name: "win32",
  flavour: "installer",
  updateNote: "manual update from spotify.com (SpiceGuard does not drive the Windows updater)",

  spotifyExe() {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Spotify", "Spotify.exe");
  },

  storeBuild() {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const packages = path.join(local, "Packages");
    try {
      return fs.readdirSync(packages).some((d) => /^SpotifyAB\.SpotifyMusic_/i.test(d));
    } catch { return false; }
  },

  info() {
    const exe = win.spotifyExe();
    if (!fs.existsSync(exe) && !win.storeBuild()) {
      return { installed: false, version: null, commit: null, flavour: "none" };
    }
    if (!fs.existsSync(exe) && win.storeBuild()) {
      return { installed: true, version: null, commit: null, flavour: "store", note: "Microsoft Store build — Spicetify cannot patch it" };
    }
    const r = sh("powershell", ["-NoProfile", "-Command", `(Get-Item '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`]);
    return { installed: true, version: r.ok ? r.out.split("\n").pop().trim() : null, commit: null, flavour: "installer" };
  },

  // Blocking the updater: the folder %APPDATA%\Spotify\Update must not be a writable directory.
  // Replace it with a plain file so Spotify's updater cannot create its staging folder.
  updaterPath() {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Spotify", "Update");
  },

  isMasked() {
    try { return fs.statSync(win.updaterPath()).isFile(); } catch { return false; }
  },

  freeze() {
    if (win.storeBuild() && !fs.existsSync(win.spotifyExe())) {
      throw new Error("Microsoft Store Spotify — Spicetify cannot patch it, so freezing it is pointless");
    }
    const p = win.updaterPath();
    if (win.isMasked()) return { frozen: true, already: true };
    const folder = path.dirname(p);
    if (!fs.existsSync(folder)) {
      throw new Error(`Spotify folder not found at ${folder} — install Spotify from spotify.com first (the Store build cannot be frozen)`);
    }
    try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
    fs.writeFileSync(p, "SpiceGuard: the updater folder is intentionally a file so Spotify cannot stage an update.\n");
    return { frozen: true, path: p };
  },

  unfreeze() {
    const p = win.updaterPath();
    if (!win.isMasked()) return { frozen: false, already: true };
    fs.rmSync(p, { force: true });
    return { frozen: false };
  },

  running() {
    const r = sh("tasklist", ["/FI", "IMAGENAME eq Spotify.exe"]);
    return r.ok && /spotify\.exe/i.test(r.out);
  },

  updateSupported: false,
};

// ------------------------------------------------------------------ macOS
const mac = {
  name: "darwin",
  flavour: "app",
  appPath: "/Applications/Spotify.app",
  updateNote: "update through Squirrel; SpiceGuard does not drive it",

  info() {
    if (!fs.existsSync(mac.appPath)) return { installed: false, version: null, commit: null, flavour: "none" };
    const r = sh("defaults", ["read", path.join(mac.appPath, "Contents", "Info"), "CFBundleShortVersionString"]);
    return { installed: true, version: r.ok ? r.out.trim() : null, commit: null, flavour: "app" };
  },

  isMasked() { return false; },
  freeze() {
    throw new Error("freezing Spotify on macOS is not implemented — the Squirrel updater is not blocked by this tool. SpiceGuard will not pretend it did.");
  },
  unfreeze() { return { frozen: false, already: true }; },
  running() {
    const r = sh("pgrep", ["-x", "Spotify"]);
    return r.ok && r.out.length > 0;
  },
  updateSupported: false,
};

export const platform = PLATFORM === "win32" ? win : PLATFORM === "darwin" ? mac : linux;

export function supported() {
  return platform !== mac || true; // macOS runs, with freeze reported unsupported
}

export function describePlatform() {
  const info = platform.info();
  return {
    platform: platform.name,
    flavour: info.flavour,
    spotify: info.version,
    supported: platform.name !== "win32" || info.flavour !== "store",
    note: info.note || null,
  };
}
