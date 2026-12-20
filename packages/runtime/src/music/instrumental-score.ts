import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PlatformError } from '@acp/contract';
import { machineConfig } from '../config/machine.ts';

/** Upstream exact-fraction conversion validates timing, chords, ties and complete melody transfer; never invents notes. */
export function instrumentalScore(abc: string): { abc: string; report: Record<string, unknown> } {
  if (!abc.trim() || Buffer.byteLength(abc) > 1024 * 1024) throw new PlatformError('VALIDATION_FAILED', '原始器乐曲谱为空或超过1MiB', '保留原谱，核对模型写谱结果后重试。', 422);
  const script = fileURLToPath(new URL('../../resources/yue2-instrumental/convert.py', import.meta.url));
  const result = spawnSync(machineConfig().python, ['-I', '-X', 'utf8', script], { input: JSON.stringify({ abc }), encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new PlatformError('VALIDATION_FAILED', `器乐声部转换失败：${String(result.error?.message ?? result.stderr).slice(-1000)}`, '保留原始曲谱与失败原因，不提交音频生成；修复曲谱或重新规划。', 422);
  const converted = JSON.parse(result.stdout) as { abc: string; report: Record<string, unknown> };
  if (!converted.abc || converted.report?.vocal_notes_after !== 0 || converted.report?.vocal_pitch_onset_duration_preserved !== true
    || converted.report?.meter_and_tempo_preserved !== true) throw new PlatformError('GRAPH_CONFLICT', '器乐转换器没有返回完整保留检查', '恢复官方转换器，不跳过检查。', 409);
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  return { abc: converted.abc, report: { schema: 'acp-instrumental-score-transfer-v1', ...converted.report,
    source_abc_sha256: sha(abc), instrumental_abc_sha256: sha(converted.abc), audio_vocal_absence: 'not_checked' } };
}
