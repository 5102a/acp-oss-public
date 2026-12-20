import { createHash } from "node:crypto";
import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  ForgeAnnotateInput, ForgeAsset, ForgeCatalog, ForgeExtractInput, ForgeImportInput,
  ForgePlanInput, ForgeScanInput, ForgeSelectInput, PlatformError,
} from "@acp/contract";

export function forgeError(message: string): never {
  throw new PlatformError("VALIDATION_FAILED", message, "检查输入、素材版本及候选编号；本命令不执行模型生成。", 422);
}
export const fileHash = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function readForgeJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}
export function writeForgeJson(path: string, value: unknown): void {
  // Catalog revisions/receipts are separate files; never overwrite source data or an earlier decision.
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
}
function records(path: string): Record<string, any>[] {
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      const v = JSON.parse(line);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw Error("记录须为对象");
      return [v];
    } catch { return forgeError(`${path} 第 ${index + 1} 行不是有效 JSON 记录`); }
  });
}
function contained(root: string, child: string): string {
  const path = realpathSync(resolve(root, child));
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..\\`) || rel.startsWith("../"))
    forgeError("数据集图片路径越出 dataset_root");
  return path;
}
function imageFile(path: string): Pick<ForgeAsset, "path" | "sha256" | "size_bytes" | "mime_type"> {
  const actual = realpathSync(path), bytes = readFileSync(actual);
  let mime: ForgeAsset["mime_type"];
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) mime = "image/png";
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = "image/jpeg";
  else if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") mime = "image/webp";
  else return forgeError(`只接收 PNG/JPEG/WebP 图片：${actual}`);
  return { path: actual, sha256: createHash("sha256").update(bytes).digest("hex"), size_bytes: bytes.length, mime_type: mime };
}
const source = (path: string) => ({ path: realpathSync(path), sha256: fileHash(path) });
const startCatalog = (batch_id: string, criteria: Record<string, unknown>, sources: ForgeCatalog["sources"]): ForgeCatalog => ({
  schema: "asset-forge-catalog-v1", batch_id, revision: 1, created_at: new Date().toISOString(), criteria, sources, assets: [], selections: [],
});

export function scanForgeDataset(input: unknown): ForgeCatalog {
  const req = ForgeScanInput.parse(input), root = realpathSync(req.dataset_root);
  if (req.manual_only && !req.manual_labels_file) forgeError("人工保留筛选必须提供 manual_labels_file");
  const metadata = contained(root, req.metadata_file);
  const labels = new Map<string, Record<string, any>>();
  for (const row of req.manual_labels_file ? records(req.manual_labels_file) : []) {
    const key = String(row.source_id ?? row.id ?? "");
    if (!key || labels.has(key)) forgeError(`人工标签 source_id 缺失或重复：${key}`);
    labels.set(key, row);
  }
  const state = req.review_state_file ? readForgeJson(req.review_state_file) as { decisions?: Record<string, { decision?: string }> } : undefined;
  if (state && (!state.decisions || typeof state.decisions !== "object" || Array.isArray(state.decisions))) forgeError("审核快照缺少 decisions 对象");
  const catalog = startCatalog(req.batch_id, { ...req, dataset_root: root }, [metadata, req.manual_labels_file, req.review_state_file].filter((p): p is string => Boolean(p)).map(source));
  const seenSources = new Set<string>(), seenHashes = new Set<string>();
  const rows = records(metadata).sort((a, b) => (Number(b.preference_score) || 0) - (Number(a.preference_score) || 0));
  for (const row of rows) {
    const key = String(row.source_id ?? row.id ?? "");
    if (!key || seenSources.has(key)) forgeError(`数据集 source_id 缺失或重复：${key}`);
    seenSources.add(key);
    const label = labels.get(key);
    const manual = Boolean(label && ["human_manual", "human_manual_latest"].includes(label.label_origin) && label.decision === "keep");
    if (req.manual_only && !manual) continue;
    // A later explicit delete/hold wins over an older manual keep. Missing entries fail closed.
    if (state && state.decisions![key]?.decision !== "keep") continue;
    if (req.categories.length && !req.categories.includes(String(row.category_label ?? ""))) continue;
    if (req.source_ids.length && !req.source_ids.includes(key)) continue;
    const score = typeof row.preference_score === "number" && Number.isFinite(row.preference_score) ? row.preference_score : undefined;
    if (req.min_score !== undefined && (score === undefined || score < req.min_score)) continue;
    if (typeof row.image !== "string" || !row.image) forgeError(`记录 ${key} 缺少相对图片路径`);
    const file = imageFile(contained(root, row.image));
    if (row.sha256 && row.sha256 !== file.sha256) forgeError(`记录 ${key} 图片与数据集 SHA 不符`);
    if (seenHashes.has(file.sha256)) continue;
    seenHashes.add(file.sha256);
    catalog.assets.push(ForgeAsset.parse({
      candidate_id: `src-${key}`, kind: "person", name: `候选 ${key}`, ...file,
      source_id: key, dataset_id: String(row.id), score, manual_keep: manual,
      label_origin: label?.label_origin, category: row.category_label ?? "",
      provenance: { metadata_file: metadata, manual_labels_file: req.manual_labels_file ?? null,
        review_state_file: req.review_state_file ?? null, source_url: row.page_url ?? null,
        source_prompt: row.source_prompt ?? row.prompt ?? "", original_image: row.image },
    }));
    if (req.limit && catalog.assets.length >= req.limit) break;
  }
  return ForgeCatalog.parse(catalog);
}

export function importForgeAssets(input: unknown): ForgeCatalog {
  const req = ForgeImportInput.parse(input), catalog = startCatalog(req.batch_id, { source: "explicit-local-files" }, []);
  const hashes = new Set<string>();
  for (const row of req.assets) {
    const file = imageFile(row.path);
    if (hashes.has(file.sha256)) forgeError(`导入包含相同图片：${row.candidate_id}`);
    hashes.add(file.sha256);
    // Import does not let callers manufacture a manual label or model score.
    catalog.assets.push(ForgeAsset.parse({ ...row, ...file, manual_keep: false, provenance: { source: "local-import" } }));
  }
  return ForgeCatalog.parse(catalog);
}
export function verifyForgeCatalog(input: unknown): ForgeCatalog {
  const catalog = ForgeCatalog.parse(input);
  for (const a of catalog.assets) {
    const file = imageFile(a.path);
    if (file.sha256 !== a.sha256 || file.size_bytes !== a.size_bytes || file.mime_type !== a.mime_type)
      forgeError(`候选图片已改变：${a.candidate_id}`);
  }
  return catalog;
}
function checkRevision(catalog: ForgeCatalog, expected: number): void {
  if (catalog.revision !== expected) forgeError("候选目录版本已改变，请基于当前 revision 重新选择");
}
export function selectForgeAssets(inputCatalog: unknown, input: unknown): ForgeCatalog {
  const catalog = verifyForgeCatalog(inputCatalog), req = ForgeSelectInput.parse(input);
  checkRevision(catalog, req.expected_revision);
  const seen = new Set<string>(), assets = new Map(catalog.assets.map(a => [a.candidate_id, a]));
  for (const c of req.choices) {
    const asset = assets.get(c.candidate_id), key = `${c.candidate_id}:${c.aspect}`;
    if (!asset || seen.has(key)) forgeError("选择包含未知候选或重复的候选用途");
    seen.add(key);
    catalog.selections.push({ ...c, asset_sha256: asset.sha256, evidence_ref: req.evidence_ref, recorded_at: new Date().toISOString() });
  }
  catalog.revision++;
  return ForgeCatalog.parse(catalog);
}
export function annotateForgeAssets(inputCatalog: unknown, input: unknown): ForgeCatalog {
  const catalog = verifyForgeCatalog(inputCatalog), req = ForgeAnnotateInput.parse(input);
  checkRevision(catalog, req.expected_revision);
  const seen = new Set<string>();
  for (const { candidate_id, ...annotation } of req.annotations) {
    const asset = catalog.assets.find(a => a.candidate_id === candidate_id);
    if (!asset || seen.has(candidate_id)) forgeError("标注包含未知或重复候选");
    seen.add(candidate_id); Object.assign(asset, annotation);
  }
  catalog.revision++;
  return ForgeCatalog.parse(catalog);
}
export function selectedForgeAssets(catalog: ForgeCatalog, ids: string[]): ForgeAsset[] {
  if (new Set(ids).size !== ids.length) forgeError("候选编号重复");
  return ids.map(id => catalog.assets.find(a => a.candidate_id === id) ?? forgeError(`找不到候选 ${id}`));
}
const escapeHtml = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function extractForgeAssets(inputCatalog: unknown, input: unknown, outDir: string) {
  const catalog = verifyForgeCatalog(inputCatalog), req = ForgeExtractInput.parse(input);
  const assets = selectedForgeAssets(catalog, req.candidate_ids);
  const folder = resolve(outDir);
  if (existsSync(folder)) forgeError("提取目录已存在；使用新的目录，保留此前选版");
  mkdirSync(folder, { recursive: true });
  const outputs = assets.map((a, i) => {
    const ext = ({ "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" })[a.mime_type];
    const filename = `${String(i + 1).padStart(3, "0")}_${a.candidate_id.replace(/[^a-zA-Z0-9_-]/g, "_")}${ext}`;
    const path = join(folder, filename);
    copyFileSync(a.path, path, constants.COPYFILE_EXCL);
    if (fileHash(path) !== a.sha256) forgeError("复制后 SHA 不一致");
    return { ...a, original_path: a.path, path, filename };
  });
  const manifest = { schema: "asset-forge-extract-v1", batch_id: catalog.batch_id, catalog_revision: catalog.revision, assets: outputs };
  writeForgeJson(join(folder, "manifest.json"), manifest);
  const cards = outputs.map(a => `<article><a href="${encodeURIComponent(a.filename)}" target="_blank" rel="noopener"><img loading="lazy" src="${encodeURIComponent(a.filename)}" alt="${escapeHtml(a.name)}"></a><h2>${escapeHtml(a.name)}</h2><p>${escapeHtml(a.candidate_id)} · ${escapeHtml(a.style)} · ${escapeHtml(a.framing)}</p><p>${a.manual_keep ? "来源记录：人工保留" : "来源：本地素材"}${a.score === undefined ? "" : ` · 偏好模型分数 ${a.score.toFixed(4)}`}</p></article>`).join("\n");
  writeFileSync(join(folder, "gallery.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>选角与资产审阅</title><style>body{font-family:system-ui;background:#f4f1eb;color:#20242b;margin:24px}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}article{background:white;padding:12px;border-radius:12px}img{width:100%;height:480px;object-fit:contain}h2{font-size:18px}p{font-size:14px}</style><h1>${escapeHtml(catalog.batch_id)} · ${outputs.length} 个候选</h1><p>点击图片查看原图。选角记录不代表生成结果验收。</p><main>${cards}</main></html>`, { flag: "wx" });
  return { ...manifest, directory: folder, gallery: join(folder, "gallery.html"), manifest_file: join(folder, "manifest.json") };
}

