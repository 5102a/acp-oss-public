# Security Policy

## Supported Versions

This project is currently in pre-1.0 development (`0.6.x`). Security fixes are
provided on a best-effort basis for the latest commit on the `main` branch only.

| Version | Supported |
| --- | --- |
| `main` (`0.6.x`) | Yes (best effort) |
| Older commits / snapshots | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues,
pull requests, or discussions.**

Instead, please report them privately through **GitHub Security Advisories**
(`Security` -> `Advisories` -> `Report a vulnerability` on this repository).

> **Public Repository Security Features:** This repository is public. GitHub
> Private Vulnerability Reporting, secret scanning with push protection,
> Dependabot alerts and security updates, and CodeQL default setup
> (`javascript-typescript`) are enabled. Report vulnerabilities privately
> through GitHub Security Advisories as described above.

When reporting a vulnerability, please include:

- A clear description of the issue and potential impact.
- Affected package(s), file path(s), and commit hash or version.
- Minimal reproduction steps or a proof-of-concept using synthetic data only.
- Any suggested mitigation or patch, if known.

**Never include real API keys, tokens, credentials, private keys, cookies, or
personal data in any report.**

## Response Owner & Expectations

- **Response owner:** Repository maintainer (`5102a`, GitHub account owner).
- **Support level:** Individual-maintainer best effort, without a commercial SLA.
- **Process:** Private reports are triaged on receipt, verified against a clean
  reproduction, patched on `main`, and disclosed coordinatedly once a fix or
  mitigation is ready.

## Threat Model & Deployment Assumptions

ACP is a **local, single-operator workstation** runtime, not a multi-tenant or
internet-facing service.

- **Loopback by default:** the Runtime and Web UI bind to `127.0.0.1` by default
  (`environment-registry.ts` `runtime_host: '127.0.0.1'`), with a Host-header
  anti-rebinding guard and cross-site write guards. Do not expose the Runtime or
  Web server to untrusted networks, LAN, or the public internet.
- **Human token scope:** `x-acp-human-token` only protects the user decision
  routes. It is not a general API authentication or authorization layer; all
  other routes rely on local single-operator process trust.
- **Overrides are operator risk:** if you set `ACP_HOST` to a non-loopback
  address or add names to `ACP_ALLOWED_HOSTS`, you are responsible for
  authentication, rate limiting, TLS, and network isolation. Remote or
  multi-user deployment is outside the current threat model.
- **Local CLI trust:** the pinned OMP CLI (`cli_path` / `cli_sha256` from the
  operator data directory) is validated before each launch as an absolute
  canonical path (no symlinks) to a regular executable whose SHA-256 matches
  the pin; it is spawned with `shell: false`, an argv array,
  `windowsHide: true`, and user/model input only on stdin.
- **Data directory permissions:** the runtime data directory (`ACP_DATA_DIR`
  and its subdirectories/files such as `local-omp-process-receipts/`,
  `secrets/`, `sop/review-agent.json`, and `models.yml`) must be readable and
  writable only by the operator account. Use POSIX mode `0700` for directories
  and `0600` for files, or on Windows remove inheritance and grant only the
  operator (and `SYSTEM`) with `icacls`. ACP restricts the directories and files
  it creates itself; operator-managed paths must be checked separately.

## Automated Scan Status (2026-12-20 Snapshot)

This public snapshot draft has been scanned offline prior to publication:

