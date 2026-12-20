/** `acp mv source-lock`: binds one human-finalized song version (master, vocal stem, instrumental stem, SRT) to an MV run and records the aspect choice.
 * The aspect ratio has NO default: without --aspect / --aspect-record / an existing aspect-choice.json the command stops with exit 2 and tells the agent to ask the user. */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MVAspectChoice, MVRunState, MVSourceLock, type MVAspectRatio } from '@acp/contract/video';

import { MvRefusal, canonicalJson, done, errorStatus, errorText, flagString, readJsonFile, requireFlag, runTagOf, sha256Hex, uploadMaterial, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, readMaterials, readState, runPaths, stateExists, timeline, writeMaterials, writeState, type RunPaths } from './mv-ledger.ts';

export const fileSha = (path: string): string => sha256Hex(readFileSync(path));
const ASPECTS: readonly string[] = ['16:9', '9:16'];

/** Aspect resolution without any Runtime request. Returns null when nothing was decided yet (the caller then stops with exit 2). */
export function resolveAspect(paths: RunPaths, flags: Flags, deps: MvDeps): { choice: MVAspectChoice; fresh: boolean } | null {
  const existing = existsSync(paths.aspect) ? MVAspectChoice.parse(readJsonFile(paths.aspect)) : null;
  const flag = flagString(flags, 'aspect'), recordPath = flagString(flags, 'aspect-record');
  if (flag !== undefined && !ASPECTS.includes(flag)) throw new MvRefusal('MV_ASPECT_INVALID', `--aspect 只能是 16:9 或 9:16，收到 ${flag}`, '画幅由用户决定：向用户确认 16:9（横屏）还是 9:16（竖屏）。', {}, 'aspect_missing');
  let fromRecord: MVAspectChoice | null = null;
  if (recordPath !== undefined) {
    if (!existsSync(recordPath)) throw new MvRefusal('MV_ASPECT_RECORD_MISSING', `画幅选择记录不存在：${recordPath}`, '记录文件须是用户的画幅决定（mv-aspect-choice-v1 JSON）。', {}, 'aspect_missing');
    const parsed = MVAspectChoice.safeParse(readJsonFile(recordPath));
    if (!parsed.success) throw new MvRefusal('MV_ASPECT_RECORD_INVALID', `画幅选择记录不符合契约：${parsed.error.issues[0]?.message ?? ''}`, '记录须为 {schema:"mv-aspect-choice-v1", aspect_ratio, decided_by, recorded_at}。', {}, 'aspect_missing');
    fromRecord = parsed.data;
  }
  if (flag !== undefined && fromRecord && fromRecord.aspect_ratio !== flag) throw new MvRefusal('MV_ASPECT_CONFLICT', `--aspect ${flag} 与 --aspect-record 里的 ${fromRecord.aspect_ratio} 不一致`, '只给其一，或让两者一致。', {}, 'aspect_missing');
  const wanted = (fromRecord?.aspect_ratio ?? flag) as MVAspectRatio | undefined;
  if (existing && wanted && existing.aspect_ratio !== wanted) throw new MvRefusal('MV_ASPECT_CHANGED', `这次运行已经定了画幅 ${existing.aspect_ratio}，不能改成 ${wanted}`, '画幅不能中途变更：新开一次 MV 运行（新的 --run-root）。', { recorded: existing.aspect_ratio, requested: wanted }, 'refused');
  if (existing) return { choice: existing, fresh: false };
  if (fromRecord) return { choice: fromRecord, fresh: true };
  if (flag !== undefined) return { choice: MVAspectChoice.parse({ schema: 'mv-aspect-choice-v1', aspect_ratio: flag, decided_by: 'cli_flag', recorded_at: deps.now() }), fresh: true };
  return null;
}

export const aspectMissingRefusal = (): MvRefusal => new MvRefusal('MV_ASPECT_MISSING', '没有画幅：没有 --aspect、没有 --aspect-record，run_root 里也没有 aspect-choice.json。画幅不使用默认值。',
  '先问用户要横屏 16:9 还是竖屏 9:16，再带 --aspect 16:9|9:16（或 --aspect-record <用户决定记录>）重跑。', {}, 'aspect_missing',
  { actor: 'agent', action: 'ask_user_aspect', detail: '去问用户画幅：横屏 16:9 还是竖屏 9:16；不要替用户选，也不要用默认值。' });

