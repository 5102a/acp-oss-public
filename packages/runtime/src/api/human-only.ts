import { DEFAULT_MACHINE_PORTS } from '@acp/contract/system';
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { PlatformError } from "@acp/contract";
import { machineConfig } from '../config/machine.ts';

/**
 * Decisions only the user may make on the web page (docs/product-spec.md section 6.2). The page sends the web credential in this header; an agent calling the
 * route from the command line or over HTTP does not have it and is refused with 403 HUMAN_ONLY. The credential is a file the Runtime creates at startup.
 */
export const HUMAN_TOKEN_HEADER = "x-acp-human-token";
export const HUMAN_ONLY_ROUTES: ReadonlySet<string> = new Set([
  "GET /mv-eval/get_blind_item",
  "HEAD /mv-eval/get_blind_item",
  "GET /mv-eval/preview/:handle",
  "HEAD /mv-eval/preview/:handle",
  "GET /mv-eval/snapshot/:id",
  "HEAD /mv-eval/snapshot/:id",
  "POST /mv-eval/seal_review",
  "POST /mv-eval/seal_pair",
  "POST /mv-eval/materialize_snapshot",
  "POST /mv-eval/record_owner_decision",
  'PUT /runtime/llm',
  'POST /runtime/llm/test',
  "POST /songs/:song_id/versions/:version_id/human-acceptances",
  "POST /songs/:song_id/select",
  "POST /songs/:song_id/finalize",
  "POST /songs/:song_id/versions/:version_id/release-authorizations",
  "POST /songs/:song_id/platform-confirmations",
  "POST /songs/:song_id/versions/:version_id/release-choices",
  "POST /songs/:song_id/versions/:version_id/mv-confirmations",
  "POST /music/paid-confirmations/:confirmation_id/decision",
  "POST /baseline-proposals/:id/accept",
  "POST /baseline-proposals/:id/reject",
  "POST /music/licenses/yue2/:license_id/confirm",
  // Full MV (docs/product-spec.md section 3): 确认分镜, 确认样片 / 不认可样片, 勾选短视频, 确认歌手形象.
  "POST /songs/:song_id/mv/:aspect/storyboard-confirmations",
  "POST /songs/:song_id/mv/:aspect/cast-confirmations",
  // The user's per-shot changes of the storyboard on the page (lip-sync toggle, notes): the agent replans from them (docs/product-spec.md 3.3).
  "PUT /songs/:song_id/mv/:aspect/storyboard-edits",
  "POST /songs/:song_id/mv/:aspect/sample-confirmations",
  "POST /songs/:song_id/mv/:aspect/clip-selections",
  "POST /singers/:id/image-confirmations",
  "POST /asset-generations/:id/image-confirmations",
  "POST /asset-generations/:id/image-versions/select",
  "PUT /material-library/assets",
  "POST /projects/:id/prompt-enhancements/:enhancementId/asset",
  // Standalone video (section 4.2): the user's approval of a sample before its higher-quality final.
  "POST /workbench/videos/:id/samples/:attempt/approve",
  // Project lifecycle (section 7.5): 彻底删除 is irreversible, so only the user's page button does it (an agent reads the plan with GET /projects/:id/purge-plan).
  "POST /projects/:id/purge",
  // Production plan and drama flow reviews (section 6.3): the user approves or returns what is shown next to the button; the Runtime writes the page identity.
  "POST /production-plans/:planId/stages/:stageId/review",
  "POST /projects/:projectId/sop-runs/:runId/decide",
  "POST /projects/:projectId/sop-runs/:runId/checkpoint-approve",
  // Autopilot (docs/plans/production-autopilot-20261111.md section 7): 确认费用并开工, 加预算 and 再来一轮 of a production. The one new human-only route; every other autopilot route is a read, a wake or the user's own words.
  "POST /autopilot/productions/:id/confirmations",
  "POST /autopilot/productions/:id/mv-preparation-decisions",
]);

