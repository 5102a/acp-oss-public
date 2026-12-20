import { materialUsableInProject } from '../../assets/material-library.ts';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validateNativeHighBinaryMask } from '@acp/adapter-comfyui';
import { PlatformError } from '@acp/contract';
import type { RuntimeService } from '../../store.ts';
import { machineConfig } from '../../config/machine.ts';

type Ref = { material_id: string; sha256: string };
export type PublicLocalEditProvenance = { source: Ref; mask: Ref; marked: Ref };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const fail = (message: string): never => { throw new PlatformError('VALIDATION_FAILED', message, '提供本项目或公共的、不透明 PNG 原图和同尺寸二值 PNG 蒙版（白色为编辑区域，黑色保留）；输出仍须人工试看。', 422); };

function source(runtime: RuntimeService, projectId: string, materialId: string) {
  const registered = runtime.getMaterialV2(materialId), actual = runtime.readMaterialV2Bytes(materialId);
  if (!materialUsableInProject(runtime.getStore(), registered, projectId) || registered.type_id !== 'image' || registered.mime_type !== 'image/png' || actual.mime !== 'image/png') fail('局部编辑原图和蒙版必须为本项目、公共或已精选的 PNG 图片');
  if (sha(actual.bytes) !== registered.sha256 || actual.bytes.length !== registered.size_bytes)
    throw new PlatformError('GRAPH_CONFLICT', '局部编辑原图或蒙版的实际文件与登记版本不一致', '恢复原登记文件或重新导入图片；没有提交生成。', 409);
  return { ref: { material_id: materialId, sha256: registered.sha256 }, bytes: actual.bytes };
}

/** The public workflow consumes a green-marked image, not the native masked-edit template's extra ports. */
// shortcut: public green-mark workflows may alter unmasked pixels; use the native masked route when exact exterior preservation is required.
export async function preparePublicLocalEdit(runtime: RuntimeService, projectId: string, sourceId: string, maskId: string) {
  const original = source(runtime, projectId, sourceId), mask = source(runtime, projectId, maskId);
  try {
    const pixels = validateNativeHighBinaryMask(original.bytes, mask.bytes);
    if (pixels.white_pixels === pixels.width * pixels.height) fail('局部编辑蒙版不能覆盖整张图片');
  } catch (error) { fail(`局部编辑蒙版无效：${error instanceof Error ? error.message : String(error)}`); }
  const temporary = mkdtempSync(join(tmpdir(), 'acp-public-mask-'));
  try {
    const basePath = join(temporary, 'source.png'), maskPath = join(temporary, 'mask.png'), output = join(temporary, 'marked.png');
    writeFileSync(basePath, original.bytes); writeFileSync(maskPath, mask.bytes);
    try {
      await promisify(execFile)(machineConfig().python, [fileURLToPath(new URL('../../media/image-ai-edit.py', import.meta.url)), 'prepare-green-mask', basePath, maskPath, output], { timeout: 30000, windowsHide: true, maxBuffer: 65536, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    } catch (error) {
      const detail = String((error as { stderr?: string }).stderr || (error as Error).message).trim().split(/\r?\n/).at(-1) ?? '图片预处理失败';
      fail(`局部编辑绿色标注失败：${detail.slice(0, 200)}`);
    }
    if (source(runtime, projectId, sourceId).ref.sha256 !== original.ref.sha256 || source(runtime, projectId, maskId).ref.sha256 !== mask.ref.sha256) fail('局部编辑预处理期间原图或蒙版版本发生改变');
    return { bytes: readFileSync(output), source: original.ref, mask: mask.ref };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
