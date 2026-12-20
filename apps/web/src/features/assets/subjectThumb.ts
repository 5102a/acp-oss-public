import { api, type SubjectView } from "../../api.ts";
import { resolveAssetUrl, type MaterialThumbSource } from "../../materialThumb.ts";
import type { PreviewItem } from "../../ImagePreview.tsx";

/**
 * 模块级缓存：Map<subjectId, { items: MaterialThumbSource[]; expiresAt: number }>
 * 60 秒 TTL
 */
interface CacheEntry {
  items: MaterialThumbSource[];
  subject?: SubjectView;
  expiresAt: number;
}

const subjectImageSetCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 60_000;
let pendingSubjectsFetch: Promise<{ subjects: SubjectView[] }> | null = null;

/**
 * 刷新/获取全部 subjects 列表（60s 模块级单飞缓存）
 */
async function getSubjectsList(): Promise<SubjectView[]> {
  if (!pendingSubjectsFetch) {
    pendingSubjectsFetch = api.assets.listSubjects().finally(() => {
      setTimeout(() => {
        pendingSubjectsFetch = null;
      }, 5_000);
    });
  }
  const res = await pendingSubjectsFetch;
  return Array.isArray(res?.subjects) ? res.subjects : [];
}

/**
 * 从 Subject 对象中解析去重的 MaterialThumbSource 列表。
 * 包含：
 * 1. cover_material_id
 * 2. reference_images（每项 {material_id, role}，MaterialRefSchema / 扩展对象）
 * 3. material_ids (列表中的素材 ID)
 */
export function extractSubjectThumbSources(subject: SubjectView | Record<string, unknown>): MaterialThumbSource[] {
  const result: MaterialThumbSource[] = [];
  const seenIds = new Set<string>();

  const addId = (id: unknown, role?: string) => {
    if (typeof id === "string" && id.trim().length > 0) {
      const cleanId = id.trim();
      if (!seenIds.has(cleanId)) {
        seenIds.add(cleanId);
        result.push({
          material_id: cleanId,
          role: role || "reference",
          kind: "image",
        });
      }
    }
  };

  // 1. cover_material_id
  if (subject && typeof (subject as any).cover_material_id === "string") {
    addId((subject as any).cover_material_id, "cover");
  }

  // 2. reference_images (每项 { material_id, role, url } 或 string)
  const refImages = (subject as any).reference_images;
  if (Array.isArray(refImages)) {
    for (const ref of refImages) {
      if (typeof ref === "string") {
        addId(ref);
      } else if (ref && typeof ref === "object") {
        const matId = ref.material_id || ref.id || ref.url;
        if (typeof matId === "string") {
          addId(matId, ref.role);
        }
      }
    }
  }

  // 3. material_ids (string[])
  const materialIds = (subject as any).material_ids;
  if (Array.isArray(materialIds)) {
    for (const id of materialIds) {
      addId(id);
    }
  }

  return result;
}

/**
 * resolveSubjectImageSet(subjectId): Promise<MaterialThumbSource[]>
 *
 * GET /api/subjects 按 id 找 reference_images，模块级 Map 缓存 60s；
 * 返回去重后的 MaterialThumbSource 数组（material_id 原样透传，交由灯箱/resolveMaterialThumb 解析）。
 */
export async function resolveSubjectImageSet(
  subjectId: string | undefined | null
): Promise<MaterialThumbSource[]> {
  if (!subjectId || typeof subjectId !== "string") {
    return [];
  }

  const cleanId = subjectId.trim();
  if (!cleanId) return [];

  const now = Date.now();
  const cached = subjectImageSetCache.get(cleanId);
  if (cached && cached.expiresAt > now) {
    return cached.items;
  }

  try {
    const subjects = await getSubjectsList();
    const found = subjects.find((s) => s.subject_id === cleanId);
    if (!found) {
      subjectImageSetCache.set(cleanId, {
        items: [],
        expiresAt: now + 10_000,
      });
      return [];
    }

    const items = extractSubjectThumbSources(found);
    subjectImageSetCache.set(cleanId, {
      items,
      subject: found,
      expiresAt: now + CACHE_TTL_MS,
    });
    return items;
  } catch (err) {
    console.warn(`[subjectThumb] Failed to resolve image set for subject ${cleanId}:`, err);
    return cached ? cached.items : [];
  }
}

/**
 * 获取主体元数据（含 name / role / kind 等信息）并提供给 PreviewItem caption 组装
 */
export async function resolveSubjectMeta(
  subjectId: string | undefined | null
): Promise<SubjectView | undefined> {
  if (!subjectId) return undefined;
  const cleanId = subjectId.trim();
  const cached = subjectImageSetCache.get(cleanId);
  if (cached?.subject && cached.expiresAt > Date.now()) {
    return cached.subject;
  }
  try {
    const subjects = await getSubjectsList();
    const found = subjects.find((s) => s.subject_id === cleanId);
    if (found) {
      const items = extractSubjectThumbSources(found);
      subjectImageSetCache.set(cleanId, {
        items,
        subject: found,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
    }
    return found;
  } catch {
    return undefined;
  }
}

/**
 * 将主体的全部参考图集解析为 PreviewItem[] 供 ImagePreview 使用
 * caption 格式为：主体名 (角色名/标签) - 序号/总数
 */
export async function resolveSubjectPreviewItems(
  subjectId: string | undefined | null,
  fallbackLabel?: string
): Promise<PreviewItem[]> {
  if (!subjectId) return [];
  const sources = await resolveSubjectImageSet(subjectId);
  if (!sources || sources.length === 0) return [];

  const meta = await resolveSubjectMeta(subjectId);
  const subjectName = meta?.name || fallbackLabel || subjectId;
  const kindZh = meta?.kind === "person" ? "人物角色" : meta?.kind === "animal" ? "动物" : meta?.kind === "object" ? "物品道具" : "";

  const items: PreviewItem[] = [];
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    const url = resolveAssetUrl(src);
    if (!url) continue;

    const role = typeof src === "object" && src !== null ? (src as any).role : undefined;
    const roleTag = role === "cover" ? "封面图" : role ? `参考: ${role}` : "参考图";
    const caption = `${subjectName}${kindZh ? ` [${kindZh}]` : ""} · ${roleTag} (${i + 1}/${sources.length})`;

    items.push({
      url,
      kind: "image",
      caption,
    });
  }

  return items;
}
