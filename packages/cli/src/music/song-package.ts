/** `acp songs` version-package and YuE2 license commands (docs/product-spec.md 1.13).
 *   package <song_id> <version_id> --out <file> [--force]   download one version as a package (zip) to a local file
 *   import --input-file <{package_material_id,package_sha256,idempotency_key}>   import a package; the version is history until revalidated
 *   import-get <import_id>                    the import receipt
 *   import-status <song_id> <version_id>      whether the version came from an import, and what it may still do
 *   revalidate <import_id> [--version <id>]   re-check integrity and lyrics WITHOUT any provider call
 *   revalidation <import_id> <version_id>     the last revalidation
 *   observe <import_id> --method r2t2|native_audio --idempotency-key <key> --confirm-provider [--version <id>] [--model <m>]   one NEW provider observation
 *   observations <import_id> <version_id>     the observations of one version
 *   observation <import_id> (<observation_id> | --idempotency-key <key>)   one observation, by id or by the key it was submitted with
 *   yue2-license / yue2-license-submit        read / hand over the YuE2 terms; the user confirms them on the song page (yue2-license-confirm is human_only)
 *   release-history <song_id> --input-file <record.json>   record a release made outside ACP from the platform's readback files (display only, never an authorization)
 *   acceptance-check <song_id> [--version <id>] [--material <id> --sha256 <sha>] [--audio-role audio|master]   the Runtime's verdict on whether the current finalization has a valid user acceptance (read-only)
 * Nothing here selects or finalizes a version. Strip-only module: no enums, namespaces or parameter properties. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PlatformError } from '@acp/contract';
import { CreateYue2LicenseInput, RecordSongReleaseHistoryInput, SongVersionFreshObservationInput, SongVersionImportInput, SongVersionRevalidateInput } from '@acp/contract/music';
import { createSongApi, createSongVersionPackageApi } from '@acp/sdk/music';

type Flags = Record<string, string | boolean>;
export interface SongPackageIo { baseUrl: string; readBody(flags: Flags): Record<string, unknown> }
export interface SongPackageOutcome { result: unknown; exit_code: number }

const text = (flags: Flags, name: string): string | undefined => { const value = flags[name]; return typeof value === 'string' && value ? value : undefined; };
function need(flags: Flags, name: string): string {
  const value = text(flags, name);
  if (!value) throw new PlatformError('VALIDATION_FAILED', `缺少 --${name}`, `acp help songs 查看 --${name} 的用法。`, 422);
  return value;
}

/** Exit code of a fresh observation: completed 0, failed 2 (the original attempt stays), submitting 24 (poll the same key), submission_unknown 25 (read back, never resubmit). */
export function observationExitCode(status: string): number {
  return status === 'completed' ? 0 : status === 'submitting' ? 24 : status === 'submission_unknown' ? 25 : 2;
}

