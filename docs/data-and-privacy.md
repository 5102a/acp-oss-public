# Data Classification, Redaction & Production Isolation

This document records the data classification, redaction measures, collection
purpose, publication basis, and production-isolation guarantees of the
**AI Creative Platform (ACP)** public source snapshot.

## 1. Data Classification & Publication Basis

Only **source code, synthetic fixtures, neutralized structural schemas, and
governance documentation** are included in this repository.

| Category | Location / Examples | Classification | Collection Purpose & Publication Basis |
| --- | --- | --- | --- |
| Framework & app source | `apps/web/src/`, `packages/*/src/`, `bin/`, `scripts/` | Public source code | Original project code released under MIT (`LICENSE`) |
| Unit test fixtures | Remaining 29 files in `scripts/test-packages.mjs` + `tests/ci-workflow.test.mjs` | Synthetic test data | Reproducible offline loopback tests using placeholder values only (e.g., `fixture-secret-do-not-use`, `198.51.100.5` RFC 5737) |
| UI preview & harness fixtures | `apps/web/src/features/sop-wizard/mv/harness/`, `apps/web/src/features/design-gallery/previews/`, `apps/web/src/features/singers/SingersPage.tsx` | Synthetic placeholder copy | Component layout verification without real songs, performers, or personal media |
| Workflow JSON definitions | `packages/adapter-comfyui/resources/` | Neutralized structural JSON | Node graph wiring schemas only; no model weights, images, or audio redistributed (see `NOTICE` and `THIRD_PARTY.md`) |
| Score utilities | `packages/runtime/resources/yue2-instrumental/` | Third-party Apache-2.0 utilities | Verified 5/5 SHA-256 against `source-lock.json` with original `LICENSE` retained |
| Dependency lock & metadata | `pnpm-lock.yaml`, `THIRD_PARTY_LICENSES.json` | Public build metadata | Reproducible installs and 493/493 SPDX license verification |
| Screenshots / media / exports | None included | Excluded | Zero images, audio, video, fonts, model weights, SQLite DBs, or runtime exports |

## 2. Summary of Redactions & Removals Applied Before Export

Prior to creating the standalone single-commit snapshot, the following private,
unverified, or inappropriate items were removed or converted to fail-closed
configuration interfaces:

1. **Sample lyrics and performer names (synthetic replacement):**
   - Demo MV lyrics, song title, IDs, and singer placeholder name in
     `apps/web/src/features/sop-wizard/mv/harness/fixtures.ts`,
     `apps/web/src/features/sop-wizard/mv/harness/harness.tsx`,
     `apps/web/src/features/design-gallery/previews/storyboard.json`,
     `apps/web/src/features/design-gallery/previews/Assets.tsx`, and
     `apps/web/src/features/singers/SingersPage.tsx` were replaced with clearly
     synthetic placeholder text (`示例歌曲`, `示例歌手`, `示例歌词第 N 句（占位文本）`,
     `song_demo`, `sb_demo`).
2. **Delegated song title allow-list (removed):**
   - The hardcoded six-title list (`MV_DELEGATED_TITLES`) in
     `packages/contract/src/video/mv-delegated-authorization.ts` was removed;
     `title` now accepts deployment-supplied strings validated against optional
     runtime policy configuration.
3. **Cloud workflow identifiers (parameterized):**
   - Three unverified cloud workflow IDs in
     `packages/runtime/src/music/official-yue2.ts` and
     `packages/runtime/src/music/native-comfy-yue2-source-proof.ts` were
     replaced with empty defaults read from `ACP_OFFICIAL_YUE2_CLOUD_ID`,
     `ACP_YUE2_CN_CLOUD_ID`, and `ACP_YUE2_INTL_CLOUD_ID`, with caller guards
     (`paid-submission-gate.ts`, `workflow-runner-cloud.ts`,
     `native-comfy-music-binding.ts`) preventing empty-string matches.
4. **Explicit / NSFW LoRA documentation & entries (removed):**
   - The NSFW/AV LoRA table, trigger words, personal local setup notes, and 10
     corresponding optional loader entries were removed from
     `packages/adapter-comfyui/resources/krea2_turbo_t2i_i2i.json`. Remaining
     graph JSON structure stays valid for template loading.
5. **Production IDs, hashes, user quotes, and local session paths (removed / parameterized):**
   - Hardcoded production project/song/version/job/material UUIDs, SHA-256
     digests, and directive notes were removed from
     `packages/runtime/src/music/lyrics-dispute-review-v2-policy.ts` and
     `packages/runtime/src/music/lyrics-arbitration-service.ts`.
   - Hardcoded user conversation quotes and `~/.codex/sessions` defaults were
     removed from `packages/runtime/src/execution/mv-delegated-authorization.ts`,
     `packages/runtime/src/distribution/release-host-proof.ts`, and
     `packages/runtime/src/music/song-conversation-authorization.ts`.
   - An internal evidence file reference in
     `packages/runtime/tests/h3-detailed-prompt-audio-mode.test.cjs` was removed
     together with 94 other excluded or failing test files (95 removed total).
   - Hardcoded fake route placeholders introduced by automated sanitization in
     `omni-gateway-reviewer.ts`, `native-av-lock-reconcile.ts`,
     `p1-text-recovery.ts`, and `native-av-review.ts` were fixed or replaced
     with explicit environment configuration.
   - Missing local helper script invocation in
     `packages/runtime/src/bootstrap/runninghub-credentials.ts` was gated behind
     explicit `ACP_RUNNINGHUB_UNSEAL_SCRIPT`.

## 3. Production Content Isolation Statement

The public snapshot tree is strictly separated from production operations:

- **No production accounts or credentials:** zero API keys, tokens, cookies,
  `.env` files, `.dpapi` sealed blobs, or private keys (`gitleaks v8.30.1`
  verified 0 real secrets; 13/13 findings are static SHA-256 hashes or a fake
  test `confirm_token`).
- **No raw logs, databases, or crash dumps:** zero `*.sqlite*`, `*.db`,
  `*.log`, `runtime-data/`, `evidence/`, or dump files.
- **No internal binaries or model weights:** zero `*.exe`, `*.dll`, `*.so`,
  `*.dylib`, `*.safetensors`, `*.ckpt`, `*.pt`, `*.onnx`, `*.gguf`, or media
  assets (`scripts/check-oss-hygiene.mjs` exit 0).
- **No shared Git history:** exported into a brand-new standalone repository
  via `git archive` with a single root commit, no parent, no tags, no remotes,
  and zero unreachable objects.
- **No personal identifiers or private infrastructure hosts:** automated hygiene
  and independent audits confirmed zero personal filesystem paths, private VPS
  addresses, internal hostnames, or personal email addresses in tracked files.

Note: `packages/contract/src/image/krea-loras.ts` retains three non-explicit
style/portrait LoRA filename constraints for graph validation; review before
changing downstream graph compatibility.
