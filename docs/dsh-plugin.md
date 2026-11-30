# dsh-plugin/ — The DSH-side plugin

The DSH (DeepSeek Harness) half of this repo wires the repo's CLI into DSH: dispatch teaching (SKILL.md + system-prompt announcement)
plus an official right-sidebar "zcode tasks" watch pane (self-refreshes about once a second, zero quota, view-only).

**The plugin is defined at the repo root**: the `dsh` field of the root `package.json` + the root `cordis.patch.yml` (row id `zcode-executor`).
The npm package `zcode-executor` is itself a DSH plugin — the desktop plugin page installs it by package name and the App registers the bundle automatically;
no `link:`, no manual profile edits. The npm tarball ships `cordis.patch.yml` and
`dsh-plugin/lib` (build output) via the root `files` field; peer dependencies are all optional, so a global CLI install stays zero-dependency
(the DSH-side runtime is provided by the host). `test/dsh-manifest.test.mjs` guards this definition against drift.

`dsh-plugin/` is only **source and build output** (TypeScript + a standalone pnpm package); it was merged into this repo on 2026-10-11 with `git subtree`
from a standalone repo (Gitea `kyomio/dsh-zcode-executor`), with full history preserved; the old repo is frozen.
Its **only coupling surface** with the CLI is the NDJSON line protocol of `zcode-executor watch --json`.

## Directory overview

| Path | Contents |
| --- | --- |
| `dsh-plugin/src/` | TypeScript sources: index (cordis plugin entry), routes (NDJSON stream routing), watch-process, bridge (zen-remote plugin bridge), skill-link (`~/.dsh/skills` symlink), client/ (React pane) |
| `dsh-plugin/lib/` | Build output (tsc + inlined bundle from `build-client.mjs`), **committed** and shipped with the npm package |
| `dsh-plugin/skills/zcode-executor/` | Only a single SKILL.md **symlink** pointing at the root `skills/zcode-executor/SKILL.md` (single source of truth; npm packaging skips the symlink, and at runtime skill-link falls back to the root skills/ — both layouts are covered) |
| `dsh-plugin/test/` | 112 cases, all on stub data: no DSH sessions are created and no tokens are spent |
| `dsh-plugin/SPEC.md` / `README.md` | Full spec (including test decisions and boundaries) / installation and architecture |
| Root `cordis.patch.yml` | Bundle registration patch (**defined at the root, not in dsh-plugin/**) |

## Development and testing

```sh
cd dsh-plugin
pnpm install        # peer/dev dependencies
npm run build       # tsc with both tsconfigs + build-client.mjs; output lib/ is committed
npm run verify      # type checking only
node --test test    # 112 cases (root npm test does not include it — the plugin needs pnpm deps; keeps the root tests zero-dependency)
```

After changing plugin code, restart the DSH desktop app for it to take effect; `npm run preview` serves a local pane preview (mockup data).

## Releases

No separate version number: the plugin follows the main package's `npm version` + tag → `publish.yml` publishes to npm, and the plugin code rides along in the tarball.
After changing the plugin, remember to run `npm run build` (lib is committed); `test/dsh-manifest.test.mjs` checks that the build output exists.

## Syncing upstream

The old repo is frozen; if the plugin is updated elsewhere, pull it in with subtree:

```sh
git subtree pull --prefix=dsh-plugin <old repo path or remote> main
```