type Manifest = { acp_binding?: Json; release_assets?: Json; release_info?: Json; lyrics_alignment?: Json };
function locateManifest(deps: MvDeps, songId: string, slug: string | undefined): { slug: string; dir: string; manifestPath: string; manifest: Manifest } {
  const releases = deps.paths.releasesDir;
  const candidates: string[] = [];
  if (slug) candidates.push(slug);
  else if (existsSync(releases)) for (const entry of readdirNames(releases)) candidates.push(entry);
  const found: Array<{ slug: string; dir: string; manifestPath: string; manifest: Manifest }> = [];
  for (const name of candidates) {
    const dir = join(releases, name), manifestPath = join(dir, 'metadata', 'release_manifest.json');
    if (!existsSync(manifestPath)) continue;
    let manifest: Manifest;
    try { manifest = readJsonFile(manifestPath); } catch { continue; }
    if (manifest.acp_binding?.song_id === songId) found.push({ slug: name, dir, manifestPath, manifest });
  }
  if (!found.length) throw new MvRefusal('MV_NO_RELEASE_MANIFEST', slug ? `发行目录 ${join(releases, slug)} 没有指向歌曲 ${songId} 的 release_manifest.json` : `在 ${releases} 下找不到指向歌曲 ${songId} 的 release_manifest.json`,
    '歌曲须已走完 release-prepare（母带、分轨、SRT 都登记进发行清单）；或用 --slug 指定发行目录名。MV 只读取清单里的 SHA，不会改它。', {}, 'refused');
  if (found.length > 1) throw new MvRefusal('MV_AMBIGUOUS_RELEASE', `多个发行目录指向歌曲 ${songId}：${found.map(f => f.slug).join('、')}`, '用 --slug 指定一个。', {}, 'refused');
  return found[0]!;
}
const readdirNames = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();

const ROLE_OK = new Set(['audio', 'master', 'original_audio']);

