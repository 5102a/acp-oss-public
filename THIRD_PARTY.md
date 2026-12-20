# Third-Party Components

This file records third-party software and assets that are part of the AI Creative Platform public snapshot.

## 1. Repository code

The framework code, tests, and repository documents are original work created for this project.
No third-party source code is vendored into the repository tree.

The repository as a whole is released under the MIT License (see `LICENSE`).

## 2. Fonts and icons

- **No font files** (`.ttf`, `.otf`, `.woff`, `.woff2`) are bundled in the repository.
- **Icon set:** the web UI uses [Lucide](https://lucide.dev) icons via the `lucide-react` package
  (ISC License, Copyright (c) Lucide Contributors). No icon font is bundled.
- **Static SVG assets:** three Lucide icons are stored as standalone SVG files in
  `apps/web/src/assets/` (`chevron-down.svg`, `more-horizontal.svg`, `plus.svg`); they carry the
  Lucide `class` markers and are attributed in `NOTICE` (ISC License, with portions derived from
  Feather Icons under MIT).
- **Generated media:** no AI-generated images, audio, video, or other media outputs are included
  in the repository. See `NOTICE` for the scope of the license grant.

## 3. Direct npm dependencies (from `pnpm-lock.yaml`)

Versions are the locked resolutions; licenses are read from the installed packages.

| Package | Scope | Locked Version | SPDX License |
|---|---|---|---|
| `@base-ui/react` | apps/web | `1.9.0` | MIT |
| `@fastify/cors` | packages/runtime | `10.0.1` | MIT |
| `@modelcontextprotocol/sdk` | packages/mcp | `1.32.3` | MIT |
| `@noble/hashes` | packages/sdk | `2.4.0` | MIT |
| `@tiptap/markdown` | apps/web | `3.31.3` | MIT |
| `@tiptap/pm` | apps/web | `3.31.3` | MIT |
| `@tiptap/react` | apps/web | `3.31.3` | MIT |
| `@tiptap/starter-kit` | apps/web | `3.31.3` | MIT |
| `@types/node` | root (dev) | `22.20.1` | MIT |
| `@types/react` | apps/web (dev) | `18.3.31` | MIT |
| `@types/react-dom` | apps/web (dev) | `18.3.1` | MIT |
| `@vitejs/plugin-react` | apps/web (dev) | `4.7.0` | MIT |
| `@xyflow/react` | apps/web | `12.11.6` | MIT |
| `fastify` | packages/runtime | `5.12.10` | MIT |
| `lucide-react` | apps/web | `1.47.0` | ISC |
| `pinyin-pro` | packages/runtime | `3.29.4` | MIT |
| `playwright-core` | root (dev), packages/adapter-publisher | `1.63.0` | Apache-2.0 |
| `puppeteer-core` | root (dev) | `25.13.0` | Apache-2.0 |
| `react` | apps/web | `18.3.1` | MIT |
| `react-dom` | apps/web | `18.3.1` | MIT |
| `react-markdown` | apps/web | `10.1.0` | MIT |
| `remark-gfm` | apps/web | `4.0.1` | MIT |
| `tsx` | root (dev) | `4.23.15` | MIT |
| `typescript` | root (dev) | `5.6.3` | Apache-2.0 |
| `vite` | apps/web (dev) | `6.4.6` | MIT |
| `zod` | six workspace packages | `4.6.7` | MIT |

`@acp/*` workspace packages are internal to this repository and are not third-party components.
Every direct dependency is MIT, ISC, or Apache-2.0; none is copyleft.

## 4. Full dependency tree and counts

Counted on 2026-12-20 from the committed lockfile and the installed dependency tree
(`node_modules/.pnpm/**/package.json` license fields), deduplicated by `name@version`:

- Locked package entries in `pnpm-lock.yaml` (`packages:` section): **493**
- Unique packages installed on this Windows host: **419**
  - MIT: 373
  - ISC: 29
  - BSD-3-Clause: 8
  - Apache-2.0: 7
  - BSD-2-Clause: 1
  - CC-BY-4.0: 1 (`caniuse-lite`)
  - Unknown, proprietary, or copyleft licenses: 0
- Locked entries not installed on this Windows host: **74** — optional platform-specific binaries
  (`@esbuild/*` 49, `@rollup/rollup-*` 23, `@napi-rs/lzma-linux-x64-gnu` 1, `fsevents` 1).
  All **74/74** were verified read-only against `https://registry.npmjs.org/<pkg>/<version>` on
  2026-12-20:
  - MIT: **74** (`0` unverified, `0` unknown/copyleft).
- Combined lockfile total (**493/493** verified): MIT 447, ISC 29, BSD-3-Clause 8, Apache-2.0 7,
  BSD-2-Clause 1, CC-BY-4.0 1 (`caniuse-lite`); unknown/proprietary/copyleft: 0; **approved exceptions: none (`[]`)**.
- Full machine-readable transitive inventory (package name, version, SPDX, source, scan date):
  [THIRD_PARTY_LICENSES.json](THIRD_PARTY_LICENSES.json).
- Scan sources & date: Windows host `node_modules/.pnpm/**/package.json` (419 entries) and
  read-only `https://registry.npmjs.org/<pkg>/<version>` (74 optional entries), verified 2026-12-20.

## 5. Bundled ComfyUI workflow definitions (`packages/adapter-comfyui/resources/`)

No model weights or binary media assets are redistributed. Upstream sources verified on 2026-12-20:

| Component | Paths | SPDX License | Upstream Source |
|---|---|---|---|
| Comfy-Org workflow templates | `qwen_image_2_1_image_edit.json` and referenced model URLs | MIT | `https://github.com/Comfy-Org/workflow_templates` |
| Confucius R2T2 ASR workflows | `asr/r2t2_*.{io,visual}.json` | Apache-2.0 | `https://github.com/T8mars/comfyui-confucius-r2t2-t8` |
| YuE Instrumental Score Utilities | `packages/runtime/resources/yue2-instrumental/` | Apache-2.0 | `https://github.com/multimodal-art-projection/YuE` (`source-lock.json` 5/5 SHA-256 verified) |
| Repository-authored / neutralized graph JSONs | `sop/`, `depth/`, `beauty/`, `singing/`, `upscale-native/`, `vosr2/`, `h3-selflift-preview.api.json`, `krea2_*`, `h3_fl2va_turbo_guide.json` | MIT | Repository license (`LICENSE`) |

Re-run the counts whenever `pnpm-lock.yaml` changes.
