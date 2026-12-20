import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { PlatformError } from '@acp/contract';
import { LegacyMusicStemsInput, PrepareMusicStemsInput, PreparedMusicStems } from '@acp/contract/music';
import { HttpCreativePlatformApi } from '@acp/sdk/client';
import { acquireAutoLock } from './auto.ts';
import { canonical, writeJsonAtomic } from './create-util.ts';

const hash = (bytes: Buffer | string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(canonical(value)));
const Journal = z.object({
  schema: z.literal('music-stems-operation-v1'), request_sha256: z.string(), base_url: z.string(), key: z.string(),
  upload_id: z.string().optional(), material_id: z.string().optional(), prepared: PreparedMusicStems.optional(),
  submit_started: z.boolean(), job_id: z.string().optional(), publish_started: z.boolean(),
}).strict();
const refuse = (message: string): never => { throw new PlatformError('VALIDATION_FAILED', message, '保留原旁置操作记录和输出；不要覆盖或换键重投。', 422); };

/** The compatibility CLI uploads bytes and collects one durable Runtime job; it never runs Demucs locally. */
export async function runRuntimeMusicStems(raw: unknown, baseUrl: string) {
  const input = LegacyMusicStemsInput.parse(raw), output = resolve(input.output_dir), directory = output + '.acp-stems';
  const sourceBytes = readFileSync(resolve(input.source.path));
  if (hash(sourceBytes) !== input.source.sha256) refuse('源音频 SHA 不一致');
  const requestSha = digest({ ...input, output_dir: output, source: { ...input.source, path: resolve(input.source.path) } });
  const url = new URL(baseUrl).href.replace(/\/$/, ''), file = join(directory, 'operation.json');
  if (existsSync(output) && !existsSync(file)) refuse('输出目录已存在，拒绝覆盖');
  const lock = acquireAutoLock(directory);
  if (!lock.held) return { schema: 'music-stems-runtime-v1', state: 'in_progress', operation_path: file, exit_code: 24 };
  try {
    const journal = existsSync(file) ? Journal.parse(JSON.parse(readFileSync(file, 'utf8'))) : Journal.parse({
      schema: 'music-stems-operation-v1', request_sha256: requestSha, base_url: url, key: randomUUID(), submit_started: false, publish_started: false,
    });
    if (journal.request_sha256 !== requestSha || journal.base_url !== url) refuse('旁置操作记录与当前输入或 Runtime 不一致');
    if (existsSync(output) && !journal.publish_started) refuse('输出目录已存在且不是本操作已发布的产物，拒绝覆盖');
    const save = () => writeJsonAtomic(file, journal);
    const unknown = (reason: string) => ({ schema: 'music-stems-runtime-v1', state: 'unknown', operation_path: file,
      project_id: journal.prepared?.project_id ?? null, node_id: journal.prepared?.node_id ?? null, job_id: journal.job_id ?? null,
      idempotency_key: journal.prepared?.job_idempotency_key ?? null, reason, exit_code: 25 });
    save();
    const api = new HttpCreativePlatformApi({ baseUrl: url });
    if (!journal.material_id) {
      const signature = sourceBytes.subarray(0, 4).toString('ascii');
      const mime = signature === 'fLaC' ? 'audio/flac' : signature === 'RIFF' ? 'audio/wav' : signature === 'OggS' ? 'audio/ogg' : signature === 'FORM' ? 'audio/aiff' : 'audio/mpeg';
      const material = await api.registerResumableMaterial({ type_id: 'audio', mime_type: mime, project_id: null, retention_class: 'durable' }, sourceBytes,
        { ...(journal.upload_id ? { uploadId: journal.upload_id } : {}), onSession(id) { journal.upload_id = id; save(); } });
      if (material.sha256 !== input.source.sha256) refuse('上传素材与源 SHA 不一致');
      journal.material_id = material.material_id; save();
    }
    const { source: _source, output_dir: _output, ...parameters } = input;
    const preparation = PrepareMusicStemsInput.parse({ idempotency_key: journal.key, source: { material_id: journal.material_id, sha256: input.source.sha256 }, parameters });
    try {
      const prepared = await api.music.prepareStems(preparation);
      if (prepared.request_sha256 !== digest(preparation) || prepared.idempotency_key !== journal.key || prepared.job_idempotency_key !== 'stems:' + journal.key ||
        (journal.prepared && (prepared.project_id !== journal.prepared.project_id || prepared.node_id !== journal.prepared.node_id))) refuse('Runtime 返回了不同的准备请求');
      journal.prepared = prepared;
      if (prepared.job_id) {
        if (journal.job_id && journal.job_id !== prepared.job_id) refuse('原任务 ID 已变化');
        journal.job_id = prepared.job_id;
      }
      save();
    } catch (error) { if (journal.submit_started) return unknown(String(error)); throw error; }
    const prepared = journal.prepared!;
    if (!journal.job_id) {
      if (journal.submit_started) return unknown('原提交结果未知，Runtime 尚无原任务；未再次提交');
      journal.submit_started = true; save();
      try {
        const job = await api.submitGraphJob(prepared.project_id, prepared.node_id, { idempotency_key: prepared.job_idempotency_key });
        if (job.project_id !== prepared.project_id || job.node_id !== prepared.node_id) return unknown('提交返回了不同节点的任务');
        journal.job_id = job.job_id; save();
      } catch (error) { return unknown(String(error)); }
    }
    let job;
    try {
      const until = Date.now() + 1_800_000;
      for (;;) {
        job = await api.getGraphJob(journal.job_id!);
        if (job.project_id !== prepared.project_id || job.node_id !== prepared.node_id || job.job_id !== journal.job_id) return unknown('原任务查询身份不一致');
        if (['succeeded', 'failed', 'canceled'].includes(job.status)) break;
        if (job.status === 'reconciling' || Date.now() >= until) return unknown('原任务尚待收集');
        await new Promise(done => setTimeout(done, 1000));
      }
    } catch (error) { return unknown(String(error)); }
    if (job.status !== 'succeeded') refuse('原分轨任务终止：' + (job.error?.message ?? job.status));
    const download = async (port: string) => {
      const id = job.outputs[port]; if (!id) return refuse('原任务缺少输出：' + port);
      const material = await api.getMaterialV2(id), { bytes } = await api.downloadMaterial(id);
      if (material.project_id !== prepared.project_id || hash(bytes) !== material.sha256 || bytes.length !== material.size_bytes) refuse('原任务产物字节不一致：' + port);
      return { bytes: Buffer.from(bytes), material };
    };
    try {
      const report = JSON.parse((await download('report')).bytes.toString('utf8'));
      if (report.schema !== 'acp-tool-audio-separate-stems-report-v1' || report.source?.material_id !== journal.material_id || report.source?.sha256 !== input.source.sha256) refuse('原分轨报告来源不一致');
      const receipt = report.receipt;
      if (!['song-stem-separation-v2', 'song-stem-separation-v3'].includes(receipt?.schema) || receipt.source?.sha256 !== input.source.sha256 || receipt.device !== (parameters.device ?? 'cpu') ||
        (receipt.schema === 'song-stem-separation-v2' ? 'sum_of_non_vocal_sources' : receipt.instrumental_method) !== (parameters.instrumental_method ?? 'original_minus_vocal') ||
        ['threads', 'shifts', 'overlap', 'seed'].some(key => receipt.parameters?.[key] !== parameters[key as keyof typeof parameters])) refuse('原分轨收据与参数不一致');
      const products: Record<string, Buffer> = {};
      for (const [port, role] of [['vocal', 'vocal_24bit'], ['instrumental', 'instrumental_24bit'], ['vocal_raw', 'vocal_raw_float'], ['instrumental_raw', 'instrumental_raw_float']] as const) {
        const { bytes, material } = await download(port), entry = receipt.outputs?.[role];
        if (material.type_id !== 'audio' || !entry || hash(bytes) !== entry.sha256 || report.outputs?.[port]?.sha256 !== entry.sha256) refuse('收据与音轨字节不一致：' + role);
        products[role + '.wav'] = bytes; entry.path = join(output, role + '.wav');
      }
      receipt.source = input.source;
      products['stem-separation-receipt.json'] = Buffer.from(JSON.stringify(receipt, null, 2) + '\n');
      products['separation.intent.json'] = Buffer.from(JSON.stringify({ source: input.source, device: parameters.device ?? 'cpu', model: 'htdemucs',
        parameters: { shifts: parameters.shifts, overlap: parameters.overlap, seed: parameters.seed, threads: parameters.threads }, listening_review: 'pending',
        ...((parameters.instrumental_method ?? 'original_minus_vocal') !== 'sum_of_non_vocal_sources' ? { instrumental_method: 'original_minus_vocal' } : {}),
      }, null, 2) + '\n');
      if (hash(readFileSync(resolve(input.source.path))) !== input.source.sha256) refuse('执行期间原音频已变化');
      if (existsSync(output)) {
        if (!journal.publish_started) refuse('输出目录已存在，拒绝覆盖');
        for (const [name, bytes] of Object.entries(products)) if (!existsSync(join(output, name)) || hash(readFileSync(join(output, name))) !== hash(bytes)) refuse('原输出目录与已收集产物不一致');
      } else {
        const staging = join(directory, 'artifacts'); mkdirSync(staging, { recursive: true });
        for (const [name, bytes] of Object.entries(products)) {
          const target = join(staging, name);
          if (existsSync(target)) { if (hash(readFileSync(target)) !== hash(bytes)) refuse('旁置产物已变化：' + name); }
          else writeFileSync(target, bytes, { flag: 'wx' });
        }
        journal.publish_started = true; save();
        renameSync(staging, output);
      }
      return receipt;
    } catch (error) { return unknown(String(error)); }
  } finally { lock.release(); }
}
