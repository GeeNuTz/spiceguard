# Contributing

## Try it

```sh
node src/spiceguard.mjs status    # read-only
node src/spiceguard.mjs serve     # UI on 127.0.0.1:8787
```

## Before you push

```sh
npm run verify     # version consistency, changelog, README assets, secrets, full test suite
```

`verify` is the gate: if it is red, nothing is pushed, tagged or released.

## Rules

- **CHANGELOG.md is the source of truth.** The in-app changelog and the GitHub release notes are
  generated from it — never write a third copy. A behaviour change without a changelog entry is
  an incomplete change.
- Tests are part of the change: `bash test/e2e.sh` must stay green, and new behaviour needs an
  assertion. The suite runs against a throwaway `SPICEGUARD_HOME`, so it never touches a real
  Spotify install and needs no root.
- Single file runtime (`src/spiceguard.mjs`) with no dependencies. Tests and tooling may use
  Node built-ins only.
- English for code, comments, docs and UI.
- No secrets, no personal data (accounts, library contents) in commits, screenshots or fixtures.
