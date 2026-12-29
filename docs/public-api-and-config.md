# Public API, Configuration & Release Artifact Notes

This document summarizes the public interfaces, configuration schema/defaults,
compatibility policy, and SBOM/artifact correspondence of the **AI Creative
Platform (ACP)** public source snapshot (`0.6.x`).

## 1. Workspace Package Import Surface

| Package | Private | Version | License | Entry / Exports |
| --- | --- | --- | --- | --- |
| `ai-creative-platform` (root) | yes | `0.6.0` | MIT | Monorepo root scripts (`verify`, `typecheck`, `build:web`, `test:packages`, `cli`, `mcp`) |
| `@acp/web` | yes | `0.6.0` | MIT | React/Vite SPA (`apps/web/src/main.tsx`) |
| `@acp/cli` | no | `0.6.0` | MIT | CLI binary `acp` -> `bin/acp.mjs` (18 `specs.ts` command groups) |
| `@acp/mcp` | no | `0.6.0` | MIT | Stdio MCP server (`packages/mcp/bin/acp-mcp.mjs`) |
| `@acp/contract` | no | `0.6.0` | MIT | 40 subpath exports (`.`, `./errors`, `./image`, `./music`, `./video`, `./assets`, `./workflows`, `./distribution`, `./tasks`, `./agent`, `./sop`, `./projects`, `./system`, `./autopilot`, `./pipeline`, etc.) |
| `@acp/sdk` | no | `0.6.0` | MIT | 33 subpath exports (`.`, `./client`, `./http-transport`, `./node-config-compat`, `./domain-graph`, `./graph`, domain facades) |
| `@acp/runtime` | no | `0.6.0` | MIT | 12 subpath exports (`.`, `./production-media`, `./acp-tools`, `./song-evaluation`, `./asset-forge`, `./native-av-lock-reconcile`, `./music-tools`, `./music-score-tools`, `./lyrics-tools`, `./media-tools`, `./cloud-tools`, `./h3-tools`) |
| `@acp/adapter-comfyui` | no | `0.6.0` | MIT | `.`, `./resources/*` |
| `@acp/adapter-runninghub` | no | `0.6.0` | MIT | `.` |
| `@acp/adapter-publisher` | no | `0.6.0` | MIT | `.` |
| `@acp/adapter-agent-omp` | no | `0.6.0` | MIT | `.` |
| `@acp/adapter-mock` | no | `0.6.0` | MIT | `.` |

See each package's `package.json` for the exact subpath export map.

## 2. HTTP, CLI & Plugin Interfaces

- **HTTP Runtime API:** Fastify server declaring **475** route registrations in
  `packages/runtime/src/` across top-level prefixes including `/healthz`,
  `/health`, `/runtime`, `/projects` (82), `/songs` (59), `/workbench` (39),
  `/api` (26), `/music` (17), `/style-presets` (14), `/asset-generations` (12),
  `/materials` (12), `/singers` (12), `/autopilot` (11), `/agents` (10),
  `/skills` (10), `/release-evaluations` (10), `/screenwriting` (10),
  `/subjects` (9), `/graph` (8), `/production` (8), `/distribution` (8),
  `/workitems` (8), `/workflows` (7), `/music-library` (7),
  `/material-library` (7), `/production-plans` (7), `/song-version-imports` (7),
  `/materials-v2` (6), `/operation-runs` (5), `/leases` (4), and others.
  Protocol compatibility integer: `RUNTIME_API_PROTOCOL = 1`
  (`packages/contract/src/system/machine-defaults.ts`).
- **CLI Interface:** `node bin/acp.mjs help` (18 command spec modules under
  `packages/cli/src/**/specs.ts`: `agent`, `assets`, `autopilot`, `discovery`,
  `distribution`, `general-common`, `general-domain`, `general-media`, `image`,
  `leases`, `music`, `projects`, `runs`, `sop`, `system`, `tasks`, `video`,
  `workflows`).
- **Contract JSON Schema export:** `acp schema get <Name>`, `acp schema example
  <Name>` and `acp help <command> --schema` serialize `@acp/contract` Zod
  schemas as JSON Schema draft-07. JSON has no `undefined`, so a field declared
  as `z.undefined().optional()` (currently only `LegacyMvBrief.flow_version` in
  the legacy MV brief branch) is exported as `{ "not": {} }` and stays
  optional: consumers must omit that field rather than send `null`.
