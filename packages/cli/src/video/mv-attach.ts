/** Runtime owns release writes; the CLI keeps only the original run receipt and state after a confirmed HTTP result. */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { MVProposal, SongMVAttachmentInput } from '@acp/contract/video';

import { MvRefusal, canonicalSha, done, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, readMaterials, readSourceLock, readState, runPaths, setPhase, timeline } from './mv-ledger.ts';
import { proposalFiles } from './mv-propose.ts';

const SCHEMA = 'mv-attach-result-v1';
export async function runMvAttach(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const state = readState(paths), lock = readSourceLock(paths), slug = flagString(flags, 'slug') ?? lock.slug;
  if (!slug || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(slug)) throw new MvRefusal('MV_ATTACH_SLUG', '没有有效发行目录名', '给出source-lock的slug或合法--slug，不含路径。');
  const files = proposalFiles(runRoot);
  if (!existsSync(files.proposal)) throw new MvRefusal('MV_NO_PROPOSAL', '这次运行还没有提议过MV', '先acp mv propose。');
  const proposal = MVProposal.parse(readJsonFile(files.proposal));
  const local = (relative: string, expected: string) => {
    const path = resolve(runRoot, relative), root = realpathSync(runRoot);
    if (!path.startsWith(runRoot + sep) || !existsSync(path) || !realpathSync(path).startsWith(root + sep) || sha256Hex(readFileSync(path)) !== expected) throw new MvRefusal('MV_ASSEMBLY_CHANGED', '本地成片缺失、越界或与原提议SHA不同', '保留原提议，恢复原成片后重试。');
  };
  local(proposal.mv.path, proposal.mv.sha256);
  const assembly = readJsonFile(join(runRoot, 'assembly', `a${proposal.assembly}`, 'assembly.json'));
  let clean: { material_id: string; sha256: string } | null = null;
  if (assembly.outputs?.clean) {
    local(assembly.outputs.clean.path, assembly.outputs.clean.sha256);
    const registered = Object.values(readMaterials(paths)).find(material => material.type_id === 'video' && material.sha256 === assembly.outputs.clean.sha256);
    if (!registered) throw new MvRefusal('MV_CLEAN_NOT_REGISTERED', '纯享版没有原提议登记的素材ID', '恢复proposal的materials.json记录；交付不新增上传或自签确认。');
    clean = { material_id: registered.material_id, sha256: registered.sha256 };
  }
  const request = SongMVAttachmentInput.parse({ request_id: canonicalSha({ song_id: state.song_id, version_id: lock.version_id, slug, proposal_digest: proposal.proposal_digest, mv_sha256: proposal.mv.sha256 }),
    slug, version_id: lock.version_id, proposal, source_run: runRoot, clean, expected_releases_dir: resolve(flagString(flags, 'releases-dir') ?? deps.paths.releasesDir), dry_run: dryRun });
  const result = await deps.api.video.attachMV(state.song_id, request);
  if (result.request_id !== request.request_id) throw new MvRefusal('MV_ATTACH_REQUEST', 'Runtime返回了其他交付请求的结果', '保留原ID，核对目标Runtime。');
  if (result.status === 'awaiting_human_confirmation') return { schema: SCHEMA, ok: true, state: 'awaiting_human_confirmation', exit_code: 21, code: 'MV_NOT_CONFIRMED', message: '用户还没有在页面上确认这版MV', next: { actor: 'user', action: 'confirm_mv_on_page', detail: '等用户在歌曲流水线页面点「确认MV」；Agent不会也不能替他确认。' } };
  if (result.status === 'user_rejected') throw new MvRefusal('MV_USER_REJECTED', `用户不认可这版MV：${result.record?.note ?? '（无备注）'}`, '按备注返修后提议新版本；不认可的文件不会放进发行目录。', { note: result.record?.note }, 'user_rejected', { actor: 'agent', action: 'rework_after_rejection', detail: `用户的备注：${result.record?.note ?? ''}` });
  if (!result.view || (result.status === 'dry_run') !== dryRun) throw new MvRefusal('MV_ATTACH_RESULT', 'Runtime交付结果与请求模式不一致', '保留原ID，核对原回执。');
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_attach: result.view, already_attached: result.already_attached, writes: 'none', next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉--dry-run，由Runtime复制MV并写旁路文件。' }) };
  if (result.status !== 'done' || !result.receipt) throw new MvRefusal('MV_ATTACH_RESULT', 'Runtime尚未完整结算交付，不能写本地成功状态', '保留原ID与暂存证据，读取/重跑同一请求。');
  const runLock = acquireRunLock(paths, deps);
  try {
    writeJsonAtomic(join(runRoot, 'attach', 'attach-receipt.json'), result.receipt);
    setPhase(paths, deps, readState(paths), 'attached', { blocked_reason: null }, 'attached');
    setPhase(paths, deps, readState(paths), 'done', { blocked_reason: null }, 'done');
    timeline(paths, deps, 'done', 'attach', { slug, mv_sha256: proposal.mv.sha256, already_attached: result.already_attached });
    return { schema: SCHEMA, ok: true, state: 'done', exit_code: 0, already_attached: result.already_attached, ...result.view, receipt: 'attach/attach-receipt.json', next: done({ actor: 'user', action: 'publish_manually', detail: '这版MV已由Runtime放进发行目录video/，发行清单未改。是否发布由用户决定；抖音仅留草稿交接说明。' }) };
  } finally { runLock.release(); }
}
