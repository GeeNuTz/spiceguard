#!/usr/bin/env bash
# End-to-end test for SpiceGuard. Uses a throwaway HOME and stub binaries, so it
# never touches the real Spotify/Spicetify install and needs no privileges.
set -uo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)/src/spiceguard.mjs"
T="$(mktemp -d)"
export SPICEGUARD_HOME="$T/home"
export SPICEGUARD_QUIET=1
mkdir -p "$T/home" "$T/bin" "$SPICEGUARD_HOME"

pass=0; fail=0
ok()   { pass=$((pass+1)); printf '  ok   %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf '  FAIL %s\n' "$1"; }
check(){ if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }

# ---- fixtures -------------------------------------------------------------
CFG="$SPICEGUARD_HOME/.config/spicetify"
DOT="$SPICEGUARD_HOME/.spicetify"
SPB="$SPICEGUARD_HOME/.var/app/com.spotify.Client"
mkdir -p "$CFG/Extensions" "$CFG/Themes/Comfy" "$CFG/CustomApps/marketplace" \
         "$DOT/Extensions" "$DOT/Themes" "$DOT/CustomApps/lyrics-plus" "$DOT/jsHelper" \
         "$SPB/config/spotify" \
         "$SPB/cache/spotify/Browser/Local Storage/leveldb" \
         "$SPB/cache/spotify/Browser/IndexedDB/https_xpui.app.spotify.com_0.indexeddb.leveldb"

printf 'extensions = drift.js|LibX-Reborn.js\ncustom_apps = marketplace|lyrics-plus\ncurrent_theme = Comfy\n[Backup]\nversion = 1.2.95.453.g0eeebbed\n' > "$CFG/config-xpui.ini"
printf 'comfy-original' > "$CFG/Themes/Comfy/color.ini"
printf 'extension-one' > "$CFG/Extensions/drift.js"
printf '{"name":"marketplace"}' > "$CFG/CustomApps/marketplace/manifest.json"
printf 'libx' > "$DOT/Extensions/LibX-Reborn.js"
printf 'declare const Spicetify: any;' > "$DOT/globals.d.ts"
printf 'lyrics' > "$DOT/CustomApps/lyrics-plus/index.js"
mkdir -p "$DOT/Extensions" && printf 'libx' > "$DOT/Extensions/LibX-Reborn.js"
printf 'autologin.username="abc123"\nautologin.saved_credentials="SECRET-BLOB"\nvolume=70\n' > "$SPB/config/spotify/prefs"
printf 'level-key' > "$SPB/cache/spotify/Browser/Local Storage/leveldb/000003.log"
printf 'idb-marketplace' > "$SPB/cache/spotify/Browser/IndexedDB/https_xpui.app.spotify.com_0.indexeddb.leveldb/000005.ldb"

# fake spicetify binary
cat > "$DOT/spicetify" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = "--version" ] && { echo "2.46.7"; exit 0; }
[ "${1:-}" = "apply" ] && { echo "applied"; exit 0; }
exit 0
EOF
chmod +x "$DOT/spicetify"

# stub flatpak: masks live in a file, version comes from $FAKE_SPOTIFY_VERSION
cat > "$T/bin/flatpak" <<'EOF'
#!/usr/bin/env bash
MASK="$MASKFILE"
case "${1:-}" in
  info)   printf 'Spotify\n   Version: %s\n    Commit: abc123def456789\n' "${FAKE_SPOTIFY_VERSION:-1.2.95.453.g0eeebbed}" ;;
  mask)
    if [ "${2:-}" = "--remove" ]; then grep -vx "com.spotify.Client" "$MASK" > "$MASK.t" 2>/dev/null; mv "$MASK.t" "$MASK" 2>/dev/null || : ;
    elif [ -n "${2:-}" ]; then echo "com.spotify.Client" >> "$MASK"
    else cat "$MASK" 2>/dev/null || :; fi ;;
  update) echo "stub-update" ;;
  *) : ;;
