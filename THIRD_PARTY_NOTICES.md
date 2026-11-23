# Third-Party Notices

This file records the third-party material shipped in the Open Agent API repository, with its licenses. The full license texts are in `licenses/`.

## Agent identification icons (`web/agents/*.svg`)

The following marks are unmodified SVGs from [Lobe Icons](https://github.com/lobehub/lobe-icons), npm package `@lobehub/icons-static-svg@1.102.0` (tarball SHA-1 `e740ba7382f17e83b9ac9ffed6356dd9c752cce0`), checked on 2026-11-15. Copyright (c) 2023 LobeHub, MIT (`licenses/LobeIcons-MIT.txt`). The package is a development asset source, not a runtime dependency.

- Agent marks: `codex`, `opencode`, `qoder`, `antigravity`, `cursor`, `kimi`, `gemini`, `copilot`, `kiro`, `vibe`, `claude`, `deepseek-harness`, `qwen`, `goose`, `cline`, `devin`, `junie`, `kilo`, `trae-cli`, `codebuddy`, `glm`, `minimax-code`, `grok`, `grok-build`, `cortex-code`, `pi`, `hermes`, `workbuddy`, `amp-acp`, and their shipped ACP aliases. Upstream names differing from the local names are `geminicli-color`, `githubcopilot` (not Microsoft Copilot), `mistral-color`, `deepseek-color`, `kilocode`, `trae-color`, `zai`, `minimax-color`, `snowflake-color`, and `hermesagent`. Colored versions are used where available; monochrome marks are inverted by CSS in dark mode.
- Model marks: all `web/agents/model-*.svg`, corresponding to upstream `openai`, `claude-color`, `gemini-color`, `deepseek-color`, `qwen-color`, `kimi-color`, `grok`, `mistral-color`, `minimax-color`, `zai`, and `meta-color`. Model-name recognition is presentation-only and does not assert availability or select a provider.
- `auggie`, `deepagents`, and `factory-droid`: unmodified identification marks from the [ACP Registry](https://github.com/agentclientprotocol/registry), downloaded from its `https://cdn.agentclientprotocol.com/registry/v1/latest/` distribution on 2026-11-15. ACP Registry contributors, Apache-2.0 (`licenses/ACPRegistry-APACHE-2.0.txt`).
- Remaining agent glyphs (`aider`, `open-design`, `reasonix`) retain the original simplified artwork from the same author's Possibility project.

Product names and marks belong to their respective owners. These icons are used only to identify the matching agent or CLI in the local console; they imply no endorsement, and the licenses grant no trademark rights.

## ACP agent preset metadata (`src/config/agent-presets.ts`)

The ACP preset catalog (command names, arguments, maturity, documentation links) is ported from the same author's Possibility project (`src/agent-presets.ts`, `shared/agent-onboarding.ts`). The command metadata in it is adapted from [Open Design](https://github.com/nexu-io/open-design), Copyright 2026 Open Design contributors, Apache-2.0 (`licenses/OpenDesign-APACHE-2.0.txt`): the Vibe command shape comes from Open Design commit `b40f25a1c89552725f1fc31f8c2fad172f92acfe`; Kimi Code follows its current vendor ACP documentation; the version-pinned `npx` and binary distributions come from the public [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json).

Statement of changes (Apache-2.0 section 4(b)): for OAA it was rewritten as "display and discovery only" metadata: no model probing, no MCP injection, no credential handling, no package installation, no automatic enabling or execution; presets that use an `npx` launcher are not discovered or run; the descriptive text was rewritten to match OAA's actual behavior. The file header keeps the attribution above.

Verification record (2026-11-10): the launch commands of all 32 presets in the catalog were checked one by one against the vendor's own documentation or the official ACP registry, and the `source_url` of every record points to the official page used for the check (the official Trae CLI documentation has moved to docs.trae.cn). This check corrected the pinned versions of two registry launchers, GLM and Grok, and removed `--accept-hooks` from the Hermes preset (that argument automatically approves shell hooks that have not been confirmed yet). The attribution and license statements above are unchanged.

Additional note: "presets that use an `npx` launcher are not discovered or run" means that OAA never downloads or executes those packages with `npx`. `claude-acp`, `codex-acp`, `codebuddy`, `pi-acp`, `deepagents`, `minimax-code`, and `glm` can discover their installed package binaries on `PATH`; discovery never enables or runs them. The latter four binary names and arguments were checked against package manifests on 2026-11-15 (MiniMax's binary is `mcode acp`, not `minimax`).

The OAA worker's ACP client (`src/engines/acp.ts`) is a minimal JSON-RPC implementation written independently against the public Agent Client Protocol v1 specification. The separately bundled EverythingACP converter uses the Apache-2.0 `@agentclientprotocol/sdk` dependency; it does not replace the OAA worker's client.

## Brand mark

The Open Agent API mark in `web/brand.svg` and `docs/brand/` (a thin-line O and A letter pair interlocked) is original to this project and is generated by `scripts/brand-icon.mjs`.

## Interface icons

The console's interface icons come from [Lucide](https://lucide.dev) (ISC license) and are served at `/icons.js` through the installed `lucide` dependency. The full license text (ISC, together with the MIT license that applies to some icons from Feather) is copied in `licenses/Lucide-ISC.txt` and is also distributed with `node_modules/lucide`.

The optional upstream EverythingACP workbench has its own Lucide SVG files and license in `vendor/everything-acp/web/lucide`; both are copied into the converter runtime.

## Interface fonts (`web/fonts/*.woff2`)

The console and the developer portal ship four fonts with the product, so they do not depend on what is installed on a visitor's machine. The files are copied from the Fontsource npm packages (version 5.3.0) and are all under the SIL Open Font License 1.1 (OFL-1.1); the full license texts are in `licenses/`. The `@font-face` rules are in `web/shared/fonts.css` and `web/shared/fonts-serif-sc.css`, and the gateway serves them under `/fonts/` and `/portal/fonts/`.

| Font | Source | Files shipped | License |
| --- | --- | --- | --- |
| Geist (variable weight) | [vercel/geist-font](https://github.com/vercel/geist-font), package `@fontsource-variable/geist` | `geist-latin.woff2`, `geist-latin-ext.woff2` | OFL-1.1 (`licenses/Geist-OFL-1.1.txt`) |
| Geist Mono (variable weight) | [vercel/geist-font](https://github.com/vercel/geist-font), package `@fontsource-variable/geist-mono` | `geist-mono-latin.woff2`, `geist-mono-latin-ext.woff2` | OFL-1.1 (`licenses/GeistMono-OFL-1.1.txt`) |
| Instrument Serif (400, roman and italic) | [Instrument/instrument-serif](https://github.com/Instrument/instrument-serif), package `@fontsource/instrument-serif` | `instrument-serif-latin{,-ext}{,-italic}.woff2` | OFL-1.1 (`licenses/InstrumentSerif-OFL-1.1.txt`) |
| Noto Serif SC (600, cut into 101 slices by unicode-range) | Google Fonts, package `@fontsource/noto-serif-sc` | `noto-serif-sc-<slice>-600.woff2` | OFL-1.1 (`licenses/NotoSerifSC-OFL-1.1.txt`) |

The font files are not modified; only the file names were changed and the `@font-face` rules rewritten following the CSS that each package ships. Font names belong to their respective owners; the OFL allows redistribution with software, but the fonts themselves may not be sold on their own.

## Optional Usage Collectors

The Usage & Quotas panel integrates machine-readable output from these projects. Open Agent API implements its own UI and normalization layer; it does not copy their interfaces, styles or account-management UI. Collector executables are installed separately and remain subject to their own licenses and dependencies.

| Project | Integration | License / reviewed source |
| --- | --- | --- |
| [CodexBar](https://github.com/steipete/CodexBar) | Quota CLI JSON and opt-in private shared quota cache | MIT, Copyright (c) 2026 Peter Steinberger; `licenses/CodexBar-MIT.txt`. Interface reviewed at `1f6da9bec44455288ddee5ef6f3617a803d8eb2a`; CLI 0.84.0. |
| [ccusage](https://github.com/ccusage/ccusage) | Offline per-agent daily token JSON | MIT, Copyright (c) 2025 ryoppippi; `licenses/ccusage-MIT.txt`. Interface reviewed at `bd4563bc144fc7a3cf77a09c2b89eb8c46594895`; CLI 20.0.51. |

Only aggregate allowlisted fields enter OAA responses. Credentials, conversation bodies, raw diagnostics, project paths and session identifiers are not imported. See [Usage monitoring](docs/usage-monitor.md) for collection boundaries and configuration.

## npm runtime dependencies

These are the `dependencies` (runtime dependencies) of `package.json`. They are not committed with this repository's source; users install them from npm with `npm ci`, and each is subject to its own license (the license file is under `node_modules/<package>/` after installation). The versions and licenses in the table are taken from `package-lock.json` and the installed packages' `package.json` (checked 2026-11-13).

| Package | Version | License | Copyright holder |
| --- | --- | --- | --- |
| `@agentclientprotocol/sdk` | 2.7.0 | Apache-2.0 | Zed Industries |
| `commander` | 15.1.0 | MIT | TJ Holowaychuk and contributors |
| `ini` | 5.0.0 | ISC | GitHub Inc. |
| `smol-toml` | 1.9.1 | BSD-3-Clause | Cynthia Rey |
| `strip-ansi` | 7.1.2 | MIT | Sindre Sorhus |
| `@anthropic-ai/sandbox-runtime` | 0.0.82 | Apache-2.0 | Anthropic |
| `@fastify/multipart` | 10.1.8 | MIT | The Fastify team |
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT | Anthropic, PBC |
| `ajv` | 8.20.0 | MIT | Evgeny Poberezkin |
| `ajv-formats` | 3.0.1 | MIT | Evgeny Poberezkin |
| `fastify` | 5.12.8 | MIT | The Fastify team |
| `lucide` | 1.71.0 | ISC | Lucide Icons and Contributors |
| `ws` | 8.22.2 | MIT | Einar Otto Stangvik and contributors |
| `yaml` | 2.9.1 | ISC | Eemeli Aro |
| `zod` | 4.6.7 | MIT | Colin McDonnell |
| `@anthropic-ai/claude-agent-sdk` | 0.3.322 | Proprietary (see the next section) | Anthropic PBC |

`@anthropic-ai/sandbox-runtime` (Apache-2.0, Copyright 2025 Anthropic) is used for the "sandboxed execution" feature. Open Agent API only references it as an npm dependency and has not copied or modified its source. As Apache-2.0 requires, its full license text is distributed with the package (`node_modules/@anthropic-ai/sandbox-runtime/LICENSE`); this dependency is also stated in this project's `NOTICE`.

### A proprietary dependency: `@anthropic-ai/claude-agent-sdk`

The `package.json` of `@anthropic-ai/claude-agent-sdk` says `SEE LICENSE IN README.md`, and the `LICENSE.md` inside the package reads "© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here: https://code.claude.com/docs/en/legal-and-compliance." It is **not** open source software. Please note:

- It is a runtime dependency of Open Agent API (used by `src/engines/native.ts` and others) that users install from npm themselves, and its use is governed by Anthropic's own terms.
- This project's Apache-2.0 license **covers only this repository's own code and documentation, not this package**, and grants no right to use it.
- This repository contains neither its source nor its binaries. It also comes with per-platform optional dependency packages (`@anthropic-ai/claude-agent-sdk-<platform>`, also licensed `SEE LICENSE IN LICENSE.md`), and the same applies to them.
- Before redistributing (for example building your own installer that contains `node_modules`), read and follow the Anthropic terms above.

## License review of transitive dependencies (the runtime dependency closure)

Scope: all 190 packages in `package-lock.json` that are not marked `dev`, that is, every package pulled in recursively by the 10 runtime dependencies above. Of these, 158 are installed in `node_modules`, and the other 32 are optional dependencies (`@microsoft/mxc-sdk` and its `koffi`, `node-pty`, `node-addon-api`, 20 `@koromix/koffi-<platform>` packages; 8 `@anthropic-ai/claude-agent-sdk-<platform>` packages) that are not installed under `npm ci --omit=optional`, and whose licenses are taken from `package-lock.json`. The count follows the `license` field of each package's `package.json` (the lockfile for those not installed):

| License | Count (158 installed) | Count (including the 32 optional, 190 in total) |
| --- | --- | --- |
| MIT | 133 | 157 |
| ISC | 12 | 12 |
| BSD-3-Clause | 6 | 6 |
| Apache-2.0 | 3 | 3 |
| BSD-2-Clause | 1 | 1 |
| Unlicense (public-domain dedication) | 1 | 1 |
| `(BSD-3-Clause OR GPL-2.0)` (dual license) | 1 | 1 |
| Proprietary (`SEE LICENSE IN ...`, all of them `@anthropic-ai/claude-agent-sdk` and its platform packages) | 1 | 9 |
| GPL / AGPL / LGPL / SSPL / non-commercial | 0 | 0 |
| Unknown or missing license field | 0 | 0 |

A few points to note:

- `node-forge` 1.4.3 (pulled in by `@anthropic-ai/sandbox-runtime`) is dual licensed under BSD-3-Clause and GPL-2.0, and users may choose either; this project uses it under **BSD-3-Clause** and is not bound by the GPL.
- `fast-sha256` 1.3.0 (pulled in through `@anthropic-ai/sdk` → `standardwebhooks`) is Unlicense.
- The 3 Apache-2.0 packages are `@anthropic-ai/sandbox-runtime`, `@anthropic-ai/sdk` (pulled in by `@anthropic-ai/claude-agent-sdk`) and `@opentelemetry/api`; their license files are distributed with the packages.
- The directories of `abstract-logging` and `standardwebhooks` contain no separate LICENSE file, and the `license` field in their `package.json` is MIT in both cases.
- Apart from the proprietary dependency above, no GPL / AGPL / LGPL / SSPL / non-commercial package, and no package with a missing license, was found.

Development dependencies (`devDependencies`: `@anthropic-ai/sdk`, `@types/node`, `@types/ws`, `openai`, `prettier`, `typescript`) are used only for building and testing, are not part of the runtime, and are not distributed with it.

## Node.js runtime (release installers)

The installers on GitHub Releases bundle the official Node.js runtime (for the version see `NODE_RUNTIME_VERSION` in `.github/workflows/release.yml`, taken from https://nodejs.org/dist/ and verified against `SHASUMS256.txt`), containing only the `node` executable (`node.exe` on Windows), unmodified (re-signed on macOS to satisfy Gatekeeper). Node.js is released under the MIT license, Copyright Node.js contributors; the licenses of the third-party components bundled in it (V8, libuv, OpenSSL, ICU and so on) are listed in the same file. The full `LICENSE` is distributed with the installer: on macOS in `Open Agent API.app/Contents/Resources/node/LICENSE`, on Windows in `runtime\LICENSE`. This does not apply when running from source.

The public release installers do not include `@anthropic-ai/claude-agent-sdk` (nor its platform packages, nor `@anthropic-ai/sdk`, which only it references); users must install the Claude native engine's dependency separately, see [docs/releasing.md](docs/releasing.md).
