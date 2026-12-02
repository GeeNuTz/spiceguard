# SpiceGuard

> **Platform support**
>
> | OS | Spotify from | freeze | version window | backups |
> |---|---|---|---|---|
> | **Linux** | Flatpak (`com.spotify.Client`) | `flatpak mask` | yes | yes |
> | **Windows** | spotify.com installer — **not** the Microsoft Store build | blocks `%APPDATA%\Spotify\Update` | yes | yes |
> | **macOS** | /Applications/Spotify.app | **not supported** (Squirrel updater not blocked) | yes | yes |
>
> Spicetify itself does not work with Microsoft Store Spotify, so SpiceGuard says so instead of patching
> something that cannot be patched. Launch with `spiceguard.cmd` (Windows), `./spiceguard.sh` (Linux/macOS)
> or `npx spiceguard`.


![SpiceGuard UI](docs/screenshots/ui.png)

Keeps Spotify inside the version window Spicetify supports, and snapshots everything that makes
your install *yours* so a bad day is a restore away.

Two questions this answers:

- **"Why does the block work, and what is actually doing the blocking?"** — `flatpak mask`. Not
  this app. See below.
- **"Where did my Comfy settings, Marketplace state and snippets go?"** — they were never in
  `~/.config/spicetify` at all. See *What gets backed up*.

## Snapshots: presets, names, selective contents

A snapshot is named **`<profile>-<YYYY-MM-DD>-<preset>`** (e.g. `GeeNuTz-2026-11-29-full`), so the
folder tells you whose setup it is and what it holds without opening the manifest.

| Preset | Groups | Use |
|---|---|---|
| `full` | configfile, extensions, themes, apps, prefs, localstorage, indexeddb | rebuild everything |
| `config` | configfile, extensions, themes, apps | files only, no plugin state |
| `state` | localstorage, indexeddb | plugin state only, no files |
| `custom` | anything | pick groups in the UI / `--include` on the CLI |

Groups: `configfile` (config-xpui.ini) · `extensions` · `themes` · `apps` (CustomApps) ·
`prefs` · `localstorage` · `indexeddb` · `runtime`.

**`runtime` is opt-in and not part of `full`.** `~/.spicetify` is Spicetify's own install — stock
apps, `jsHelper`, `css-map.json` — which a reinstall of the version recorded in the manifest
reproduces; the 11 MB CLI binary is never copied either way. The one thing that genuinely mattered
there is an enabled app living only in that folder (`lyrics-plus` today), and that is captured by
`apps` regardless via `--include`-aware dot-only detection.

**Spotify prefs are sanitised on copy**: the file contains an encrypted
`autologin.saved_credentials` blob, which is stripped before archiving. Playback settings survive;
the credential blob never enters a backup.

## Settings

`~/.local/share/spiceguard/settings.json` (UI: Settings, CLI: `spiceguard settings`):

- `profile_name` — prefix for snapshot names. Spotify does **not** expose your display name to a
  local page (prefs only carries an obfuscated account id), so this defaults to your system user
  and is editable.
- `avatar` — optional absolute image path, served via `/api/avatar`; initials are used otherwise.
- `backup_dir` — where snapshots live (absolute path, created on save).
- `default_preset` — what the UI preselects.

Every storage row in the UI has **open**, which reveals that folder in the file manager. Only known
keys are accepted server-side — no arbitrary paths.

## How the block actually works

Three layers, weakest to strongest:

| Layer | Mechanism | What it stops |
|---|---|---|
| 1 | `flatpak mask com.spotify.Client` | Automatic updates **and** `flatpak update` for that ref |
| 2 | the ceiling check on `update` | A manual update that would land past Spicetify's max |
| 3 | rollback to the recorded commit | Being stuck on a too-new build if layer 2 still lost |

Only layer 1 is enforcement. Layers 2–3 are recovery. Nothing can stop a root user from
`flatpak unmask && flatpak update` — that is by design, and is why the rollback path exists.

The ceiling is not hardcoded guesswork: it is parsed out of the **Compatibility** block of the
latest `spicetify/cli` release notes (`Spotify for **Linux**: x -> y`), cached for 6 h, with a
built-in fallback if GitHub is unreachable. The status screen always shows where the number came
from.

## What gets backed up