esac
exit 0
EOF
chmod +x "$T/bin/flatpak"
: > "$T/masks"
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/pgrep"; chmod +x "$T/bin/pgrep"
export PATH="$T/bin:$PATH"
export MASKFILE="$T/masks"
export FAKE_SPOTIFY_VERSION="1.2.95.453.g0eeebbed"

run()  { node "$SRC" "$@" 2>&1; }
# verbose variant: some assertions inspect the operation log, which quiet mode hides
runv() { ( unset SPICEGUARD_QUIET; node "$SRC" "$@" ) 2>&1; }

echo "== status"
out=$(run status)
check "reports spotify version"        "grep -q '1.2.95' <<<'$out'"
check "reports spicetify version"      "grep -q '2.46.7' <<<'$out'"
check "reports ENABLED when unmasked"  "grep -q 'ENABLED' <<<'$out'"

echo "== freeze / unfreeze"
run freeze >/dev/null
check "freeze writes mask"             "grep -qx com.spotify.Client '$T/masks'"
run unfreeze >/dev/null
check "unfreeze clears mask"           "! grep -qx com.spotify.Client '$T/masks'"

echo "== backup"
run backup --note "e2e baseline" >/dev/null
B1=$(ls "$SPICEGUARD_HOME/.local/share/spiceguard/backups" | head -1)
check "backup dir created"             "[ -d '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1' ]"
check "manifest exists"                "[ -f '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/manifest.json' ]"
check "archive exists"                 "[ -f '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' ]"
check "no staging dir left behind"     "[ ! -d '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/stage' ]"
check "manifest counts files"          "node -e \"const m=require('$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/manifest.json');process.exit(m.file_count>5?0:1)\""
check "manifest records web state"     "node -e \"const m=require('$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/manifest.json');process.exit(m.includes_web_state?0:1)\""
check "archive has Browser localstorage" "tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' | grep -q 'spotify/local-storage-browser'"
check "archive has IndexedDB"          "tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' | grep -q 'spotify/indexeddb'"
check "binary not copied into archive" "! tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' | grep -q 'dot-spicetify/spicetify$'"

check "full excludes dot folder by default" "! tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' | grep -q 'dot-spicetify/jsHelper'"
check "full captures dot-only enabled app" "tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' | grep -q 'dot-spicetify/enabled/CustomApps/lyrics-plus'"
check "name is profile-date-type"      "echo '$B1' | grep -Eq '^[A-Za-z0-9._-]+-[0-9]{4}-[0-9]{2}-[0-9]{2}-full$'"
check "credentials stripped from prefs" "! tar -xzOf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' ./spotify/prefs | grep -q SECRET-BLOB"
check "prefs still keeps settings"      "tar -xzOf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz' ./spotify/prefs | grep -q volume=70"

echo "== selective backup"
run backup --preset config >/dev/null
B2=$(ls "$SPICEGUARD_HOME/.local/share/spiceguard/backups" | grep config | head -1)
check "config preset is named *-config" "echo '$B2' | grep -q -- '-config$'"
check "config preset has files"         "tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B2/files.tar.gz' | grep -q 'config-spicetify'"
check "config preset has no stores"     "! tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B2/files.tar.gz' | grep -q 'spotify/local-storage'"
check "config preset no IndexedDB"      "! tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B2/files.tar.gz' | grep -q 'spotify/indexeddb'"

echo "== runtime is opt-in"
run backup --include configfile,runtime >/dev/null
B3=$(ls "$SPICEGUARD_HOME/.local/share/spiceguard/backups" | grep custom | head -1)
check "explicit runtime includes dot"   "tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B3/files.tar.gz' | grep -q 'dot-spicetify/jsHelper'"
check "explicit runtime skips binary"   "! tar -tzf '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B3/files.tar.gz' | grep -q 'dot-spicetify/spicetify$'"