/** `ACP_WEB_HUMAN_TOKEN_FILE`, else `<secrets>/web-human-token` where secrets is `<data dir>/secrets` when that folder exists, else `<data dir>/../secrets`. */
export function webHumanTokenFile(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ACP_WEB_HUMAN_TOKEN_FILE?.trim();
  if (configured) return resolve(machineConfig(env).repoRoot, configured);
  const inside = join(dataDir, "secrets");
  return join(existsSync(inside) ? inside : resolve(dataDir, "..", "secrets"), "web-human-token");
}
const VALID = /^[A-Za-z0-9._~-]{32,512}$/;
/** The credential in the file, or null when the file is missing or unreadable. The content is never logged. */
export function readWebHumanToken(file: string): string | null {
  try { const value = readFileSync(file, "utf8").trim(); return VALID.test(value) ? value : null; } catch { return null; }
}
/** Startup: the credential file is created when missing (32 random bytes as hex, written once, never overwritten, never logged). An existing but unusable file stops the start. */
export function ensureWebHumanToken(dataDir: string, env: NodeJS.ProcessEnv = process.env): { file: string; token: string; created: boolean } {
  const file = webHumanTokenFile(dataDir, env), existing = readWebHumanToken(file);
  if (existing) return { file, token: existing, created: false };
  if (existsSync(file)) throw new Error(`The web human credential file ${file} exists but does not hold a usable credential; fix or remove it (it is never overwritten automatically).`);
  mkdirSync(dirname(file), { recursive: true });
  const token = randomBytes(32).toString("hex");
  writeFileSync(file, token + "\n", { flag: "wx", mode: 0o600 });
  return { file, token, created: true };
}

const digest = (value: string) => createHash("sha256").update(value).digest();
/** Constant-time comparison of two credentials of any length. */
export function sameHumanToken(supplied: unknown, expected: string): boolean {
  return typeof supplied === "string" && timingSafeEqual(digest(supplied), digest(expected));
}

/** The web credential a server uses: `configured` when given (null = none), else the file named by ACP_WEB_HUMAN_TOKEN_FILE when that env var is set, else none. */
export function resolveWebHumanToken(configured: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (configured !== undefined) return configured;
  const file = env.ACP_WEB_HUMAN_TOKEN_FILE?.trim();
  return file ? readWebHumanToken(resolve(machineConfig(env).repoRoot, file)) : null;
}

/** Browser origins allowed to call the Runtime (CORS): `ACP_WEB_ORIGINS` (comma separated), else the web page on port 5174. Callers without an Origin header (CLI, agents) are unaffected. */
export const DEFAULT_WEB_ORIGINS: readonly string[] = [`http://127.0.0.1:${DEFAULT_MACHINE_PORTS.web}`, `http://localhost:${DEFAULT_MACHINE_PORTS.web}`];
export function webOriginAllowlist(configured?: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (configured) return [...configured];
  const fromEnv = (env.ACP_WEB_ORIGINS ?? "").split(",").map(item => item.trim().replace(/\/+$/, "")).filter(Boolean);
  const port = machineConfig(env).webPort;
  return fromEnv.length ? fromEnv : [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

/** Refuses the human-only routes unless the request carries the web credential. `token` null = no credential configured: every such route is refused. */
export function registerHumanOnlyGuard(app: FastifyInstance, token: string | null): void {
  app.addHook("onRequest", async req => {
    const route = req.routeOptions?.url;
    if (!route || !HUMAN_ONLY_ROUTES.has(`${req.method} ${route}`)) return;
    if (token !== null && sameHumanToken(req.headers[HUMAN_TOKEN_HEADER], token)) return;
    throw new PlatformError("HUMAN_ONLY", "只有用户能在页面上做这个决定",
      token === null ? "请用户在页面上点按钮；Agent 不能代点。（此 Runtime 没有配置网页专用凭证，所有这类决定都被拒绝。）" : "请用户在页面上点按钮；Agent 不能代点。", 403);
  });
}