| Path | Why |
|---|---|
| `~/.config/spicetify/config-xpui.ini` | extensions list, custom apps, theme, prefs path |
| `~/.config/spicetify/{Extensions,Themes,CustomApps}` | your JS, themes, Marketplace-installed apps |
| `~/.spicetify/{Extensions,Themes,CustomApps,jsHelper,globals.d.ts,css-map.json}` | Spicetify's own runtime assets |
| `~/.var/app/com.spotify.Client/config/spotify/prefs` | Spotify client prefs |
| `cache/spotify/*/Local Storage/leveldb` (**all profiles**) | every `Spicetify.LocalStorage` / `localStorage` key: Comfy, Marketplace flags, Drift, Genres, Syncify config, lyrics-plus options, trashbin lists, … |
| `cache/spotify/*/IndexedDB` (**all profiles**) | Marketplace catalogue/installed DB, **Syncify's database**, listening-stats history |

Store locations are **discovered**, not hardcoded. That matters: the XPUI renderer uses the
`Browser` CEF profile — an earlier version of this tool copied `Default/…` and produced a backup
that looked fine but contained almost no settings at all.

Deliberately **not** copied:

- `~/.spicetify/spicetify` (11 MB binary) — its version and sha256 go in the manifest instead.
- Spotify `Users/` (account data).

Every snapshot is a directory with `manifest.json` + `files.tar.gz`, and the manifest records the
Spotify version + commit, Spicetify version, ceiling range and the archive's sha256.

## Restore semantics

1. Archive hash is verified against the manifest — a tampered archive is refused.
2. The current live directories are **copied to `rollback/pre-restore-<ts>/`**, not deleted.
3. Files are replaced, then `spicetify apply` runs.
4. If the snapshot contains LevelDB, Spotify must be closed first (it is checked, and the restore
   refuses rather than corrupting the store).

## Proving coverage (`verify`)

Copied files are not proof. `verify` reads the installed plugins for the storage keys they call,
then checks each key against (a) the live store and (b) the newest snapshot:

```
spiceguard verify          # or the "Verify state" button
```

Output distinguishes three cases, because they are not the same problem:

- `backed up` — key exists live and is in the archive
- `GAP / MISSING` — key exists live but is **not** in the archive (the only real failure)
- `not set` — declared in code but never written yet (defaults, or a plugin you never configured)

The per-key probe is a heuristic (a key built at runtime is invisible to it). The actual guarantee
is structural: the whole store directory is copied, so anything present at backup time is included.

## Commands

```
spiceguard status              versions, compatibility, frozen?, snapshots
spiceguard freeze | unfreeze
spiceguard update              unmask → update → roll back if it overshoots → remask → apply
spiceguard backup [--note "…"] [--no-leveldb]
spiceguard backups
spiceguard restore [id|latest]
spiceguard verify [id]
spiceguard range [--refresh]
spiceguard ui                  open the local UI (starts the server if needed)
spiceguard serve [--port N]
```

`spotify-pin` is kept as a thin alias.

## Install locations

| What | Where |
|---|---|
| Launcher | `~/.local/bin/spiceguard` (points at this source tree) |
| App menu entry | `~/.local/share/applications/spiceguard.desktop` |
| Data (snapshots, settings, rollback) | `~/.local/share/spiceguard/` |

The launcher references the workspace path on purpose: the source stays version-controlled, no
duplicated copy to drift.

## Tests

```
bash test/e2e.sh
```

Uses a throwaway `SPICEGUARD_HOME` plus stub `flatpak`/`pgrep`/`spicetify`, so it never touches the
real install and needs no root. 26 assertions covering: status, mask/unmask, backup contents,
manifest integrity, restore (including a deleted file and LevelDB), tampered-archive refusal,
overshoot rollback, in-window acceptance, and the empty-state error.

## Known limits

- **No pristine XPUI backup exists on this machine.** `spicetify backup` was never run and no
  `Backup/` directory exists, so `spicetify restore` has nothing to fall back on — recovering a
  broken patch means reinstalling the Spotify flatpak. Run `spicetify backup` once if you want that
  safety net; the directory is inside `~/.config/spicetify`, so snapshots pick it up automatically.

- Spicetify patches live in the system flatpak; that directory happens to be user-owned here, so
  `apply` needs no sudo. On a stock install it would.
- A restored LevelDB is read by Spotify on next start; a much newer Spotify may migrate/ignore it.
- The UI binds `127.0.0.1` only and has no auth — it is a single-user local tool.

## Credits & thanks

- **Spicetify** — the client patching this tool guards — [spicetify.app](https://spicetify.app)
- **`spicetify/cli` release notes** — the single source for the supported Spotify range; the ceiling
  is parsed from them, never hardcoded
- **flatpak**, **rclone**, **Node.js** — the plumbing it drives
- **The Comfy theme** — the palette the UI borrows

Thanks to the Spicetify maintainers for publishing a compatibility line in every release. Without
it, the version ceiling would be guesswork — and this tool would be guessing with your install.

## License

MIT — see [`LICENSE`](LICENSE).
