/** What a song's creative stage reads from the release policy: the lanes, the direction reference text and the lead model's verified selector.
 * `init` freezes the policy path and reference into design.json; records made before that (legacy) fall back to the checkout's policy. */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fromRecorded, readJson, refuse, rel, sha256File } from './create-util.ts';

export interface CreativePolicy {
  path: string;
  lanes: string[];
  primary: string[];
  experimental: string[];
  /** reference of the creative-direction document, as it enters platform_intent.audience_evidence */
  directionReference: string;
  /** `provider/model` the lead designer must be (verified, no silent fallback) */
  selector: string;
  hostAgent: boolean;
  /** set when the policy file changed after init froze it */
  warnings: string[];
}
export function policyOf(design: any, repo: string): CreativePolicy {
  const recorded = design?.policy?.path as string | undefined;
  const path = recorded ? fromRecorded(recorded, repo) : join(repo, 'docs', 'music-qishui-douyin-policy.json');
  if (!existsSync(path)) return refuse(`策略文件不存在：${path}`, '恢复该策略文件，或确认 design.json 里的 policy.path');
  const data = readJson(path), direction = data?.creative_direction ?? {}, warnings: string[] = [];
  const primary: string[] = Array.isArray(direction.primary_lanes) ? direction.primary_lanes : [], experimental: string[] = Array.isArray(direction.experimental_lanes) ? direction.experimental_lanes : [];
  const reference = design?.direction_reference ?? direction.reference;
  if (typeof reference !== 'string' || !reference) return refuse(`${rel(path, repo)} 缺 creative_direction.reference`, '这首歌的策略没有创作方向，无法生成平台意图');
  const lead = data?.creative_consensus?.lead_designer;
  const hostAgent = lead?.executor === 'host_agent';
  const selector = lead?.verified_selector ?? lead?.legacy_verified_selector;
  if (typeof selector !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(selector)) return refuse(`${rel(path, repo)} 缺 creative_consensus.lead_designer.verified_selector`, 'OMP 主创模型只读策略里的这一项');
  if (design?.policy?.sha256 && design.policy.sha256 !== sha256File(path)) warnings.push('policy_changed_since_init');
  return { path, lanes: [...primary, ...experimental], primary, experimental, directionReference: reference, selector, hostAgent, warnings };
}
export const templatesDir = (repo: string, flag?: string): string => flag ? resolve(flag) : join(repo, '.agents', 'skills', 'make-song', 'references');