| Scan Type | Tool & Version | Result | Judgment |
| --- | --- | --- | --- |
| Secret scan (git history + working tree) | `gitleaks v8.30.1` | 13 `generic-api-key` hits (`exit 2`) | **13/13 verified false positives** (12 static template JSON SHA-256 checksums + 1 fake test `confirm_token`); **0 real secrets** |
| SBOM generation | `syft v1.58.0` | CycloneDX 1.7, 498 components (`exit 0`) | Matches all 493 `pnpm-lock.yaml` entries + 3 pinned GitHub Actions + 2 lock/workflow files |
| Dependency vulnerability audit | `pnpm audit --registry=https://registry.npmjs.org --json` | **0 advisories** (`exit 0`): 0 critical, 0 high, 0 moderate, 0 low | **Resolved** — all 54 previously reported advisories remediated by dependency upgrades (see below) |
| Static type safety | TypeScript `tsc --noEmit` (11 packages) | 11/11 passed (`exit 0`) | No type errors |
| Dedicated SAST | `Semgrep 1.190.0` (`p/typescript`, `p/javascript`, `p/secrets`, `p/security-audit`) | 211 rules / 1,759 files / 14 findings / 7 errors (`exit 0`), `Parsed lines: ~99.9%` | **14/14 findings triaged as false positives or by-design** (local CLI process launches with argument arrays and no shell; static local asset embedding in the same-origin-gated music library view; operator-configured local ComfyUI endpoint). **The 7 errors are 1 rule `Timeout` on `apps/web/src/features/canvas/Canvas.tsx` (rule `javascript.lang.security.audit.unknown-value-with-script-tag` did not finish on that file) plus `PartialParsing` on 6 files** (`apps/web/src/features/music/instrument-arrangements.ts`, `apps/web/src/features/sop-wizard/mv/use-mv-storyboard-controller.ts`, `packages/runtime/src/bootstrap/server.ts`, `packages/runtime/src/features/autopilot/service.ts`, `packages/runtime/src/sop/wizard-service.ts`, `packages/sdk/src/client.ts`); those files are covered by `tsc --noEmit` only, not by complete SAST. **Coverage boundary:** the scan was limited to git-tracked files, and Semgrep's default ignore patterns (this repository ships no `.semgrepignore`) skipped 43 files — the git-tracked files under `tests/` directories — so **test code was not SAST-scanned**. The same applies to `packages/cli/tests/schema-export.test.ts`, added after this scan. CodeQL default setup is enabled on this public repository (see the next row); the private staging repository CI was offline-only for that scan. |
| Static analysis (CodeQL) | CodeQL default setup (`javascript-typescript`); first analysis 2026-12-20: 511 open alerts (1 critical, 510 high/medium/low) | Alert #511 is `js/command-line-injection` at `packages/adapter-agent-omp/src/local-omp-adapter.ts` (operator-pinned OMP CLI launch) | **Critical #511 hardened in code (independently reviewed before merge)** — canonical real path, no symlink, regular executable, exact SHA-256 pin, spawn with `shell: false`, argv array and stdin-only input; dismissal follows the fresh re-analysis. The remaining 510 alerts are triaged in `run-20261220T0740Z/codeql-triage-report.md` (local operator path trust model, false positives, or by-design) and handled or dismissed per that report as residual risk. **CodeQL has not been re-run after the fix; the final result depends on the actual re-analysis run.** |

> **Audit Mirror Note:** The default configured npm mirror (`registry.npmmirror.com`)
> returned `ERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS` (exit 1); the advisory scan above
> was executed read-only against `https://registry.npmjs.org`.

### Unresolved Dependency Advisories (2026-12-20)

**No known unresolved dependency advisories.** `pnpm audit` reports 0 advisories
against the current `pnpm-lock.yaml`; no risk acceptance or approved exception is
recorded (`THIRD_PARTY_LICENSES.json` `exceptions: []`).

The 54 advisories previously reported against the draft lockfile (2 critical,
11 high, 32 moderate, 9 low) were remediated by minimal dependency upgrades:

- **Direct dependency upgrades:** `vite` `5.4.11` → `6.4.6` (with
  `@vitejs/plugin-react` `4.3.4` → `4.7.0`), `@modelcontextprotocol/sdk`
  `1.30.0` → `1.32.3`, `zod` `3.25.76` → `4.6.7` (with the `zod` v4 contract
  migration), and `fastify` `5.12.10`.
- **Transitive upgrades within existing ranges:** `cross-spawn` `7.0.6` →
  `7.1.2`, `body-parser` `2.4.0`, `qs` `6.17.2`, `hono` `4.13.27`,
  `@hono/node-server` `2.1.13`, `fast-uri` `4.2.4` / `3.1.9`, `semver`
  `7.8.6` / `6.3.2`, `ws` `8.23.4`, `ip-address` `10.7.7`, `esbuild` `0.25.0` /
  `0.28.2`.
- **Removed direct dependency:** `zod-to-json-schema` is no longer a direct
  dependency of `packages/contract`; JSON Schema export now uses Zod's native
  `z.toJSONSchema` (the package remains in the lockfile only as a transitive
  dependency of `@modelcontextprotocol/sdk`).

The audit must be re-run whenever `pnpm-lock.yaml` changes; any new high or
critical advisory must be remediated or explicitly accepted by the repository
owner before a public release.

## Credential Exposure & Operational Security

- ACP is designed to run locally and reads external provider credentials only
  from user-managed environment variables or local runtime storage outside the
  source tree.
- If you suspect an API key, token, or credential was accidentally committed or
  exposed, **revoke and rotate the credential immediately** before rewriting
  history or opening a report.
- Never commit `.env` files, `runtime-data/`, SQLite databases, private keys,
  or personal media to a repository or pull request.