- **MCP Interface:** Stdio server at `packages/mcp/bin/acp-mcp.mjs`, delegating
  allowed read/write commands to the CLI with strict refusal rules for excluded
  or human-only actions.
- **Adapter / Plugin Interfaces:** Execution and channel integrations live in
  `packages/adapter-*` (`comfyui`, `runninghub`, `publisher`, `agent-omp`,
  `mock`). Deployments swap or disable adapters without modifying core contracts.

## 3. Configuration Schema & Defaults

See [.env.example](../.env.example) for a synthetic local configuration
template with zero credentials or internal hosts.

Authoritative config schemas and defaults live in:
- `packages/contract/src/system/environment-registry.ts` (`acp-environment-registry-v1`)
  - `DEFAULT_MACHINE_PORTS`: runtime `4310`, web `4320`, showcase `4330`, comfy `8188`
  - `DEFAULT_LOCAL_PORTS`: runtime `4410`, web `4420`, showcase `4330`, comfy `8188`
  - `TEST_DISCARD_RUNTIME_URL`: `http://127.0.0.1:9` (loopback discard used by tests)
- `packages/contract/src/system/machine-defaults.ts` (`machineNetwork`, `runtimeInstanceRole`)

### Optional / Deployment-Only Environment Variables

- Core network & storage: `ACP_ENV`, `ACP_HOST`, `ACP_PORT`, `ACP_WEB_PORT`,
  `ACP_SHOWCASE_PORT`, `ACP_URL`, `ACP_WEB_RUNTIME_URL`, `ACP_COMFYUI_URL`,
  `ACP_DATA_DIR`, `ACP_INSTANCE_ROLE`.
- Optional integrations (all **fail closed** when unset; no private defaults ship
  in the public snapshot):
  - `ACP_OMP_CLI`, `ACP_OMP_AGENT_DIR` (optional OMP review transport)
  - `ACP_NATIVE_AV_PRIMARY_PROVIDER`, `ACP_NATIVE_AV_PRIMARY_MODEL`,
    `ACP_NATIVE_AV_PRIMARY_API` (primary route expectation for lock reconciliation)
  - `ACP_P1_RECOVERY_PROVIDER`, `ACP_P1_RECOVERY_MODEL`, `ACP_P1_RECOVERY_API`
  - `ACP_RELEASE_TRACE_ROOT`, `ACP_DELEGATED_SESSIONS_DIR`,
    `ACP_CONVERSATION_SESSIONS_DIR` (explicit operator session log directories)
  - `ACP_OFFICIAL_YUE2_CLOUD_ID`, `ACP_YUE2_CN_CLOUD_ID`, `ACP_YUE2_INTL_CLOUD_ID`
  - `ACP_RUNNINGHUB_UNSEAL_SCRIPT` (optional external unseal helper; see note below)

### Disclosed Legacy Assumptions & Non-Public References

To keep documentation accurate and avoid hidden assumptions:
- **`runninghub-credentials.ts` credential slot names:**
  `packages/runtime/src/bootstrap/runninghub-credentials.ts` retains the three
  Windows DPAPI filename slots (`runninghub-*.dpapi`) solely for optional local
  credential unsealing. No `.dpapi` file and no `unseal-runninghub-key.ps1`
  script exist in this repository; unless `ACP_RUNNINGHUB_UNSEAL_SCRIPT` points
  to an existing deployment-provided helper, the unseal branch is skipped and
  credentials are read only from environment variables.
- **Legacy comment ports `8789` / `5174`:** `apps/web/vite.config.ts:15` and
  `packages/contract/src/system/environment-registry.ts:745` mention legacy
  example loopback ports `8789` and `5174` in comments only. Runtime defaults
  are defined by `DEFAULT_MACHINE_PORTS` (`4310`/`4320`) and
  `DEFAULT_LOCAL_PORTS` (`4410`/`4420`).
