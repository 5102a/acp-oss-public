import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MusicHostAuthorRecord, MusicHostAuthorDeclaration, MusicHostSongFinalResponse, canonicalCreativeJson, creativeWriterGeneration } from '@acp/contract/music';
import { assertNotRendered, bestOfPath, designOf, ideaDesignFromReply, isIdea, labelsOf, latestResponded, listLabels, parseLabel, pidAlive, resolveTarget, reviewRounds } from './create-core.ts';
import { archiveRound } from './create-prompt.ts';
import { runReviewStatus } from './create-status.ts';
import { runDossier } from './create-dossier.ts';
import type { FreezeApi } from './create-register.ts';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import { planSites } from '../image/site-order.ts';
import { type Flags, type MusicCreateDeps, loadDefaults, nowOf, pathKey, readJson, refuse, rel, requireFlag, sha256, tryReadJson, writeFileAtomic, writeJsonAtomic } from './create-util.ts';

export interface AuthorDeps extends MusicCreateDeps { api?: FreezeApi & Partial<Pick<HttpCreativePlatformApi, 'system'>> & { music: Partial<Pick<HttpCreativePlatformApi['music'], 'bindings'>> } }

/** Host text is caller-declared input, never an observed provider/model execution. */
export async function runAuthor(flags: Flags, deps?: AuthorDeps) {
  if (!deps?.api) return refuse('author需要Runtime材料客户端', '通过acp music-create author登记当前Agent稿件');
  const promptApi = deps.api.system, musicBindings = deps.api.music.bindings;
  if (!promptApi || !musicBindings) return refuse('author需要统一提示词增强入口', '使用当前 Runtime 和 SDK，先增强音乐风格再进入评审与冻结。');
  const target = resolveTarget(flags, deps), label = requireFlag(flags, 'label'), agent = requireFlag(flags, 'agent-id').trim(), parsed = parseLabel(label);
  if (!parsed || parsed.attempt !== 1 || parsed.kind !== (target.revision === null ? 'final' : 'revise')) return refuse('author只接收本版final或返修revise轮次，不使用模型重试标签', '例如 --label final 或 --label final-r2');
  const listing = listLabels(target).labels;
  if (listing.some(row => row.state === 'in_progress' || row.state === 'unknown')) return refuse('原创作调用仍在运行或结果未知', '先停止并对账原调用，不覆盖或绕过原记录');
  const source = requireFlag(flags, 'input-file');
  if (statSync(source).size > 2 * 1024 * 1024) return refuse('当前Agent稿件超过2MiB', '只提交歌曲创作JSON，不附模型事件或二进制内容');
  const originalContent = readFileSync(source, 'utf8'), response = MusicHostSongFinalResponse.parse(JSON.parse(originalContent.replace(/^\uFEFF/, '')));
  let content = originalContent;
  const applyStyle = (style: string) => { if (style !== response.style) { response.style = style; content = JSON.stringify(response, null, 2) + '\n'; } };
  const design = designOf(target), projectId = requireFlag(flags, 'project');
  if (design.runtime_project_id && design.runtime_project_id !== projectId) return refuse('稿件项目与原创作项目不同', '保留原项目；新项目不能沿用其他项目的材料或批准');
  if (isIdea(design)) ideaDesignFromReply(design, response, label);
  const directory = join(target.creative, 'host'), responsePath = join(directory, `${label}-response.json`), recordPath = join(directory, `${label}-author.json`);
  assertNotRendered(target, [responsePath, recordPath], '覆盖已渲染的主创原文');
  mkdirSync(directory, { recursive: true });
  if (!pathKey(directory).startsWith(pathKey(target.creative) + '/')) return refuse('host目录链接越出创作目录', '移除越界链接后重试，不写入外部目录');
  const lockPath = join(directory, 'author.lock');
  if (existsSync(lockPath)) {
    const lock = tryReadJson(lockPath);
    if (!lock || pidAlive(lock.pid)) return refuse('另一个author登记正在进行或锁来源不明', '核对原进程后再登记，不覆盖其文件');
    rmSync(lockPath);
  }
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, label }), { flag: 'wx' });
  try {
    const existing = existsSync(recordPath) ? MusicHostAuthorRecord.parse(readJson(recordPath)) : null;
    if (existing) {
      if (existing.prompt_enhancement) {
        if (existing.prompt_enhancement.original_response_material.sha256 !== sha256(originalContent)) return refuse('本轮原始稿件已变化，不能覆盖或复用增强版', '保留原稿和增强记录，改稿须按原评审流程开启新轮。');
        const enhancement = await promptApi.getPromptEnhancement(projectId, existing.prompt_enhancement.enhancement_id);
        if (enhancement.state !== 'succeeded' || !enhancement.result || enhancement.result.point !== 'music.style' || enhancement.result.binding_id !== existing.prompt_enhancement.binding_id)
          return refuse('本轮音乐提示词增强记录不完整', '核对原增强调用，不重复调用模型或覆盖原稿。');
        applyStyle(enhancement.result.prompt);
      }
      if (existing.declaration.response_sha256 !== sha256(content) || existing.declaration.agent_id !== agent || existing.declaration.project_id !== projectId
        || existsSync(responsePath) && sha256(readFileSync(responsePath)) !== sha256(content)) return refuse('此author轮次已有不同原稿，不能覆盖', '改稿使用下一轮final-rN，原稿和原回执必须保留');
    } else {
      if (existsSync(responsePath) && sha256(readFileSync(responsePath)) !== sha256(content)) return refuse('此轮次已有原稿但缺登记回执', '保留原文核对，不覆盖不完整来源');
      const previous = labelsOf({ labels: listing, unrecognized: [] }, parsed.kind);
      if (previous.some(row => row.label === label)) return refuse('此label已有历史创作来源，不能改写作者', '保留原记录；改换创作来源时使用新的创作目录并沿用原项目');
      if (parsed.round !== previous.length + 1 || previous.some(row => row.state !== 'responded')) return refuse('author轮次必须从首轮连续递增，原轮次须有完整原稿', '用review-status核对原轮次，不跳轮或覆盖历史来源');
      if (reviewRounds(previous).length >= loadDefaults(target.repo).review.max_rounds_per_kind || existsSync(bestOfPath(target, parsed.kind))) return refuse('本类创作评审轮次已达上限', '按review-status核对三轮最佳选择，不另开轮次绕过上限');
      if (previous.length && runReviewStatus(flags, deps).state !== 'rework_required') return refuse('上一轮尚未完成双人复核或不需要返修', '先完成原轮次的真实评审；不要覆盖或绕过原意见');
      const catalog = await musicBindings(), bindings = catalog.bindings.map(binding => ({ ...binding, ready: binding.preparation_ready }));
      const explicit = typeof flags['binding-id'] === 'string' ? bindings.find(binding => binding.binding_id === flags['binding-id']) : undefined;
      if (flags['binding-id'] && !explicit) return refuse('音乐增强绑定不在当前配置中', '读取 music-workspace bindings，使用实际生成模型绑定。');
      const binding = planSites(bindings, { explicit }, 'acp music-workspace bindings', 'YuE2音乐提示词').order[0]!;
      const enhancement = await promptApi.enhancePrompt(projectId, { idempotency_key: `music-author:${sha256(`${label}:${sha256(originalContent)}`)}`,
        point: 'music.style', binding_id: binding.binding_id, prompt: response.style });
      applyStyle(enhancement.prompt);
      const declaration = MusicHostAuthorDeclaration.parse({ schema: 'music-host-author-declaration-v1', executor: 'host_agent', agent_id: agent,
        provenance: 'caller_declared' as const, provider_verified: false as const, label, project_id: projectId,
        response_sha256: sha256(content), generation_sha256: sha256(canonicalCreativeJson(creativeWriterGeneration(response))), created_at: nowOf(deps).toISOString() });
      const register = async (text: string) => {
        const material = await deps.api!.registerMaterial({ project_id: projectId, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'project', bytes_base64: Buffer.from(text).toString('base64'), metadata_json: { source: 'host_agent_creative_input', provider_verified: false } });
        return { material_id: material.material_id, sha256: material.sha256 };
      };
      const declarationText = JSON.stringify(declaration);
      const originalResponseMaterial = await register(originalContent), responseMaterial = await register(content), declarationMaterial = await register(declarationText);
      const record = MusicHostAuthorRecord.parse({ schema: 'music-host-author-record-v1', declaration, response_material: responseMaterial, declaration_material: declarationMaterial,
        prompt_enhancement: { enhancement_id: enhancement.enhancement_id, binding_id: enhancement.binding_id, original_response_material: originalResponseMaterial } });
      if (record.response_material.sha256 !== sha256(content) || record.declaration_material.sha256 !== sha256(declarationText)) return refuse('Runtime返回的主创材料SHA不一致', '保留材料回执，核对Runtime后重试');
      writeJsonAtomic(recordPath, record);
    }
    if (!existsSync(responsePath)) writeFileAtomic(responsePath, content);
    if (!design.runtime_project_id) writeJsonAtomic(join(target.rootCreative, 'design.json'), { ...design, runtime_project_id: projectId });
    const prior = latestResponded(listing.filter(row => row.kind === parsed.kind && row.round < parsed.round));
    if (prior) archiveRound(target, prior.label);
    return { ...runDossier(flags, deps), writer_source: 'host_agent', agent_id: agent, provider_verified: false, author_record: rel(recordPath, target.repo), project_id: projectId };
  } finally { rmSync(lockPath, { force: true }); }
}
