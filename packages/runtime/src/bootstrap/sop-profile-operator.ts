import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { join, relative, isAbsolute, sep } from "node:path";
import { PlatformError, authorizationExpired } from "@acp/contract";
import { SopProfileOperator } from "@acp/contract/sop";

/** Administrative profile install permission is separate from human media verdicts. */
export class LocalSopProfileOperatorAuthority {
  constructor(private readonly dataRoot: string, private readonly clock = () => Date.now()) {}
  async authenticate(token: string, projectId: string): Promise<{ operator_id: string; authorization_id: string; expires_at?: string | null } | null> {
    if (token.length < 32 || token.length > 512 || /\s/.test(token)) return null;
    const path = join(this.dataRoot, "sop", "profile-operator.json"); if (!existsSync(path)) return null;
    const root = realpathSync(this.dataRoot), actual = realpathSync(path), rel = relative(root, actual);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(actual).isFile() || statSync(actual).size > 65536) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP管理配置路径或大小无效", "检查固定本地profile-operator配置。", 503);
    const configuration = SopProfileOperator.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(actual))));
    const hash = createHash("sha256").update(token).digest();
    const operator = configuration.operators.find(item => !item.revoked && item.allowed_projects.includes(projectId) && !authorizationExpired(item.expires_at, this.clock()) && timingSafeEqual(hash, Buffer.from(item.token_sha256, "hex")));
    return operator ? { operator_id: operator.operator_id, authorization_id: `sop_profile_auth_${randomUUID()}`, expires_at: operator.expires_at ?? null } : null;
  }
}
