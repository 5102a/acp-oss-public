import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, readFileSync, mkdirSync, openSync, closeSync, fsyncSync, writeFileSync, linkSync, unlinkSync, renameSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MVAttachReceipt, MV_LEGACY_SIDECAR_FILE, PlatformError, SongMVAttachmentInput, SongMVAttachmentResponse, mvSidecarFile, type ErrorCode, type MvSidecarFile } from '@acp/contract';
import type { RuntimeService } from '../../../store.ts';
import { SongService } from '../../../music/song-service.ts';
import { SongMVConfirmationService } from './song-mv-confirmation-service.ts';
import { releasePackageOf, SongReleaseAuthorizationService } from '../../../music/song-release-authorization-service.ts';

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
// Match the existing MV proposal's byte-order-independent digest, including its approved summary.
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
function fail(code: ErrorCode, message: string): never { throw new PlatformError(code, message, '保留原请求ID、提议、确认和备份；核对目标Runtime的固定发行根，不覆盖或重签确认。', 409); }
function jsonObject(text: string, code: ErrorCode) {
  try { const value = JSON.parse(text.replace(/^\uFEFF/, '')); if (value && typeof value === 'object' && !Array.isArray(value)) return value; } catch {}
  return fail(code, '既有发行清单、预检或交付凭据不是有效JSON对象；保留原文件核对');
}
function within(root: string, path: string) {
  const rest = relative(root, path); if (rest === '..' || rest.startsWith('..' + sep) || isAbsolute(rest)) fail('MV_ATTACH_PATH', 'MV目标路径超出Runtime固定发行根');
  for (let current = root, parts = rest.split(sep).filter(Boolean), i = -1; i < parts.length; i++) {
    if (i >= 0) current = join(current, parts[i]!);
    let entry; try { entry = lstatSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (entry.isSymbolicLink()) fail('MV_ATTACH_PATH', 'MV目标路径包含符号链接或junction');
    const actual = realpathSync(current), sub = relative(root, actual);
    if (sub === '..' || sub.startsWith('..' + sep) || isAbsolute(sub)) fail('MV_ATTACH_PATH', 'MV目标实际路径超出Runtime固定发行根');
  }
  return path;
}
function matching(path: string, expected: string): boolean {
  if (!existsSync(path)) return false;
  if (!lstatSync(path).isFile() || sha(readFileSync(path)) !== expected) fail('MV_ATTACH_EXISTS', `${path} 已存在且内容不同；不覆盖`);
  return true;
}

/** Owns only MV sidecar delivery. It never records human approval, changes release authorization, or reads CLI source paths. */
export class SongMVAttachmentService {
  constructor(private readonly runtime: RuntimeService, private readonly options: { releasesDir?: string | null } = {}) {}
  private get db() { return this.runtime.getStore().db; }
  private material(project: string, id: string, expected: string, type: 'video' | 'image' | 'audio') {
    const descriptor = this.runtime.getMaterialV2(id), data = this.runtime.readMaterialV2Bytes(id);
    if (descriptor.project_id !== project || descriptor.type_id !== type || !data.mime.startsWith(`${type}/`) || descriptor.mime_type !== data.mime || descriptor.sha256 !== expected || descriptor.size_bytes !== data.bytes.length || sha(data.bytes) !== expected) fail('MV_ASSEMBLY_CHANGED', '登记的MV/封面实际字节、项目或SHA与提议不同');
    return data.bytes;
  }
  attach(songId: string, raw: unknown): SongMVAttachmentResponse {
    const input = SongMVAttachmentInput.parse(raw), songs = new SongService(this.runtime), song = songs.get(songId), confirmations = new SongMVConfirmationService(this.runtime);
    const requestId = sha(canonical({ song_id: songId, version_id: input.version_id, slug: input.slug, proposal_digest: input.proposal.proposal_digest, mv_sha256: input.proposal.mv.sha256 }));
    if (requestId !== input.request_id) fail('MV_ATTACH_REQUEST', '交付请求ID不是原歌曲、版本、目录和提议的固定身份');
    if (this.runtime.getProject(song.project_id).status !== 'active') fail('MV_ATTACH_PROJECT', '歌曲项目不是活动状态');
    if (!song.finalization || song.finalization.kind !== 'human') fail('MV_SONG_NOT_FINALIZED', 'MV交付要求现有真人定稿；本操作不会代记录定稿');
    if (song.finalized_version_id !== input.version_id || song.selected_version_id !== input.version_id || song.finalization.version_id !== input.version_id || input.proposal.version_id !== input.version_id || input.proposal.song_id !== songId) fail('MV_ATTACH_VERSION', '原歌曲版本与当前选中、真人定稿或提议不一致');
    const version = songs.getVersion(songId, input.version_id);
    if (!version.assets.some(asset => asset.material_id === song.finalization!.candidate.material_id && asset.sha256 === song.finalization!.candidate.sha256 && asset.role === song.finalization!.audio_role)) fail('MV_ATTACH_VERSION', '真人定稿候选不属于该确切歌曲版本');
    // Each aspect has its own proposal and confirmation; the proposal is the one this request names (by MV bytes and digest).
    const found = confirmations.proposalFor(songId, { mv_sha256: input.proposal.mv.sha256, proposal_digest: input.proposal.proposal_digest }), run = found?.run ?? null, proposal = found?.proposal ?? null;
    if (!run || !proposal || run.project_id !== song.project_id || run.version_id !== input.version_id || run.run_key !== input.proposal.run_key || proposal.mv_sha256 !== input.proposal.mv.sha256 || proposal.proposal_digest !== input.proposal.proposal_digest || proposal.aspect !== input.proposal.aspect_ratio || proposal.scope !== input.proposal.scope || proposal.best_of !== input.proposal.best_of || resolve(proposal.run_root) !== resolve(input.source_run)) fail('MV_ATTACH_PROPOSAL', 'Runtime当前MV提议与CLI原提议身份不一致');
    const latest = confirmations.latestOnFinalized(songId, song, proposal.aspect);
    const response = (status: SongMVAttachmentResponse['status'], record = latest) => SongMVAttachmentResponse.parse({ request_id: requestId, status, record, view: null, receipt: null, already_attached: false });
    if (!latest || latest.mv_sha256 !== proposal.mv_sha256 || latest.proposal_digest !== proposal.proposal_digest) {
      if (!latest && confirmations.list(songId).some(record => record.mv_sha256 === proposal.mv_sha256 && record.version_id !== input.version_id)) fail('MV_ATTACH_VERSION', '已有MV确认针对其他歌曲版本');
      return response('awaiting_human_confirmation', null);
    }
    if (latest.decision === 'reject') return response('user_rejected');
    if (latest.mv_material_id !== proposal.mv_material_id || latest.project_id !== song.project_id || latest.run_key !== run.run_key || latest.aspect !== proposal.aspect || latest.scope !== proposal.scope || canonical(latest.window) !== canonical(proposal.window ?? null)) fail('MV_ATTACH_PROPOSAL', '确切用户确认与当前提议的素材、范围或运行身份不同');
    this.material(song.project_id, song.finalization.candidate.material_id, song.finalization.candidate.sha256, 'audio');
    const approvedDigest = sha(canonical({ song_id: songId, version_id: input.version_id, assembly: input.proposal.assembly, mv_sha256: proposal.mv_sha256, clean_sha256: input.clean?.sha256 ?? null,
      cover_sha256: proposal.cover_sha256, aspect: proposal.aspect, scope: proposal.scope, window: proposal.window ?? null, qc_summary: proposal.qc_summary, review_summary: proposal.review_summary, best_of: proposal.best_of }));
    if (approvedDigest !== proposal.proposal_digest || proposal.cover_sha256 !== input.proposal.cover.sha256) fail('MV_ATTACH_PROPOSAL', '纯享版、封面或提议摘要不属于用户确认的确切proposal digest');
    const window = proposal.scope === 'excerpt' ? { start_sec: input.proposal.window_samples.start_sample / 48000, end_sec: input.proposal.window_samples.end_sample / 48000 } : null;
    if (canonical(window) !== canonical(proposal.window ?? null)) fail('MV_ATTACH_PROPOSAL', '交付原音范围与页面确认范围不一致');
    const configured = this.options.releasesDir !== undefined ? this.options.releasesDir : process.env.ACP_RELEASES_DIR;
    if (!configured || !existsSync(configured)) fail('MV_RELEASE_NOT_FOUND', 'Runtime尚未配置存在的固定发行根目录');
    // Shared storage may be reached through a trusted junction above the configured root.
    const root = realpathSync(resolve(configured)); within(root, root);
    if (input.expected_releases_dir && (!existsSync(input.expected_releases_dir) || realpathSync(resolve(input.expected_releases_dir)).toLowerCase() !== root.toLowerCase())) fail('MV_ATTACH_ROOT', '--releases-dir与Runtime固定发行根不同，不能通过请求改写目标根');
    if (/[. ]$/.test(input.slug) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(input.slug)) fail('MV_ATTACH_SLUG', '发行目录名包含Windows保留名称或尾部点');
    const release = within(root, join(root, input.slug)), metadata = within(root, join(release, 'metadata')), manifestFile = within(root, join(metadata, 'release_manifest.json'));
    if (!existsSync(manifestFile)) fail('MV_RELEASE_NOT_FOUND', '发行目录没有metadata/release_manifest.json');
    const manifestBytes = readFileSync(manifestFile), manifestSha = sha(manifestBytes), manifest = jsonObject(manifestBytes.toString('utf8'), 'MV_RELEASE_CHANGED');
    if (manifest.acp_binding?.song_id !== songId) fail('MV_RELEASE_SONG_MISMATCH', '发行清单不是该确切歌曲');
    if (manifest.acp_binding?.version_id !== input.version_id || manifest.acp_binding?.audio_material_id !== undefined && manifest.acp_binding.audio_material_id !== song.finalization.candidate.material_id) fail('MV_ATTACH_VERSION', '发行清单不是该确切定稿版本/原音');
    const releaseRow = this.db.prepare("SELECT * FROM music_pipeline_runs WHERE run_key=? AND kind='release_preflight'").get(`release:${input.slug}`);
    const releaseRun = releaseRow ? { run_key: String(releaseRow.run_key), version_id: String(releaseRow.version_id), summary: jsonObject(String(releaseRow.summary_json), 'MV_RELEASE_CHANGED'), updated_at: String(releaseRow.updated_at) } : null;
    const pkg = releasePackageOf(releaseRun);
    if (!releaseRow || releaseRow.song_id !== songId || releaseRow.project_id !== song.project_id || pkg?.version_id !== input.version_id || pkg.manifest_sha256 !== manifestSha) fail('MV_RELEASE_CHANGED', '原发行预检记录、歌曲版本或清单SHA与实际目录不一致');
    const authorizations = new SongReleaseAuthorizationService(this.runtime).listForSong(songId).filter(record => record.release_slug === input.slug);
    if (authorizations.length && !authorizations.some(record => record.version_id === input.version_id && record.manifest_sha256 === manifestSha)) fail('MV_RELEASE_CHANGED', '既有发行授权没有绑定该版本和清单字节；不能沿用旧发行记录');
    const bytes = this.material(song.project_id, proposal.mv_material_id, proposal.mv_sha256, 'video');
    if (!proposal.cover_material_id || !proposal.cover_sha256) fail('MV_ATTACH_PROPOSAL', '原提议缺少绑定封面');
    this.material(song.project_id, proposal.cover_material_id, proposal.cover_sha256, 'image');
    const clean = input.clean ? this.material(song.project_id, input.clean.material_id, input.clean.sha256, 'video') : null;
    const tag = proposal.aspect.replace(':', 'x'), mvName = `${input.slug}-mv-${tag}.mp4`, cleanName = `${input.slug}-mv-${tag}-clean.mp4`;
    const douyin = proposal.aspect === '9:16' ? { mode: 'draft_only', file: `video/${mvName}`, note: '竖屏 MV：可作为抖音草稿素材。这里只写交接说明——不打开平台、不上传、不发布；是否发布、何时发布由用户在授权发行后手动决定。' } : null;
    const attachment = { schema: 'acp-mv-attachment-v1', slug: input.slug, song_id: songId, version_id: input.version_id,
      confirmation: { confirmation_id: latest.confirmation_id, decision: latest.decision, confirmed_at: latest.created_at, mv_material_id: latest.mv_material_id, mv_sha256: latest.mv_sha256, proposal_digest: latest.proposal_digest },
      mv: { file: `video/${mvName}`, sha256: proposal.mv_sha256 }, clean_mv: input.clean ? { file: `video/${cleanName}`, sha256: input.clean.sha256, note: '与成片同一次渲染、不带烧录字幕；用户在页面确认的是带字幕的成片' } : null,
      aspect_ratio: proposal.aspect, scope: proposal.scope, window, best_of: proposal.best_of, source_run: resolve(proposal.run_root), proposal_digest: proposal.proposal_digest,
      release_manifest: { path: 'metadata/release_manifest.json', modified: false, sha256: manifestSha }, douyin_handoff: douyin };
    const attachmentBytes = Buffer.from(JSON.stringify(attachment, null, 2) + '\n');
    // An MV attached before the per-aspect sidecars holds exactly these bytes in the single metadata/mv-attachment.json: replaying the same request finds it there (already attached)
    // instead of failing on a file list with another sidecar name. Anything else uses the aspect's own sidecar.
    const legacyFile = within(root, join(release, MV_LEGACY_SIDECAR_FILE)), ownFile = within(root, join(release, mvSidecarFile(proposal.aspect)));
    const legacyHolds = !existsSync(ownFile) && existsSync(legacyFile) && lstatSync(legacyFile).isFile() && sha(readFileSync(legacyFile)) === sha(attachmentBytes);
    const sidecar: MvSidecarFile = legacyHolds ? MV_LEGACY_SIDECAR_FILE : mvSidecarFile(proposal.aspect) as MvSidecarFile;
    const files = [{ relative: `video/${mvName}`, bytes, sha256: proposal.mv_sha256 }, ...(input.clean && clean ? [{ relative: `video/${cleanName}`, bytes: clean, sha256: input.clean.sha256 }] : []),
      { relative: sidecar, bytes: attachmentBytes, sha256: sha(attachmentBytes) }];
    const present = files.map(file => matching(within(root, join(release, file.relative)), file.sha256)), already = present.every(Boolean);
    const view = { slug: input.slug, release_dir: release, video: files.slice(0, -1).map(file => ({ file: file.relative, sha256: file.sha256 })), attachment: sidecar,
      confirmation: { confirmation_id: latest.confirmation_id, decision: latest.decision, note: latest.note, created_at: latest.created_at, mv_sha256: latest.mv_sha256, proposal_digest: latest.proposal_digest, version_id: latest.version_id }, release_manifest_modified: false as const, douyin_handoff: douyin ? 'draft_only' as const : 'not_applicable' as const };
    if (input.dry_run) return SongMVAttachmentResponse.parse({ request_id: requestId, status: 'dry_run', record: latest, view, receipt: null, already_attached: already });
    const backup = within(root, join(metadata, 'optimization-backups', `mv-attach-${requestId}`));
    const receiptFile = within(root, join(backup, 'receipt.json')), requestFile = within(root, join(backup, 'request.json')), originalManifest = within(root, join(backup, 'release_manifest.json'));
    const audit = Buffer.from(JSON.stringify({ request_id: requestId, song_id: songId, version_id: input.version_id, slug: input.slug, proposal_digest: proposal.proposal_digest, confirmation_id: latest.confirmation_id, manifest_sha256: manifestSha, files: files.map(file => ({ path: file.relative, sha256: file.sha256 })) }, null, 2) + '\n');
    const receiptFields = { schema: 'mv-attach-receipt-v1', slug: input.slug, release_dir: release, video: { path: files[0]!.relative, sha256: files[0]!.sha256 }, attachment_metadata: { path: sidecar, sha256: sha(attachmentBytes) },
      confirmation: { decision: 'approve', mv_sha256: latest.mv_sha256, proposal_digest: latest.proposal_digest, confirmed_at: latest.created_at }, aspect_ratio: proposal.aspect, source_run: resolve(proposal.run_root), release_manifest_modified: false, douyin_handoff: view.douyin_handoff };
    if (existsSync(requestFile)) matching(requestFile, sha(audit));
    if (existsSync(receiptFile)) {
      if (!already || !matching(requestFile, sha(audit)) || !matching(originalManifest, manifestSha)) fail('MV_ATTACH_COPY', '原交付receipt存在但目标、请求或原清单备份缺失，保留证据并人工核对');
      const parsed = MVAttachReceipt.safeParse(jsonObject(readFileSync(receiptFile, 'utf8'), 'MV_ATTACH_EXISTS'));
      if (!parsed.success) fail('MV_ATTACH_EXISTS', '原Runtime交付receipt结构损坏');
      const receipt = parsed.data, { attached_at: _attachedAt, ...fields } = receipt;
      if (canonical(fields) !== canonical(receiptFields)) fail('MV_ATTACH_EXISTS', '原Runtime交付receipt与固定产物不符');
      return SongMVAttachmentResponse.parse({ request_id: requestId, status: 'done', record: latest, view, receipt, already_attached: true });
    }
    const writeNew = (path: string, content: Buffer) => { within(root, path); const fd = openSync(path, 'wx'); try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); } };
    const publish = (path: string, content: Buffer) => {
      const digest = sha(content); if (matching(path, digest)) return;
      const pending = within(root, `${path}.pending`);
      if (existsSync(pending) && sha(readFileSync(pending)) !== digest) renameSync(pending, within(root, `${pending}.partial-${randomUUID()}`));
      if (!existsSync(pending)) writeNew(pending, content); matching(pending, digest);
      try { linkSync(pending, path); } catch (error) { if (!matching(path, digest)) throw error; }
      within(root, pending); unlinkSync(pending);
    };
    try {
      mkdirSync(backup, { recursive: true }); within(root, backup);
      publish(requestFile, audit);
      publish(originalManifest, manifestBytes);
      const staged = files.map((file, index) => {
        const path = within(root, join(backup, `${index}.pending`));
        if (existsSync(path) && (!lstatSync(path).isFile() || sha(readFileSync(path)) !== file.sha256)) renameSync(path, within(root, `${path}.partial-${randomUUID()}`));
        if (!existsSync(path)) writeNew(path, file.bytes); matching(path, file.sha256); return path;
      });
      // The sidecar is the final commit marker; pre-existing same bytes are never overwritten.
      files.forEach((file, index) => {
        const path = within(root, join(release, file.relative)); within(root, dirname(path)); mkdirSync(dirname(path), { recursive: true }); within(root, path);
        if (!matching(path, file.sha256)) { try { linkSync(staged[index]!, path); } catch (error) { if (!matching(path, file.sha256)) throw error; } }
        matching(path, file.sha256);
      });
      if (sha(readFileSync(manifestFile)) !== manifestSha) fail('MV_RELEASE_CHANGED', '交付期间发行清单变化；保留所有证据，不返回成功');
      files.forEach(file => matching(within(root, join(release, file.relative)), file.sha256));
      if (canonical(confirmations.latestOnFinalized(songId, undefined, proposal.aspect)) !== canonical(latest) || canonical(songs.get(songId)) !== canonical(song)) fail('MV_ATTACH_PROPOSAL', '交付期间歌曲或用户决定变化；保留证据，不返回成功');
      const receipt = MVAttachReceipt.parse({ ...receiptFields, attached_at: new Date().toISOString() });
      publish(receiptFile, Buffer.from(JSON.stringify(receipt, null, 2) + '\n'));
      for (const path of staged) { within(root, path); unlinkSync(path); }
      return SongMVAttachmentResponse.parse({ request_id: requestId, status: 'done', record: latest, view, receipt, already_attached: already });
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      return fail('MV_ATTACH_COPY', `交付未完整结算，保留原暂存/备份后重跑同一请求：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
