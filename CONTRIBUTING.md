# Contributing to AI Creative Platform (ACP)

Thank you for your interest in contributing to **AI Creative Platform (ACP)**!

## Scope & Content Boundaries

This repository contains **framework and source code only**. To keep the
repository clean, safe, and legally distributable, contributions **must not**
include:

- Personal media (music, lyrics, images, video, voice recordings) or copyrighted
  third-party creative works.
- AI-generated media outputs, model weights (`.safetensors`, `.ckpt`, `.pt`,
  `.gguf`, `.onnx`), or private datasets.
- Secrets, API keys, tokens, `.env` files, private hostnames/IPs, personal
  filesystem paths, or runtime databases (`runtime-data/`, `*.sqlite`).

Use small, purely synthetic fixtures for tests and examples.

## Prerequisites

- **Node.js:** `>=24` (CI pins `24.19.0`)
- **pnpm:** `11.22.0` (exact version declared in `package.json` `packageManager`)

## Local Setup & Verification

```bash
pnpm install --frozen-lockfile
pnpm verify
```

`pnpm verify` runs the public repository verification gates:

1. `node scripts/check-ci-workflow.mjs` — validates the read-only CI workflow contract.
2. `node --test tests/ci-workflow.test.mjs` — verifies CI security & negative-case tests.
3. `node scripts/check-oss-hygiene.mjs` — checks required governance files, package license metadata, forbidden asset extensions, and sensitive-pattern hygiene.
4. `pnpm typecheck` — runs `tsc --noEmit` across all workspace packages.
5. `pnpm build:web` — verifies the `@acp/web` production build.
6. `pnpm test:packages` — runs isolated package unit tests (headless/loopback only).

You can also run individual checks during development:

```bash
pnpm typecheck
pnpm build:web
pnpm test:packages
```

## Making Changes

1. Search existing issues and pull requests first to avoid duplicate work.
2. Create a focused branch from `main` with a clear, single intent.
3. Keep changes minimal, well-typed, and covered by isolated unit tests (no
   tests that require paid external APIs, real credentials, or desktop UI
   capture/input injection).
4. Run `pnpm verify` locally before opening a pull request.
5. Complete the pull request template, including exact verification commands and
   any remaining limitations.

## License for Contributions

Unless you explicitly state otherwise, any contribution intentionally submitted
for inclusion in this project shall be licensed under the **MIT License**
(see [LICENSE](./LICENSE)), without any additional terms or conditions.

## Code of Conduct & Security

- All participants are expected to follow our
  [Code of Conduct](./CODE_OF_CONDUCT.md).
- To report a security issue, follow [SECURITY.md](./SECURITY.md) instead of
  opening a public issue or PR.