- **`ACP_DEPLOY_ENV` and `scripts/deploy-production.mjs`:**
  `environment-registry.ts` supports an optional `ACP_DEPLOY_ENV` selector and
  references `scripts/deploy-production.mjs` in a doc comment (line 530). That
  deployment script is intentionally **not** included in the public snapshot;
  public builds operate strictly as local/developer instances unless a
  deployment supplies its own scripts.

## 4. Compatibility & Deprecation Policy

- This repository is pre-1.0 (`0.6.x`); minor versions may break internal
  package exports.
- Client/Runtime HTTP compatibility is guarded by `RUNTIME_API_PROTOCOL` (`1`);
  breaking changes increment this integer so mismatched clients fail closed.
- Music-mode audio nodes and older workflow schema revisions remain read-only
  inspectable where documented, without claiming live provider support.

## 5. Release Artifacts & SBOM Correspondence

This snapshot is a **source-only draft** (no binary releases or published npm
tarballs have been produced).

- **Source commit to SBOM binding:** Generated directly from the clean
  standalone single-commit tree (`main`) via `syft v1.58.0` in CycloneDX `1.7`
  JSON format (exit `0`).
- **Exact reconciliation (`syft` 498 vs `pnpm-lock.yaml` 493):**
  - `onlyInLock`: **0** (all **493/493** locked npm packages appear in the SBOM).
  - `onlyInSyft`: **5** expected non-npm items:
    - 3 GitHub Actions (`actions/checkout@v4`, `actions/setup-node@v4`,
      `pnpm/action-setup@v4`, `type: library`)
    - 2 source/manifest files (`/.github/workflows/verify.yml`,
      `/pnpm-lock.yaml`, `type: file`)
  - Total: `493 + 3 + 2 = 498` components.
- **License & version mapping:** Because the standalone export excludes
  `node_modules/`, `syft` does not populate SPDX fields from `pnpm-lock.yaml`.
  Full **493/493** SPDX license provenance is recorded in
  [THIRD_PARTY_LICENSES.json](../THIRD_PARTY_LICENSES.json) (419 installed
  packages + 74 platform optional packages verified read-only via
  `registry.npmjs.org`).
- **Checksums & signing:** Artifact signing and GitHub Releases attestations
  are not yet configured for this pre-public source draft. Prior to publishing
  release archives, generate SHA-256 checksums and attach the CycloneDX SBOM.
- **Binary / production check:** Verified 0 internal binaries, 0 model weights,
  0 media outputs, and 0 production databases/logs in the exported tree
  (`scripts/check-oss-hygiene.mjs` exit `0`).

## Offline MV review and rendering

The desktop MV wizard uses the existing React, TypeScript and Vite stack in
`apps/web`. The shared Select, StatusChip, Alert, Card and paged Table use
`apps/web/src/design-system/tokens.css`. Long asset IDs wrap inside the shot
description. No new controls, fonts, media players or network clients are needed.

- **MV-1**. Reviewers must be able to distinguish the frozen mode and each
  existing template or clip ID from a proposed replacement. Changing the mode
  edits per-shot strategies. Saving uses the existing human-only storyboard edits
  flow. A pending change must block confirmation until a matching replan arrives.
- **MV-2**. The summary must identify simulated clips, zero cost and the live
  submission lock. The selector must never grant permission or start a job.
  A read-only storyboard must not offer edits.
- **MV-3**. After a failed check the reviewer must be able to identify the
  affected shot, keep the rest selected and resume after a restart. Check with
  the offline runtime suites, keyboard-accessible controls, typecheck and the
  production web build.

The local adapter accepts a strict `SeedanceRequest` with `paid: false`,
`execution_backend: "seedance_mock"` and default transport `offline_mock`.
Call `submit`, then `poll` to obtain a ready task and `fetch` to verify and
register the clip. A pending task must be followed using its original task ID.
An interrupted generation requires reconciliation. No retry starts a second
encoder for the same key. Live transport is unavailable in this phase.

Pass the verified clips to `buildHybridRenderJobFromTimeline` with
`render_mode`, optional `section_strategies` and per-shot
`shot_overrides[shot_id].render_strategy`. The server checks actual files
relative to its own workspace before dispatch. Both MP4 comments and receipt
stamps bind the artifact role, job, timeline and all input digests.
