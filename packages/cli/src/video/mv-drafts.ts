import { machineConfig } from '../machine-config.ts';
/** `acp mv drafts`: after the user confirmed the MV (and ticked clips), save them to the platform's DRAFTS (docs/product-spec.md 2.6): 9:16 to Douyin, 16:9 to Bilibili.
 * The uploaders (scripts/bilibili_video_draft_uploader.py, .agents/skills/social-publisher/scripts/mv_draft_douyin.py) are run as subprocesses with the
 * acp-mv-draft-request-v1 / result-v1 contract; they stop at 「存草稿」 and can never publish. Each outcome (draft id, url, screenshot, or the reason it did not work) is recorded
 * on the page. A failure is soft: the film and the clips stay where they are and the page says why; nothing is retried blindly. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MVProposal, RecordMvDraftInput, mvDraftPlatformOf, type MvDraftPlatform, type MvDraftState } from '@acp/contract/video';
import {AttentionContext} from '@acp/contract';

import { MvRefusal, done, errorText, flagString, orNotFound, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { flowActive, patchFlow, readFlow, reportProgress, tagOf } from './mv-flow.ts';
import { acquireRunLock, ensureMaterial, readProject, readSourceLock, readState, runPaths, timeline } from './mv-ledger.ts';
import { latestDecision } from './mv-confirmation.ts';
import { proposalFiles } from './mv-propose.ts';

const SCHEMA = 'mv-drafts-result-v1';
export const DRAFT_SCRIPTS: Record<MvDraftPlatform, string[]> = { douyin: ['.agents', 'skills', 'social-publisher', 'scripts', 'mv_draft_douyin.py'], bilibili: ['scripts', 'bilibili_video_draft_uploader.py'] };
/** Only the Bilibili uploader has a headless mode to turn off (`--headed`). The Douyin driver always opens a visible browser (the social-publisher BrowserManager default) and its parser
 * has no such flag: passing it would end the run with an argument error before the browser starts. */
export const DRAFT_HEADED_FLAG: Record<MvDraftPlatform, boolean> = { douyin: false, bilibili: true };
const EXIT_STATE: Record<number, MvDraftState> = { 3: 'not_logged_in', 4: 'failed', 2: 'failed' };
const UPLOAD_TIMEOUT_MS = 45 * 60_000;

export interface DraftItem { item: string; kind: 'mv' | 'clip'; clip_id: string | null; file: string; title: string }
interface RunOutcome { state: MvDraftState; reason: string; draft_id: string | null; draft_url: string | null; screenshot: string | null }

/** Runs one uploader. Whatever happens, an outcome comes back (never an exception): a missing result file is a failure with the process' own words. */
export async function runDraftUploader(deps: MvDeps, args: { platform: MvDraftPlatform; aspect: '9:16' | '16:9'; slug: string; item: DraftItem; description: string; tags: string[]; coverPath: string | null; evidenceDir: string; workDir: string; dryRun: boolean; headed: boolean }): Promise<RunOutcome> {
  const script = join(deps.paths.repoRoot, ...DRAFT_SCRIPTS[args.platform]);
  if (!existsSync(script)) return { state: 'failed', reason: `上传脚本不存在：${DRAFT_SCRIPTS[args.platform].join('/')}`, draft_id: null, draft_url: null, screenshot: null };
  mkdirSync(args.workDir, { recursive: true });
  const safeName = args.item.item.replace(/[^A-Za-z0-9_-]+/g, '_'), requestFile = join(args.workDir, `${safeName}.request.json`), resultFile = join(args.workDir, `${safeName}.result.json`);
  writeJsonAtomic(requestFile, { schema: 'acp-mv-draft-request-v1', platform: args.platform, kind: args.item.kind, aspect: args.aspect, video_path: resolve(args.item.file), title: args.item.title, description: args.description, tags: args.tags,
    cover_path: args.coverPath ? resolve(args.coverPath) : null, evidence_dir: resolve(args.evidenceDir), slug: args.slug, clip_id: args.item.clip_id, partition: null });
  const python = machineConfig().python;
  const run = await deps.run(python, [script, '--request-file', resolve(requestFile), '--result-file', resolve(resultFile), ...(args.dryRun ? ['--dry-run'] : []), ...(args.headed && DRAFT_HEADED_FLAG[args.platform] ? ['--headed'] : [])], { timeout_ms: UPLOAD_TIMEOUT_MS });
  let result: Json | null = null;
  try { result = existsSync(resultFile) ? readJsonFile(resultFile) : null; } catch { result = null; }
  if (!result || result.schema !== 'acp-mv-draft-result-v1') return { state: EXIT_STATE[run.code] ?? 'failed', reason: `上传脚本没有留下结果文件（退出码 ${run.code}）：${run.stderr.slice(-200).replace(/\s+/g, ' ')}`.slice(0, 480), draft_id: null, draft_url: null, screenshot: null };
  const state: MvDraftState = result.state === 'dry_run' ? 'skipped' : (['draft_saved', 'not_logged_in', 'blocked', 'failed'] as const).includes(result.state) ? result.state : 'failed';
  return { state, reason: String(result.reason ?? '').slice(0, 480), draft_id: result.draft_id ?? null, draft_url: result.draft_url ?? null, screenshot: typeof result.screenshot === 'string' ? result.screenshot : null };
}