echo "== settings drive the name"
run settings profile_name=TestUser >/dev/null
run backup --preset state >/dev/null
check "name uses profile setting"       "ls '$SPICEGUARD_HOME/.local/share/spiceguard/backups' | grep -q '^TestUser-.*-state$'"
check "state preset has stores"         "tar -tzf '$(ls -d $SPICEGUARD_HOME/.local/share/spiceguard/backups/TestUser-*-state | head -1)/files.tar.gz' | grep -q 'spotify/local-storage-browser'"

echo "== delete"
run delete "$B2" >/dev/null
check "snapshot deleted"                "[ ! -d '$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B2' ]"

echo "== list"
out=$(run backups)
check "lists the snapshot"             "grep -q '$B1' <<<'$out'"
check "shows the note"                 "grep -q 'e2e baseline' <<<'$out'"

echo "== mutate, then restore"
printf 'comfy-MUTATED' > "$CFG/Themes/Comfy/color.ini"
rm -f "$CFG/Extensions/drift.js"
printf 'level-MUTATED' > "$SPB/cache/spotify/Browser/Local Storage/leveldb/000003.log"
printf 'idb-MUTATED' > "$SPB/cache/spotify/Browser/IndexedDB/https_xpui.app.spotify.com_0.indexeddb.leveldb/000005.ldb"
run restore "$B1" >/dev/null
check "theme file restored"            "grep -qx comfy-original '$CFG/Themes/Comfy/color.ini'"
check "deleted extension restored"     "[ -f '$CFG/Extensions/drift.js' ]"
check "localStorage restored"          "grep -qx level-key '$SPB/cache/spotify/Browser/Local Storage/leveldb/000003.log'"
check "IndexedDB restored"             "grep -qx idb-marketplace '$SPB/cache/spotify/Browser/IndexedDB/https_xpui.app.spotify.com_0.indexeddb.leveldb/000005.ldb'"
check "rollback copy kept"             "ls '$SPICEGUARD_HOME/.local/share/spiceguard/rollback' | grep -q pre-restore"

echo "== restore refuses on corrupted archive"
printf 'tampered' >> "$SPICEGUARD_HOME/.local/share/spiceguard/backups/$B1/files.tar.gz"
out=$(run restore "$B1" 2>&1)
check "hash mismatch is refused"       "grep -q 'hash mismatch' <<<'$out'"
check "live config untouched"          "grep -qx comfy-original '$CFG/Themes/Comfy/color.ini'"

echo "== guarded update: overshoot must roll back"
# backup a fresh copy first (previous archive is now intentionally corrupt)
run backup --note "pre-update" >/dev/null
export FAKE_SPOTIFY_VERSION="1.4.0.999"; runv update > "$T/upd.txt" 2>&1
check "detects overshoot"              "grep -q 'REFUSED' '$T/upd.txt'"
check "attempts rollback"              "grep -q 'rolling back' '$T/upd.txt'"
[ -s "$T/upd.txt" ] || echo "   (empty upd.txt)"
check "re-freezes afterwards"          "grep -qx com.spotify.Client '$T/masks'"

echo "== guarded update: inside window keeps version"
export FAKE_SPOTIFY_VERSION="1.3.5.100"; runv update > "$T/upd2.txt" 2>&1
check "accepts in-window version"      "! grep -q 'REFUSED' '$T/upd2.txt'"
check "re-applies spicetify"           "grep -q 'spicetify apply' '$T/upd2.txt'"

echo "== no-backup restore is a clean error"
export SPICEGUARD_HOME="$T/empty"; mkdir -p "$SPICEGUARD_HOME"
out=$(run restore latest 2>&1)
check "errors instead of crashing"     "grep -q 'no backups' <<<'$out'"

echo
printf 'passed %d, failed %d\n' "$pass" "$fail"
rm -rf "$T"
[ "$fail" -eq 0 ]