function usable(catalog: ForgeCatalog, asset: ForgeAsset, aspect: string): boolean {
  const choices = catalog.selections.filter(s => s.candidate_id === asset.candidate_id);
  const overall = choices.filter(s => s.aspect === "candidate").at(-1);
  const specific = choices.filter(s => s.aspect === aspect).at(-1);
  if (overall?.decision === "exclude") return false;
  return (specific ?? overall)?.decision === "shortlist";
}
export function planForgeCombinations(inputCatalogs: unknown[], input: unknown) {
  const catalogs = inputCatalogs.map(verifyForgeCatalog), req = ForgePlanInput.parse(input);
  const map = new Map<string, { asset: ForgeAsset; catalog: ForgeCatalog }>();
  for (const catalog of catalogs) for (const asset of catalog.assets) {
    if (map.has(asset.candidate_id)) forgeError(`跨目录候选编号冲突：${asset.candidate_id}`);
    map.set(asset.candidate_id, { asset, catalog });
  }
  type Role = keyof typeof req.pools;
  const roles = Object.keys(req.pools) as Role[];
  for (const role of Object.keys(req.locks) as Role[]) if (!req.pools[role]) forgeError(`锁定项缺少候选池：${role}`);
  const pools = roles.map(role => {
    const ids = req.pools[role]!;
    if (!ids.length || new Set(ids).size !== ids.length) forgeError(`候选池为空或重复：${role}`);
    const lock = req.locks[role];
    if (lock && !ids.includes(lock)) forgeError(`锁定项不在候选池：${role}`);
    const candidates = (lock ? [lock] : ids).map(id => {
      const entry = map.get(id);
      if (!entry || entry.asset.kind !== role) forgeError(`候选用途不匹配：${role}/${id}`);
      if (req.require_shortlisted && !usable(entry.catalog, entry.asset, role === "person" ? "identity" : role))
        forgeError(`候选尚未为此用途选入：${id}/${role}`);
      return entry.asset;
    });
    return { role, candidates };
  });
  const size = pools.reduce((n, p) => n * p.candidates.length, 1);
  if (size > 100000) forgeError("组合空间超过 100000，请先缩小候选池或增加锁定项");
  const combinations: Array<{ recipe_id: string; bindings: Record<string, { candidate_id: string; sha256: string; path: string; material_id?: string }>; order: string }> = [];
  let incompatible = 0, excluded = 0;
  function visit(index: number, chosen: Array<{ role: Role; asset: ForgeAsset }>) {
    if (index < pools.length) {
      const pool = pools[index]!;
      for (const asset of pool.candidates) visit(index + 1, [...chosen, { role: pool.role, asset }]);
      return;
    }
    const tags = new Set([...req.context_tags, ...chosen.flatMap(c => c.asset.tags)]);
    if (chosen.some(c => c.asset.requires_tags.some(t => !tags.has(t)) || c.asset.excludes_tags.some(t => tags.has(t)))) { incompatible++; return; }
    const bindingPairs = chosen.map(c => [c.role, c.asset.candidate_id, c.asset.sha256]);
    const recipe_id = `recipe-${digest(bindingPairs).slice(0, 24)}`;
    if (req.excluded_recipe_ids.includes(recipe_id)) { excluded++; return; }
    combinations.push({ recipe_id, order: digest([req.seed, recipe_id]), bindings: Object.fromEntries(chosen.map(c => [c.role, {
      candidate_id: c.asset.candidate_id, sha256: c.asset.sha256, path: c.asset.path, ...(c.asset.material_id ? { material_id: c.asset.material_id } : {}),
    }])) });
  }
  visit(0, []);
  combinations.sort((a, b) => a.order.localeCompare(b.order));
  return { schema: "asset-forge-plan-v1", seed: req.seed, status: combinations.length >= req.count ? "ready" : "insufficient_compatible_combinations",
    requested: req.count, available: combinations.length, incompatible, excluded, generation_submitted: false,
    catalog_versions: catalogs.map(c => ({ batch_id: c.batch_id, revision: c.revision, snapshot_sha256: digest(c) })),
    recipes: combinations.slice(0, req.count).map(({ order: _order, ...recipe }) => recipe),
    handoff: { image_skill: "image-edit-forge", preserve_identity: true, reference_roles: { person: "identity", outfit: "clothing", hairstyle: "hair", accessory: "accessory", scene: "environment" }, visual_review_required: true },
  };
}