/** Where each uploader keeps its login: Douyin uses the social-publisher session (cli.py login, or a Chrome with a debugging port); only Bilibili shares the music release browser profile. */
export const LOGIN_HINT: Record<MvDraftPlatform, string> = {
  douyin: '抖音没有登录：请用户在这台电脑上用 social-publisher 登录抖音（cli.py login --platform douyin，或打开带调试端口的 Chrome 并登录抖音创作者中心；与音乐发行的浏览器资料夹无关），然后重跑 acp mv drafts。',
  bilibili: 'B 站没有登录：请用户在这台电脑上登录 B 站，用音乐发行共用的浏览器资料夹（music-publisher 的 shared_profile，或它保存的 B 站 cookie），然后重跑 acp mv drafts。',
};
const nextByState = (platform: MvDraftPlatform): Partial<Record<MvDraftState, string>> => ({
  not_logged_in: LOGIN_HINT[platform],
  blocked: '平台页面被拦住（验证码、风控或需要人工操作）：请用户在平台页面处理后重跑 acp mv drafts。',
  failed: '存草稿失败：看 reason 和截图，处理后重跑 acp mv drafts（已存成功的不会重复上传）。',
});

export async function runMvDrafts(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true, headed = flags.headed === true;
  const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths);
  if (!flowActive(paths)) throw new MvRefusal('MV_NOT_FULL_FLOW', '这次运行不是完整 MV 流程（没有 flow.json）', '用 acp mv plan 冻结方案后再走完整流程。');
  if (state.aspect_ratio === null) throw new MvRefusal('MV_ASPECT_MISSING', '运行里没有画幅', '先问用户画幅。');
  const aspect = state.aspect_ratio, platform = mvDraftPlatformOf(aspect), files = proposalFiles(runRoot);
  if (!existsSync(files.proposal)) throw new MvRefusal('MV_NO_PROPOSAL', '这次运行还没有提议过 MV', '先 acp mv propose。');
  const proposal = MVProposal.parse(readJsonFile(files.proposal)), decision = latestDecision(await deps.api.video.listMVConfirmations(state.song_id), proposal.mv.sha256);
  if (decision?.decision !== 'approve') return { schema: SCHEMA, ok: true, state: 'awaiting_human_confirmation', exit_code: 21, next: { actor: 'user', action: 'confirm_mv_on_page', detail: '你还没有在页面上确认这版 MV：确认后才会存到平台草稿。' } };

  // ---- what goes to the drafts: the MV, and the clips the user ticked ----------------------------------------------------------------------------------------
  const film = join(runRoot, proposal.mv.path), tag = aspect === '9:16' ? '9x16' : '16x9';
  if (!existsSync(film) || sha256Hex(readFileSync(film)) !== proposal.mv.sha256) throw new MvRefusal('MV_ASSEMBLY_CHANGED', '本地成片缺失或与你确认的 SHA 不同', '恢复原成片；不要手工改。');
  const items: DraftItem[] = [{ item: 'mv', kind: 'mv', clip_id: null, file: film, title: lock.title }];
  const clipView = await orNotFound(deps.api.video.mvClips(state.song_id, tagOf(state)));
  if (clipView && clipView.mv_sha256 === proposal.mv.sha256 && clipView.selection) {
    const dir = join(runRoot, 'clips', proposal.mv.sha256.slice(0, 12));
    for (const id of clipView.selection.selected as string[]) {
      const clip = (clipView.clips as Json[]).find(entry => entry.clip_id === id), file = join(dir, `${id}.mp4`);
      if (!clip || !existsSync(file) || sha256Hex(readFileSync(file)) !== clip.sha256) throw new MvRefusal('MV_CLIPS_CHANGED', `你勾选的短视频 ${id} 的本地文件缺失或与登记的 SHA 不同`, '重跑 acp mv clips 重新剪出并登记。', { clip: id });
      items.push({ item: `clip:${id}`, kind: 'clip', clip_id: id, file, title: `${lock.title} ${clip.label}` });
    }
  }
  // The page stage order is 短视频勾选 (you) before 平台草稿 (agent): the clips of this very MV must have been cut and registered, and ticked (ticking none is a tick).
  const shortForm = state.scope === 'excerpt' && !clipView;
  if (!shortForm && (!clipView || clipView.mv_sha256 !== proposal.mv.sha256))
    throw new MvRefusal('MV_CLIPS_MISSING', '这版 MV 的短视频还没有剪出并交给页面勾选', '先 acp mv clips（完整流程由 acp mv auto 推进），等你在页面勾选后再存草稿。', {}, 'refused', { actor: 'cli', action: 'mv_clips', detail: 'acp mv clips --run-root <R>' });
  if (!shortForm && !clipView!.selection)
    return { schema: SCHEMA, ok: true, state: 'awaiting_clip_selection', exit_code: 21, clip_set_id: clipView!.clip_set_id, next: { actor: 'user', action: 'select_clips_on_page', detail: '请在歌曲流水线页面勾选要发布的短视频（可以一个都不选）。勾选后重跑 acp mv drafts（或 acp mv auto）。' } };
  const cover = join(runRoot, readJsonFile(join(runRoot, 'assembly', `a${proposal.assembly}`, 'assembly.json')).outputs.cover.path as string);
  // Only "no records yet" (404) means nothing was saved; any other answer failing must stop here, or a Runtime hiccup would upload everything a second time.
  const previous = (await orNotFound(deps.api.video.mvDrafts(state.song_id, tagOf(state)))) ?? { drafts: [] };
  const savedFor = (entry: DraftItem): boolean => (previous.drafts as Json[]).some(d => ['draft_saved', 'published'].includes(d.state) && d.item === entry.item && d.mv_sha256 === proposal.mv.sha256 && d.material_sha256 === sha256Hex(readFileSync(entry.file)));
  const saved = new Set<string>(items.filter(savedFor).map(entry => entry.item));
  const todo = items.filter(entry => !saved.has(entry.item));
  const plan = { platform, aspect, items: items.map(entry => entry.item), already_saved: items.filter(entry => saved.has(entry.item)).map(entry => entry.item), to_upload: todo.map(entry => entry.item) };
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_upload: plan, writes: 'none', next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run：打开平台创作页存草稿（不发布）。' }) };
  if (!todo.length) {
    const published = items.every(entry => (previous.drafts as Json[]).some(d => d.state === 'published' && d.item === entry.item && d.mv_sha256 === proposal.mv.sha256 && d.material_sha256 === sha256Hex(readFileSync(entry.file))));
    return { schema: SCHEMA, ok: true, state: published ? 'published' : 'drafts_saved', exit_code: 0, ...plan, next: published ? done({ detail: '平台已核实发布完成。' }) : done({ actor: 'user', action: 'publish_on_platform', detail: '已存草稿，等你在平台点发布。' }) };
  }

  const lockHandle = acquireRunLock(paths, deps);
  try {
    const song = await deps.songs.get(state.song_id);
    const description = flagString(flags, 'description') ?? '', tags = (flagString(flags, 'tags') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const contextFile=join(runRoot,'attention-context.json');
    if(!existsSync(contextFile)||!existsSync(cover)||!deps.api.checkReleaseEvaluation)throw new MvRefusal('ATTENTION_REQUIRED','缺少发布前评测上下文、封面或Runtime检查能力','先保存 attention-context.json 并完成对应素材的独立双审。');
    const context=AttentionContext.parse(readJsonFile(contextFile));
    for(const entry of todo){
      const gate=await deps.api.checkReleaseEvaluation({...context,platform,aspect_ratio:aspect,title:entry.title,description,tags,media_sha256:sha256Hex(readFileSync(entry.file)),cover_sha256:sha256Hex(readFileSync(cover))});
      if(!gate.passed)throw new MvRefusal('ATTENTION_NOT_PASSED','发布前吸引力评测未通过，未上传',gate.findings.join('；')+`；执行Agent按 distribution-attention 补审后重试；报告：/evaluations?${gate.evaluation_id?'report='+encodeURIComponent(gate.evaluation_id):'work='+encodeURIComponent(context.work_title)}`);
    }
    const evidenceDir = join(runRoot, 'drafts', 'evidence'), workDir = join(runRoot, 'drafts', platform), outcomes: Json[] = [];
    if (flags['browser-plugin'] === true) {
      mkdirSync(join(runRoot, 'publishing'), { recursive: true });
      const handoff = { schema: 'mv-browser-handoff-v1', platform, aspect, mv_sha256: proposal.mv.sha256, clip_set_id: clipView?.clip_set_id ?? null,
        publication_receipt: { schema: 'acp-mv-publication-receipt-v1', path: join(runRoot, 'publishing', 'publication-receipt.json'), song_id: state.song_id, aspect },
        tasks: todo.map(entry => ({ item: entry.item, video_path: resolve(entry.file), sha256: sha256Hex(readFileSync(entry.file)), title: entry.title, description, tags, cover_path: existsSync(cover) ? cover : null })) };
      writeJsonAtomic(join(runRoot, 'drafts', 'browser-handoff.json'), handoff);
      await reportProgress(deps, paths, state, project, 'platform_drafts', '物料已准备，等待 ChatGPT 浏览器插件在当前已登录的 Chrome 中保存草稿');
      return { schema: SCHEMA, ok: true, state: 'awaiting_browser_agent', exit_code: 21, ...plan, browser_handoff: handoff,
        next: { actor: 'agent', action: 'save_drafts_with_chatgpt_browser', detail: '使用 ChatGPT 浏览器插件复用当前已登录的 Chrome，按授权上传或发布。取得真实页面结果后，原子写入 publication_receipt 指定的标准回执；Runtime 自动同步，未核对发布不得填 published。' } };
    }
    for (const entry of todo) {
      const outcome = await runDraftUploader(deps, { platform, aspect, slug: `${lock.slug ?? state.song_id}-${tag}`, item: entry, description, tags, coverPath: existsSync(cover) ? cover : null, evidenceDir, workDir, dryRun: false, headed });
      let screenshotId: string | null = null;
      if (outcome.screenshot && existsSync(outcome.screenshot)) {
        try { screenshotId = (await ensureMaterial(deps, paths, song.project_id, `draft_shot_${sha256Hex(readFileSync(outcome.screenshot)).slice(0, 12)}`, outcome.screenshot, { type_id: 'image', mime_type: 'image/png', name: `draft-${entry.item.replace(/[^A-Za-z0-9_-]+/g, '_')}-${tag}.png`, source: 'mv-drafts' })).material_id; }
        catch (error) { outcome.reason = `${outcome.reason}（截图没能登记：${errorText(error)}）`.slice(0, 480); }
      }
      const record = RecordMvDraftInput.parse({ platform, item: entry.item, mv_sha256: proposal.mv.sha256, material_sha256: sha256Hex(readFileSync(entry.file)), state: outcome.state, platform_draft_id: outcome.draft_id, draft_url: outcome.draft_url, screenshot_material_id: screenshotId, reason: outcome.reason });
      await deps.api.video.recordMvDraft(state.song_id, tagOf(state), record);
      outcomes.push({ item: entry.item, state: outcome.state, draft_id: outcome.draft_id, draft_url: outcome.draft_url, reason: outcome.reason, screenshot_material_id: screenshotId });
      // A platform that is not logged in or blocks us will fail every remaining item the same way: stop here, the next run continues.
      if (outcome.state === 'not_logged_in' || outcome.state === 'blocked') break;
    }
    patchFlow(paths, { drafts: [...readFlow(paths).drafts, ...outcomes.map(o => ({ platform, item: String(o.item), state: String(o.state), at: deps.now() }))] });
    timeline(paths, deps, readState(paths).phase, 'drafts', { platform, outcomes: outcomes.map(o => `${o.item}:${o.state}`) });
    await reportProgress(deps, paths, readState(paths), project, 'platform_drafts', outcomes.map(o => `${o.item} ${o.state}`).join('；'));
    const bad = outcomes.find(o => o.state !== 'draft_saved');
    const hint = bad ? nextByState(platform)[bad.state as MvDraftState] : undefined;
    if (bad) return { schema: SCHEMA, ok: false, state: 'drafts_incomplete', exit_code: 2, code: 'MV_DRAFT_NOT_SAVED', message: `存草稿没有全部成功：${outcomes.map(o => `${o.item} ${o.state}`).join('、')}`, fix: hint ?? '看 reason。', outcomes,
      next: { actor: bad.state === 'failed' ? 'agent' : 'user', action: 'fix_platform_draft', detail: hint ?? String(bad.reason) } };
    return { schema: SCHEMA, ok: true, state: 'drafts_saved', exit_code: 0, ...plan, outcomes, next: done({ actor: 'user', action: 'publish_on_platform', detail: '已存草稿，等你在平台点发布（Agent 不会也不能发布）。' }) };
  } finally { lockHandle.release(); }
}