export async function runMvSourceLock(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const schema = 'mv-source-lock-result-v1';
  const runRoot = resolve(requireFlag(flags, 'run-root')), songId = requireFlag(flags, 'song'), dryRun = flags['dry-run'] === true;
  const paths = runPaths(runRoot);
  const scope = (flagString(flags, 'scope') ?? (stateExists(paths) ? readState(paths).scope : 'excerpt')) as 'excerpt' | 'full';
  if (scope !== 'excerpt' && scope !== 'full') throw new MvRefusal('MV_SCOPE_INVALID', `--scope 只能是 excerpt 或 full，收到 ${String(flags.scope)}`, '片段版（excerpt，20–35 秒）或整曲版（full）。');
  const aspect = resolveAspect(paths, flags, deps);

  if (!aspect) {
    // Nothing is decided: record the phase (a local file, no Runtime request) and stop. The state never carries an aspect.
    if (!dryRun && !stateExists(paths)) {
      const lock = acquireRunLock(paths, deps);
      try {
        writeState(paths, deps, MVRunState.parse({ schema: 'mv-run-state-v1', run_tag: runTagOf(runRoot), song_id: songId, scope, aspect_ratio: null, phase: 'aspect_missing', created_at: deps.now(), updated_at: deps.now(),
          source_lock_sha256: null, window_selection_sha256: null, plan: null, shots: {}, assemblies: { count: 0, selected: null }, blocked_reason: '等待用户决定画幅' }));
        timeline(paths, deps, 'aspect_missing', 'aspect_missing');
      } finally { lock.release(); }
    }
    throw aspectMissingRefusal();
  }

  const lock = dryRun ? null : acquireRunLock(paths, deps);
  const scratch = mkdtempSync(join(tmpdir(), 'mv-source-lock-'));
  try {
    const existingState = stateExists(paths) ? readState(paths) : null;
    if (existingState && existingState.song_id !== songId) throw new MvRefusal('MV_RUN_OTHER_SONG', `这个 run_root 属于歌曲 ${existingState.song_id}，不是 ${songId}`, '一次运行只做一首歌：换一个 --run-root。');

    // ---- the song must be human-finalized with the selected version = the finalized one -------------------------------------------
    let song: Json;
    try { song = await deps.songs.get(songId); }
    catch (error) { if (errorStatus(error) === 404) throw new MvRefusal('MV_SONG_NOT_FOUND', `Runtime 里没有歌曲 ${songId}`, '核对 --song（song_...）。'); throw error; }
    if (!song.finalization || song.finalization.kind !== 'human' || !song.finalized_version_id)
      throw new MvRefusal('MV_NOT_HUMAN_FINALIZED', `歌曲 ${songId} 还没有人工定稿（finalization.kind=${song.finalization?.kind ?? '无'}）`, 'MV 只做已人工定稿的歌：等用户在歌曲流水线页面确认定稿后再开始。');
    if (song.selected_version_id !== song.finalized_version_id || song.finalization.version_id !== song.finalized_version_id)
      throw new MvRefusal('MV_SELECTED_NOT_FINALIZED', `选中版本 ${song.selected_version_id} 不是定稿版本 ${song.finalized_version_id}`, '歌曲的选中版本必须就是定稿版本；Runtime 在提交演唱镜头时也会核对。请先恢复选中版本（这是页面上的人工操作）。');
    const versionId: string = song.finalized_version_id;
    const version = await deps.songs.version(songId, versionId);
    const assets: Json[] = version.assets ?? [];

    // ---- release manifest: SHAs only ------------------------------------------------------------------------------------------------
    const located = locateManifest(deps, songId, flagString(flags, 'slug'));
    const { manifest } = located;
    if (manifest.acp_binding?.version_id !== versionId) throw new MvRefusal('MV_MANIFEST_VERSION_MISMATCH', `发行清单绑定的版本 ${manifest.acp_binding?.version_id} 不是定稿版本 ${versionId}`, '歌曲重新定稿后须重新 release-prepare；本命令不会改发行清单。');
    const releaseAssets = manifest.release_assets ?? {};
    const claims = {
      master: { sha: releaseAssets.master_audio?.wav_24bit?.sha256, path: releaseAssets.master_audio?.wav_24bit?.path },
      vocal: { sha: releaseAssets.vocal_audio?.wav_24bit?.sha256, path: releaseAssets.vocal_audio?.wav_24bit?.path },
      instrumental: { sha: releaseAssets.instrumental_audio?.wav_24bit?.sha256, path: releaseAssets.instrumental_audio?.wav_24bit?.path },
      srt: { sha: releaseAssets.lyrics_and_subtitles?.srt?.sha256, path: releaseAssets.lyrics_and_subtitles?.srt?.path },
    };
    for (const [name, claim] of Object.entries(claims)) if (typeof claim.sha !== 'string' || typeof claim.path !== 'string')
      throw new MvRefusal('MV_MANIFEST_INCOMPLETE', `发行清单缺少 ${name} 的路径或 SHA`, '母带、人声分轨、伴奏分轨和 SRT 都要先登记进发行清单（release-prepare / lyrics-align）。');
    const local = (rel: string) => join(located.dir, rel);
    for (const [name, claim] of Object.entries(claims)) {
      const file = local(claim.path as string);
      if (!existsSync(file)) throw new MvRefusal('MV_FILE_MISSING', `发行目录里缺少 ${name} 文件：${claim.path}`, '恢复发行目录里的原文件。');
      if (fileSha(file) !== claim.sha) throw new MvRefusal('MV_SHA_MISMATCH', `${name} 文件的 SHA 与发行清单不一致：${claim.path}`, '文件被改过：不要继续；让制作流程重新 release-prepare。', { stem: name });
    }
    // The master the Runtime knows (the finalized version's audio asset) must be the manifest's master.
    const masterAsset = assets.find(asset => asset.sha256 === claims.master.sha && ROLE_OK.has(asset.role));
    if (!masterAsset) throw new MvRefusal('MV_MASTER_NOT_BOUND', `定稿版本 ${versionId} 里没有 SHA 为 ${String(claims.master.sha).slice(0, 12)}… 的母带资产（audio/master/original_audio）`, '发行清单的母带必须就是定稿版本里登记的母带；Runtime 会按这个关系核对演唱镜头的驱动音。');
    if (manifest.acp_binding?.audio_material_id && manifest.acp_binding.audio_material_id !== masterAsset.material_id)
      throw new MvRefusal('MV_MASTER_NOT_BOUND', `发行清单的 audio_material_id ${manifest.acp_binding.audio_material_id} 与定稿版本的母带素材 ${masterAsset.material_id} 不一致`, '重新 release-prepare。');
    if (manifest.lyrics_alignment?.audio_sha256 !== claims.master.sha)
      throw new MvRefusal('MV_SRT_NOT_BOUND', 'SRT 的对齐记录没有绑定到这条母带（lyrics_alignment.audio_sha256 不等于母带 SHA）', '先在歌曲流水线里对这条母带做歌词对齐（music-eval lyrics-align），再开始 MV。');

    // ---- measured sample counts (design 6, item 6) ------------------------------------------------------------------------------------
    const measured: Record<string, { samples: number; pcm_sha256: string }> = {};
    for (const name of ['master', 'vocal', 'instrumental'] as const) {
      const target = join(scratch, `${name}.canon.wav`);
      try { const decoded = await deps.engine.decodeCanonicalAudio(local(claims[name].path as string), target); measured[name] = { samples: decoded.samples, pcm_sha256: decoded.pcm_sha256 }; }
      catch (error) { throw new MvRefusal('MV_AUDIO_DECODE_FAILED', `${name} 无法解码：${errorText(error)}`, '核对发行目录里的音频文件。'); }
    }
    if (measured.vocal!.samples !== measured.master!.samples || measured.instrumental!.samples !== measured.master!.samples)
      throw new MvRefusal('MV_STEM_SAMPLES_MISMATCH', `分轨样本数与母带不一致：母带 ${measured.master!.samples}，人声 ${measured.vocal!.samples}，伴奏 ${measured.instrumental!.samples}`,
        'MV 的窗口和驱动音切片都按样本对齐，分轨必须与母带逐样本等长：让制作流程重新导出分轨。', { master: measured.master!.samples, vocal: measured.vocal!.samples, instrumental: measured.instrumental!.samples });
    const srtText = readFileSync(local(claims.srt.path as string), 'utf8');
    if (!deps.engine.parseSrt(srtText.charCodeAt(0) === 0xFEFF ? srtText.slice(1) : srtText).length) throw new MvRefusal('MV_SRT_EMPTY', 'SRT 里没有字幕行', '重新做歌词对齐。');

    const manifestSha = fileSha(located.manifestPath);
    const title: string = manifest.release_info?.title ?? song.brief?.title ?? songId;

    // ---- stems: a version asset with the same SHA, else registered once in the MV project -------------------------------------------------
    const stemSource = (name: 'vocal' | 'instrumental') => assets.find(asset => asset.sha256 === claims[name].sha);

    if (dryRun) {
      return { schema, ok: true, state: 'dry_run', dry_run: true, would_write: ['mv-state.json', 'aspect-choice.json', 'source-lock.json', 'mv-project.json', 'materials.json', 'source/*'], song_id: songId, version_id: versionId, slug: located.slug, scope, aspect_ratio: aspect.choice.aspect_ratio,
        samples: { master: measured.master!.samples, vocal: measured.vocal!.samples, instrumental: measured.instrumental!.samples },
        stems_bound: { vocal: Boolean(stemSource('vocal')), instrumental: Boolean(stemSource('instrumental')) }, exit_code: 0, next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认无误后去掉 --dry-run 重跑，写入 source-lock。' }) };
    }

    // ---- MV project (new or reused) ----------------------------------------------------------------------------------------------------------
    mkdirSync(runRoot, { recursive: true });
    let project: Json;
    if (existsSync(paths.project)) {
      project = readJsonFile(paths.project);
      try { await deps.api.getProject(project.project_id); }
      catch (error) { if (errorStatus(error) === 404) throw new MvRefusal('MV_PROJECT_GONE', `MV 项目 ${project.project_id} 在 Runtime 里已不存在`, '新开一次 MV 运行（新的 --run-root）。'); throw error; }
    } else {
      const created = await deps.api.createProject({ name: `MV ${title} ${runTagOf(runRoot)}`.slice(0, 120), priority: 50, max_active_runs: 3, max_queued_runs: 16, fairness_weight: 1 });
      project = { schema: 'mv-project-v1', project_id: created.project_id, name: created.name, created_at: deps.now(), workflow: null };
      writeJsonAtomic(paths.project, project);
    }
    const materials = readMaterials(paths);
    const ensureStemMaterial = async (name: 'vocal' | 'instrumental'): Promise<{ material_id: string; material_source: string }> => {
      const bound = stemSource(name);
      if (bound) return { material_id: bound.material_id, material_source: 'song_version_asset' };
      const key = `source_${name}`, file = local(claims[name].path as string);
      const known = materials[key];
      if (known && known.sha256 === claims[name].sha) return { material_id: known.material_id, material_source: 'registered_in_mv_project' };
      const uploaded = await uploadMaterial(deps.api, { project_id: project.project_id, name: `${name}.wav`, mime_type: 'audio/wav', type_id: 'audio', source: 'mv-source-lock' }, readFileSync(file));
      if (uploaded.sha256 !== claims[name].sha) throw new MvRefusal('MV_UPLOAD_SHA_MISMATCH', `${name} 上传后的 SHA 与文件不一致`, '重试；若仍不一致，检查 Runtime。');
      materials[key] = { material_id: uploaded.material_id, sha256: uploaded.sha256, path: file, type_id: 'audio', mime_type: 'audio/wav', uploaded_at: deps.now() };
      writeMaterials(paths, materials);
      return { material_id: uploaded.material_id, material_source: 'registered_in_mv_project' };
    };
    const vocalMaterial = await ensureStemMaterial('vocal'), instrumentalMaterial = await ensureStemMaterial('instrumental');

    // ---- local copies the later steps work from ------------------------------------------------------------------------------------------------
    mkdirSync(paths.source, { recursive: true });
    const copies: Record<string, string> = { master: 'master.wav', vocal: 'vocal.wav', instrumental: 'instrumental.wav', srt: 'lyrics.srt' };
    for (const [name, target] of Object.entries(copies)) {
      const destination = join(paths.source, target), origin = local(claims[name as keyof typeof claims].path as string);
      if (!existsSync(destination) || fileSha(destination) !== claims[name as keyof typeof claims].sha) copyFileSync(origin, destination);
    }

    const lockValue = MVSourceLock.parse({
      schema: 'mv-source-lock-v1', locked_at: deps.now(), song_id: songId, slug: located.slug, title, version_id: versionId, selected_version_id: song.selected_version_id, human_finalized: true,
      master: { material_id: masterAsset.material_id, sha256: claims.master.sha, samples: measured.master!.samples },
      vocal: { material_id: vocalMaterial.material_id, sha256: claims.vocal.sha, samples: measured.vocal!.samples },
      instrumental: { material_id: instrumentalMaterial.material_id, sha256: claims.instrumental.sha, samples: measured.instrumental!.samples },
      srt: { sha256: claims.srt.sha, aligned_master_sha256: claims.master.sha }, release_manifest_sha256: manifestSha,
    });
    const identity = (value: Json) => canonicalJson({ ...value, locked_at: null });
    let reused = false, lockedValue = lockValue;
    if (existsSync(paths.sourceLock)) {
      const old = MVSourceLock.parse(readJsonFile(paths.sourceLock));
      if (identity(old) !== identity(lockValue)) throw new MvRefusal('MV_SOURCE_CHANGED', '这个 run_root 已锁定的源与现在的源不同（歌曲版本、母带、分轨或 SRT 变了）', '换了输入就要新开一次 MV 运行：用新的 --run-root。已锁定的 source-lock.json 没有被改动。',
        { locked: { version_id: old.version_id, master_sha256: old.master.sha256 }, now: { version_id: lockValue.version_id, master_sha256: lockValue.master.sha256 } });
      reused = true; lockedValue = old;
    } else writeJsonAtomic(paths.sourceLock, lockValue);
    if (aspect.fresh) writeJsonAtomic(paths.aspect, aspect.choice);

    const lockSha = fileSha(paths.sourceLock);
    const base: MVRunState = existingState ?? MVRunState.parse({ schema: 'mv-run-state-v1', run_tag: runTagOf(runRoot), song_id: songId, scope, aspect_ratio: aspect.choice.aspect_ratio, phase: 'source_locked', created_at: deps.now(), updated_at: deps.now(),
      source_lock_sha256: lockSha, window_selection_sha256: null, plan: null, shots: {}, assemblies: { count: 0, selected: null }, blocked_reason: null });
    const advancing = base.phase === 'aspect_missing' || base.phase === 'init';
    writeState(paths, deps, base, { aspect_ratio: aspect.choice.aspect_ratio, source_lock_sha256: lockSha, ...(advancing ? { phase: 'source_locked' as const, blocked_reason: null } : {}) });
    if (!existingState || advancing) timeline(paths, deps, 'source_locked', 'source_locked', { song_id: songId, version_id: versionId, aspect_ratio: aspect.choice.aspect_ratio, reused });
    return { schema, ok: true, state: readState(paths).phase, exit_code: 0, reused, run_root: runRoot, song_id: songId, version_id: versionId, slug: located.slug, title, scope, aspect_ratio: aspect.choice.aspect_ratio, aspect_decided_by: aspect.choice.decided_by, project_id: project.project_id,
      master: { material_id: lockedValue.master.material_id, sha256: lockedValue.master.sha256, samples: lockedValue.master.samples },
      vocal: { material_id: lockedValue.vocal.material_id, sha256: lockedValue.vocal.sha256, samples: lockedValue.vocal.samples, material_source: vocalMaterial.material_source },
      instrumental: { material_id: lockedValue.instrumental.material_id, sha256: lockedValue.instrumental.sha256, samples: lockedValue.instrumental.samples, material_source: instrumentalMaterial.material_source },
      srt: lockedValue.srt, release_manifest_sha256: manifestSha, source_lock_sha256: lockSha,
      next: done({ actor: 'cli', action: 'mv_window', detail: scope === 'full' ? '运行 acp mv window --scope full 选定整曲窗口。' : '运行 acp mv window 选 20–35 秒的高潮窗口（最多 3 个候选做音频双审）。' }) };
  } finally { rmSync(scratch, { recursive: true, force: true }); lock?.release(); }
}