export async function runSongPackage(sub: string, positional: string[], flags: Flags, io: SongPackageIo): Promise<SongPackageOutcome> {
  const packages = createSongVersionPackageApi(io.baseUrl), songs = createSongApi(io.baseUrl);
  if (sub === 'package') {
    const [songId, versionId] = positional, output = resolve(need(flags, 'out'));
    if (existsSync(output) && flags.force !== true) throw new PlatformError('VALIDATION_FAILED', `输出文件已存在：${output}`, '换一个 --out，或确认可以覆盖后加 --force。', 422);
    const download = await packages.download(songId!, versionId!);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, download.bytes);
    return { result: { ok: true, song_id: songId, version_id: versionId, output, bytes: download.bytes.byteLength, sha256: createHash('sha256').update(download.bytes).digest('hex'), mime_type: download.mime_type }, exit_code: 0 };
  }
  if (sub === 'import') {
    const receipt = await packages.importPackage(SongVersionImportInput.parse(io.readBody(flags)));
    return { result: receipt, exit_code: receipt.status === 'failed' ? 2 : 0 };
  }
  if (sub === 'import-get') return { result: await packages.receipt(positional[0]!), exit_code: 0 };
  if (sub === 'import-status') return { result: await packages.importStatus(positional[0]!, positional[1]!), exit_code: 0 };
  if (sub === 'revalidate') {
    const version = text(flags, 'version');
    return { result: await packages.revalidate(positional[0]!, SongVersionRevalidateInput.parse({ allow_provider: false, ...(version ? { version_id: version } : {}) })), exit_code: 0 };
  }
  if (sub === 'revalidation') return { result: await packages.revalidation(positional[0]!, positional[1]!), exit_code: 0 };
  if (sub === 'observe') {
    if (flags['confirm-provider'] !== true) throw new PlatformError('VALIDATION_FAILED', '这次观察会调用识别/模型服务，必须显式确认', '向用户说明会调用的服务并得到同意后，加 --confirm-provider 重跑；同一次观察始终用同一个 --idempotency-key。', 422);
    const version = text(flags, 'version'), model = text(flags, 'model');
    const input = SongVersionFreshObservationInput.parse({ confirm_provider: true, method: need(flags, 'method'), idempotency_key: need(flags, 'idempotency-key'), ...(version ? { version_id: version } : {}), ...(model ? { model } : {}) });
    const observation = await packages.createObservation(positional[0]!, input);
    return { result: observation, exit_code: observationExitCode(observation.status) };
  }
  if (sub === 'observations') return { result: await packages.observations(positional[0]!, positional[1]!), exit_code: 0 };
  if (sub === 'observation') {
    const key = text(flags, 'idempotency-key'), observationId = positional[1];
    if (Boolean(key) === Boolean(observationId)) throw new PlatformError('VALIDATION_FAILED', 'observation 需要 observation_id 或 --idempotency-key，二选一', 'acp songs observation <import_id> <observation_id>，或 acp songs observation <import_id> --idempotency-key <key>。', 422);
    const observation = key ? await packages.findObservation(positional[0]!, key) : await packages.observation(positional[0]!, observationId!);
    return { result: observation, exit_code: observationExitCode(observation.status) };
  }
  if (sub === 'yue2-license') return { result: await songs.yue2License(), exit_code: 0 };
  if (sub === 'acceptance-check') {
    const version = text(flags, 'version'), material = text(flags, 'material'), sha256 = text(flags, 'sha256'), role = text(flags, 'audio-role');
    const check = await songs.humanAcceptanceCheck(positional[0]!, { ...(version ? { version_id: version } : {}), ...(material ? { material_id: material } : {}), ...(sha256 ? { sha256 } : {}), ...(role ? { audio_role: role as 'audio' | 'master' } : {}) });
    return check.ok ? { result: check, exit_code: 0 }
      : { result: { ...check, next: { actor: 'user', action: 'wait_for_user', command: null, detail: '定稿没有通过真人确认核验（problems 逐条列出原因）：请用户在歌曲流水线页面重新试听并认可当前候选，再在页面确认定稿；本命令只读，随时可重跑。' } }, exit_code: 2 };
  }
  if (sub === 'release-history') {
    const record = await songs.recordReleaseHistory(positional[0]!, RecordSongReleaseHistoryInput.parse(io.readBody(flags)));
    return { result: { ok: true, ...record, next: { actor: 'agent', action: 'read_song', command: `acp music-workspace production ${positional[0]}`,
      detail: '平台上的发行已登记（只用于显示，不是授权发行，也没有提交任何东西）；歌曲页面和看板显示为已交付。' } }, exit_code: 0 };
  }
  if (sub === 'yue2-license-submit')return { result: await songs.submitYue2License(CreateYue2LicenseInput.parse(io.readBody(flags))), exit_code: 0 };
  // yue2-license-confirm is human_only: assertRunnable refuses it before this module is loaded. The user confirms on the song page; this refusal is the second lock.
  throw new PlatformError('AGENT_POLICY_VIOLATION', `acp songs ${sub} 不是 Agent 可执行的命令`, 'YuE2 许可确认只能由用户在歌曲流水线页面点；用 acp songs yue2-license（只读）看当前许可和是否已确认。', 403);
}
