# Changelog

All notable changes to SpiceGuard. Format: one section per version, dated, grouped into
Added / Changed / Fixed. This file is the single source of truth — the in-app changelog and the
GitHub release notes are generated from it, never written separately.

## [1.1.1] - 2026-12-02

### Fixed

- **CI failed on 1.1.0**: `spiceguard changelog` (and any read-only command) exited 2 on a machine without
  `flatpak`, which is exactly what a GitHub runner is. Flatpak is now checked only where it is used —
  Spotify probes and freeze — so `changelog`, `version` and `help` work everywhere.
- `freeze`/`unfreeze` go through the platform layer on every OS (Linux included), so a missing `flatpak` now reads
  "flatpak is not installed — SpiceGuard needs it to freeze Spotify on Linux" instead of a raw `spawnSync ENOENT`.
- `flatpak mask` gets 120 s instead of 20 s; on a real machine it takes ~5 s and was timing out intermittently.

## [1.1.0] - 2026-12-02

### Added

- **Windows and macOS support** behind a platform layer (`src/platform.mjs`):
  - **Windows** — finds `%APPDATA%\Spotify\Spotify.exe`, reads its version, and freezes auto-updates by
    replacing the `Update` folder with a file the updater cannot use. Detects the **Microsoft Store** build and
    refuses, because Spicetify cannot patch a packaged app.
  - **macOS** — reads `/Applications/Spotify.app`'s version; freezing is explicitly *not* implemented and says so
    rather than pretending.
  - **Linux** — unchanged: `flatpak mask`, `flatpak update --commit`.
- Launchers: `spiceguard.cmd` (Windows), `spiceguard.sh` (Linux/macOS), plus the existing `npx spiceguard`.
- Each platform keeps its data in the right place (`%APPDATA%\spiceguard`, `~/Library/Application Support/spiceguard`,
  `~/.local/share/spiceguard`).

### Changed

- The "Linux only" gate is gone; only unknown platforms are refused.

## [1.0.2] - 2026-12-02

### Fixed

- **Says what it cannot do, instead of failing halfway.** SpiceGuard drives Spotify through Flatpak, which is
  Linux only. On Windows and macOS it now exits immediately with status 2 and a plain explanation
  ("This machine reports \"win32\"… Nothing has been changed.") rather than throwing `ENOENT` from a
  `flatpak` call. `SPICEGUARD_ALLOW_UNSUPPORTED=1` bypasses the gate for experiments.
- Missing `flatpak` on a Linux box is reported the same way.

### Changed

- README states the platform at the top. 43/43 e2e assertions still pass.

## [1.0.1] - 2026-11-29

### Added

- Storage panel breaks the config folder into separate rows — Config file, Extensions, Themes and
  Custom apps — each with its own size and `open` shortcut. A single "Spicetify config" row hid
  where the space actually goes.

## [1.0.0] - 2026-11-29

### Added

- Local web UI served on `127.0.0.1:8787`, palette taken from the Spicetify Comfy theme.
- CLI: `status`, `backup`, `backups`, `restore`, `delete`, `verify`, `reveal`, `settings`,
  `range`, `freeze`, `unfreeze`, `update`, `serve`, `ui`, `changelog`.
- Version guard: `flatpak mask` enforcement, ceiling parsed from the newest `spicetify/cli`
  release notes (cached 6 h, built-in fallback), and rollback to the recorded commit when an
  update lands above the ceiling.
- Snapshots named `<profile>-<date>-<preset>`, with presets `full` / `config` / `state` /
  `custom` and eight selectable groups: config file, extensions, themes, custom apps,
  Spicetify runtime, Spotify prefs, Local Storage, IndexedDB.
- `verify`: reads the installed plugins for the storage keys they use, checks each key against
  the live store and the newest snapshot, and re-hashes every archive against its manifest.
- Storage panel with per-row "open" in the file manager; whitelisted location keys only.
- Settings: profile name (snapshot prefix), optional avatar image, backup folder, default preset.
- Themes panel: installed themes, active theme and colour scheme.
- Snapshot table with type badge, contents, files, size, restore and delete.

### Changed

- `full` no longer includes `~/.spicetify` (Spicetify's own install). It is opt-in as
  `Spicetify runtime`: stock assets are reproducible by reinstalling the recorded version, and
  the 11 MB CLI binary is never copied. Enabled items living only there (lyrics-plus) are still
  captured through the `apps` group.
- Snapshots store finer-grained paths (`config-spicetify/…`, `dot-spicetify/…`, `spotify/…`);
  older archives still restore because each manifest carries its own source paths.

### Fixed

- Backups were copying the wrong CEF profile: `Default/Local Storage` (nearly empty) instead of
  `Browser/Local Storage`, so plugin settings were silently missing. Store locations are now
  discovered, and IndexedDB (Marketplace, Syncify, listening-stats) is included.
- Spotify prefs contained an encrypted `autologin.saved_credentials` blob; it is stripped before
  archiving.
- `verify` reported keys that were never written as "missing from backup"; only live-but-absent
  keys are flagged now.
- The UI threw `Cannot read properties of undefined (reading 'map')` when it talked to an older
  server build. Error bodies are handled, and `spiceguard ui` restarts a stale server.
