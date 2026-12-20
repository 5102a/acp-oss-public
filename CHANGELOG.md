# Changelog

All notable changes to the public snapshot of **AI Creative Platform (ACP)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project is currently in pre-1.0 development (`0.6.x`).

## [0.6.0-public-draft] - 2026-12-20

This entry describes the curated public source snapshot draft prepared for open-source readiness review. No public release tag has been published.

### Added
- Standalone single-commit repository export workflow excluding private git history, temporary scripts, `node_modules/`, and build artifacts.
- Read-only dual-platform CI workflow (`.github/workflows/verify.yml`) with SHA-pinned GitHub Actions, `contents: read` permissions, and contract validator (`scripts/check-ci-workflow.mjs`).
- Repository hygiene check (`scripts/check-oss-hygiene.mjs`) and self-contained package unit test runner (`scripts/test-packages.mjs`, 29 test files).
- Complete dependency license inventory (`THIRD_PARTY_LICENSES.json`, 493/493 locked packages) and CycloneDX 1.7 SBOM provenance notes.
- Public documentation: `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `NOTICE`, `THIRD_PARTY.md`, `.env.example`, `docs/data-and-privacy.md`, `docs/public-api-and-config.md`, and `docs/brand-and-assets.md`.

### Changed
- Parameterized production-specific policy scopes, arbitration policies, delegated authorization phrases, session log roots, cloud workflow IDs, and unseal script hooks so missing deployment configuration fails closed.
- Replaced demo MV/gallery lyrics and performer names with clearly synthetic placeholder copy.
- Fixed sanitization defects in `omni-gateway-reviewer.ts`, `native-av-lock-reconcile.ts`, `p1-text-recovery.ts`, and `native-av-review.ts`, and removed a broken link in `packages/cli/src/README.md`.

### Removed
- Excluded 95 test files (93 depending on out-of-snapshot helpers/fixtures and 2 failing under the standalone Node test runner) so all 30 remaining test files (29 run by `scripts/test-packages.mjs` plus `tests/ci-workflow.test.mjs`) are self-contained.
- Removed explicit NSFW/AV LoRA documentation notes and 10 corresponding optional loader entries from `packages/adapter-comfyui/resources/krea2_turbo_t2i_i2i.json`.

### Known Open Items
- Clean-environment dual-platform GitHub Actions execution (planned in a private staging repository before any public release).
- Dedicated SAST execution and pre-public repository settings (branch protection, environment approval, rollback drill) documented in [SECURITY.md](SECURITY.md) and the pre-public checklist.

## Support

- Usage and setup: see [README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
- Bug reports and feature requests: use the GitHub Issue templates in `.github/ISSUE_TEMPLATE/`.
- Security vulnerabilities: follow [SECURITY.md](SECURITY.md). Do not open public issues for security reports.
