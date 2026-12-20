# Brand, Naming & Asset Attribution

This document records the naming basis, trademark considerations, and asset
licensing/attribution for the **AI Creative Platform (ACP)** public snapshot.

## 1. Project Name & Origin Clarity

- **Public project name:** `AI Creative Platform (ACP)` (package names use the
  workspace scope `@acp/*`).
- **Relationship to private upstream repository:** This public snapshot is a
  curated, standalone source-code export derived from the maintainer's private
  development repository. It carries an independent single-commit Git history
  with no shared Git remotes, tags, or objects, and is **not** a mirror of
  private production data or history.
- **Avoidance of source confusion:**
  - Third-party framework, model, and service names referenced inside adapters
    and contracts (e.g., ComfyUI, RunningHub, Qwen, Gemini, YuE, MiniMax,
    Douyin, Kuaishou, Bilibili, OpenAI, Anthropic, Claude) are trademarks of
    their respective owners.
  - Mentioning a provider or model identifier indicates adapter interoperability
    only and implies **no** endorsement, partnership, or sponsorship by any
    third-party vendor.

## 2. Fonts, Icons & Static Visual Assets

- **Fonts:** Zero font files (`.ttf`, `.otf`, `.woff`, `.woff2`, `.eot`) are
  included or redistributed in this repository.
- **Icon package:** UI icons are consumed via the `lucide-react` npm package
  (`ISC` License, Copyright (c) Lucide Contributors).
- **Standalone SVG assets (`apps/web/src/assets/`):**
  Exactly **3** SVG files are present in the repository. All 3 carry Lucide
  markers (`class="lucide ..."`) and contain no `<script>`, `<foreignObject>`,
  or external URLs:

| File | Lucide Marker | License | Source |
| --- | --- | --- | --- |
| `apps/web/src/assets/chevron-down.svg` | `lucide lucide-chevron-down` | ISC (portions MIT, Feather Icons) | `https://lucide.dev` / `https://github.com/lucide-icons/lucide` |
| `apps/web/src/assets/more-horizontal.svg` | `lucide lucide-ellipsis lucide-more-horizontal` | ISC (portions MIT, Feather Icons) | `https://lucide.dev` / `https://github.com/lucide-icons/lucide` |
| `apps/web/src/assets/plus.svg` | `lucide lucide-plus` | ISC (portions MIT, Feather Icons) | `https://lucide.dev` / `https://github.com/lucide-icons/lucide` |

- **Images, audio, video & model weights:** Zero raster images, audio files,
  video files, generated outputs, or model weights are included in this
  repository.

## 3. Third-Party Code & Resource Attributions

- **YuE Instrumental Score Utilities** (`packages/runtime/resources/yue2-instrumental/`):
  Apache License 2.0, `https://github.com/multimodal-art-projection/YuE/tree/main/skills/yue2-music/instrumental`.
  Original `LICENSE` file retained; 5/5 SHA-256 verified against `source-lock.json`.
- **Comfy-Org Workflow Templates** (`packages/adapter-comfyui/resources/qwen_image_2_1_image_edit.json` and model URL references):
  MIT License (Copyright (c) 2023-present Comfy Org), `https://github.com/Comfy-Org/workflow_templates`.
- **Confucius R2T2 ASR Workflows** (`packages/adapter-comfyui/resources/asr/r2t2_*.{io,visual}.json`):
  Apache License 2.0, `https://github.com/T8mars/comfyui-confucius-r2t2-t8`.
- **Code of Conduct:** Adapted from Contributor Covenant v2.1
  (`https://www.contributor-covenant.org/version/2/1/code_of_conduct.html`).

See [NOTICE](../NOTICE), [THIRD_PARTY.md](../THIRD_PARTY.md), and
[THIRD_PARTY_LICENSES.json](../THIRD_PARTY_LICENSES.json) for full attribution
and package-level license records.
