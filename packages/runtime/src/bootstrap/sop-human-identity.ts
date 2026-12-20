import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { PlatformError, SopHumanOperator, authorizationExpired } from "@acp/contract";

/** Explicit operator-installed human credentials, never caller-selected identities.
 * No credential or operator is generated automatically. Reload each authorization. */
export class LocalSopHumanIdentityProvider {
  constructor(private readonly dataRoot: string, private readonly clock = () => Date.now()) {}
  async authenticate(credential: string, projectId: string, _runId: string): Promise<{
    subject_id: string; kind: "human"; auth_event_id: string; expires_at?: string | null;
  } | null> {
    if (credential.length < 32 || credential.length > 512 || /\s/.test(credential)) return null;
    const path = join(this.dataRoot, "sop", "operator.json");
    if (!existsSync(path)) return null;
    const root = realpathSync(this.dataRoot), actual = realpathSync(path), rel = relative(root, actual);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(actual).isFile() || statSync(actual).size > 65536) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP人类身份配置路径或大小无效", "由管理员检查本机operator配置。", 503);
    let operator: SopHumanOperator;
    try { operator = SopHumanOperator.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(actual)))); }
    catch { throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP人类身份配置无效", "使用严格operator契约；不接受请求体自报身份。", 503); }
    const hash = createHash("sha256").update(credential).digest();
    const actor = operator.actors.find(a => timingSafeEqual(hash, Buffer.from(a.token_sha256, "hex")) && a.allowed_projects.includes(projectId) && !authorizationExpired(a.expires_at, this.clock()));
    return actor ? { subject_id: actor.subject_id, kind: "human", auth_event_id: `sop_human_${randomUUID()}`, expires_at: actor.expires_at ?? null } : null;
  }
}
