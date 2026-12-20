import { machineConfig } from '../machine-config.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
/** The local Python music tools `acp music-eval` (and `acp music-create`) call. They are the single shared validators; nothing here is re-implemented in TypeScript. */
export const LOCAL_TOOLS: Record<string, { script: string; timeout: number }> = {
  dimensions: { script: '../../../../scripts/music_dimensions_contract.py', timeout: 180000 },
  'creative-preflight': { script: '../../../../scripts/music_creative_contract.py', timeout: 15000 },
  'mix-master': { script: '../../../../scripts/music_publisher/stem_mix_master.py', timeout: 900000 },
  'production-archive': { script: '../../../../scripts/music_production_archive.py', timeout: 900000 },
};
/** Runs one local Python music tool; exit 2 is a reasoned refusal, not a crash. */
export function runMusicLocalTool(sub: string, input: unknown): { refused: boolean; result: any } {
  const tool = LOCAL_TOOLS[sub];
  if (!tool) throw Error('未知本地音乐工具：' + sub);
  const run = spawnSync(machineConfig().python, ['-X', 'utf8', fileURLToPath(new URL(tool.script, import.meta.url))],
    { input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: tool.timeout, maxBuffer: 4 * 1024 * 1024 });
  if (run.error || ![0, 2].includes(run.status ?? -1)) throw Error('本地音乐校验/处理失败：' + String(run.stderr).slice(-600));
  return { refused: run.status === 2, result: JSON.parse(run.stdout) };
}
