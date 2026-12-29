# AI Creative Platform (ACP)

ACP is a TypeScript monorepo for building AI-assisted creative workflows. It provides shared contracts, a Runtime service, a typed SDK, a machine-oriented CLI and MCP server, execution adapters, and a React web interface.

This repository is a source-code snapshot. It does not grant rights to personal media, copyrighted creative works, AI-generated media outputs, model weights, private datasets, credentials, or runtime data. See [NOTICE](NOTICE) and [THIRD_PARTY.md](THIRD_PARTY.md) for scope and attribution details.

## Repository layout

- `packages/contract` — shared schemas, types, and error contracts.
- `packages/sdk` — typed Runtime client and embedded interfaces.
- `packages/runtime` — HTTP service, persistence, workflows, and execution coordination.
- `packages/cli` — the `acp` command-line interface.
- `packages/mcp` — stdio MCP server backed by the CLI.
- `packages/adapter-*` — ComfyUI, RunningHub, publishing, agent, and mock adapters.
- `apps/web` — React and Vite user interface.
- `bin/acp.mjs` — cross-platform CLI entry point.

## Requirements and setup

- Node.js `>=24` (CI currently uses `24.19.0`).
- pnpm `11.22.0`.

```sh
pnpm install --frozen-lockfile
pnpm verify
```

Useful individual checks:

```sh
pnpm check:oss-hygiene
pnpm check:ci-workflow
pnpm typecheck
pnpm build:web
pnpm test:packages
```

Run CLI help with `node bin/acp.mjs help`. Runtime and web services can be started with `pnpm --filter @acp/runtime start` and `pnpm dev:web`.

## Configuration

ACP is designed to use locally managed configuration. Keep credentials in environment variables or local configuration outside the repository; never commit `.env` files, tokens, private keys, runtime databases, or production data. External adapters may require user-provided credentials and separately installed services. Network-backed and paid operations are not part of the repository verification workflow.

Common Runtime settings include `ACP_HOST`, `ACP_PORT`, `ACP_DATA_DIR`, and `ACP_URL` (see [.env.example](.env.example) and [docs/public-api-and-config.md](docs/public-api-and-config.md)). Provider-specific settings fail closed when unset.

## Snapshot scope

This snapshot includes framework and application source, 32 self-contained tests (31 in `scripts/test-packages.mjs` + `tests/ci-workflow.test.mjs`), and the governance and verification files listed below. Out-of-snapshot internal helpers, optional integrations, and tests depending on them are excluded. The published CI checks the supported local subset. Do not treat this snapshot as a release artifact or as evidence that external integrations have been validated.

## Governance & Documentation

- [MIT License](LICENSE)
- [Notice](NOTICE)
- [Security policy](SECURITY.md)
- [Changelog & support](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Third-party components](THIRD_PARTY.md) & [493-package license inventory](THIRD_PARTY_LICENSES.json)
- [Data classification, redaction & isolation](docs/data-and-privacy.md)
- [Public API, config & SBOM notes](docs/public-api-and-config.md)
- [Brand, naming & asset attribution](docs/brand-and-assets.md)

[MV 离线审片台与验收流程](docs/mv-eval.md)
