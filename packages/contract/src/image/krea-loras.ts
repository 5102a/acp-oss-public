import { PlatformError } from '../schemas/errors.ts';

const KREA_LEGACY_LORAS = [
  { asset_id: 'krea.fqwz_portrait', file: 'krea2-Cc风情万种-人像.safetensors', strength: 0.6 },
  { asset_id: 'krea.fqwz_style', file: 'krea2-Cc风情万种-风格.safetensors', strength: 0.6 },
] as const;

export const KREA_REQUIRED_LORAS = [
  { asset_id: 'krea.fy_portrait', file: 'krea2-Cc-丰盈-人像.safetensors', strength: 0.8 },
  { asset_id: 'krea.mj_softlight', file: 'krea2-Cc-MJ-影视柔光.safetensors', strength: 0.8 },
  { asset_id: 'krea.tm_figure', file: 'krea2-Cc-天魔-身材.safetensors', strength: 1.0 },
] as const;

type Node = { class_type: string; inputs: Record<string, unknown> };
const basename = (value: unknown) => typeof value === 'string' ? value.replace(/\\/g, '/').split('/').at(-1) : undefined;
const modelLinks = (node: Node) => Object.entries(node.inputs).filter(([key, value]) =>
  /^model(?:[_\d].*)?$/.test(key) && Array.isArray(value) && value.length === 2 && typeof value[0] === 'string').map(([, value]) => (value as [string, number])[0]);
const reject = (): never => { throw new PlatformError('VALIDATION_FAILED',
  'Krea 2 模型链须加载丰盈人像、影视柔光、天魔身材（正权重且不重复），或保留旧双 LoRA 绑定，尚未提交生成',
  '使用已核验的 Krea 2 绑定，权重须为 0 到 2 之间的正数；风情万种风格可按需叠加。', 422); };

/** Check the actual model paths, so disconnected loaders and a valid parallel branch cannot disguise a bypass. */
export function assertKreaRequiredLoras(prompt: Record<string, unknown>): void {
  const graph: Record<string, Node> = {};
  for (const [id, value] of Object.entries(prompt)) {
    const node = value as Partial<Node> | null;
    if (node && typeof node.class_type === 'string' && node.inputs && typeof node.inputs === 'object') graph[id] = node as Node;
  }
  const usedAsModel = new Set(Object.values(graph).flatMap(modelLinks));
  function visit(id: string, path: Set<string>, loaded: Array<{ file: string | undefined; strength: unknown }>): void {
    if (path.has(id)) reject();
    const node = graph[id];
    if (!node) return;
    const next = new Set(path).add(id), loras = [...loaded];
    if (/LoraLoader/i.test(node.class_type)) loras.push({ file: basename(node.inputs.lora_name), strength: node.inputs.strength_model });
    if (node.class_type === 'Power Lora Loader (rgthree)') {
      for (const value of Object.values(node.inputs)) {
        const entry = value as { on?: unknown; lora?: unknown; strength?: unknown } | null;
        if (entry && entry.on === true) loras.push({ file: basename(entry.lora), strength: entry.strength });
      }
    }
    if (/Loader|Checkpoint/i.test(node.class_type) && !/Lora/i.test(node.class_type)
      && Object.values(node.inputs).some(value => typeof value === 'string' && /krea[ _-]*(?:2|two)/i.test(value))) {
      const current = KREA_REQUIRED_LORAS.every(required => {
        const matches = loras.filter(entry => entry.file === required.file);
        return matches.length === 1 && typeof matches[0]!.strength === 'number' && Number.isFinite(matches[0]!.strength) && matches[0]!.strength > 0 && matches[0]!.strength <= 2;
      });
      // 已核验的云端旧绑定继续兼容，不改写历史工作流。
      const legacy = KREA_LEGACY_LORAS.every(required => {
        const matches = loras.filter(entry => entry.file === required.file);
        return matches.length === 1 && matches[0]!.strength === required.strength;
      });
      if (!current && !legacy) reject();
    }
    for (const upstream of modelLinks(node)) visit(upstream, next, loras);
  }
  for (const [id, node] of Object.entries(graph)) {
    if (!usedAsModel.has(id) && modelLinks(node).length) visit(id, new Set(), []);
  }
}
