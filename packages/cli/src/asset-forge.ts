import { machineConfig } from './machine-config.ts';
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { ZodError } from "zod";
import { ForgeRegisterInput, ForgeCatalog } from "@acp/contract/assets";
import { PlatformError } from "@acp/contract";
import type { HttpCreativePlatformApi } from "@acp/sdk/client";
import {
  annotateForgeAssets, extractForgeAssets, forgeError, importForgeAssets, planForgeCombinations,
  readForgeJson, scanForgeDataset, selectedForgeAssets, selectForgeAssets, verifyForgeCatalog, writeForgeJson,
} from "@acp/runtime/asset-forge";

type RegistrationApi = Pick<HttpCreativePlatformApi, "registerMaterial" | "getMaterialV2" | "assets">;
type Flags = Record<string, string | boolean>;
function flag(flags: Flags, name: string): string {
  const value = flags[name];
  if (typeof value !== "string" || !value.trim()) return forgeError(`需要 --${name}`);
  return value;
}

export async function registerForgeAssets(catalogInput: unknown, input: unknown, api: RegistrationApi, receiptDir: string, endpoint: string) {
  const catalog = verifyForgeCatalog(catalogInput), req = ForgeRegisterInput.parse(input);
  const assets = selectedForgeAssets(catalog, req.candidate_ids);
  const folder = resolve(receiptDir); mkdirSync(folder, { recursive: true });
  // Persist an intent before every remote mutation. Unknown outcomes must be reconciled, never resent.
  const scope = new URL(endpoint); const target = scope.origin + scope.pathname;
  const scopeFile = join(folder, "scope.json");
  const fingerprint = createHash("sha256").update(JSON.stringify({ target, batch_id: catalog.batch_id, assets: assets.map(a => [a.candidate_id, a.sha256]), subject: req.subject ?? null })).digest("hex");
  if (existsSync(scopeFile)) {
    if ((readForgeJson(scopeFile) as { fingerprint: string }).fingerprint !== fingerprint) forgeError("登记回执目录属于其他批次、素材或目标服务");
  } else writeForgeJson(scopeFile, { fingerprint, target, batch_id: catalog.batch_id });
  if (req.subject) {
    const refs = selectedForgeAssets(catalog, req.subject.person_candidate_ids);
    if (refs.some(a => a.kind !== "person" || !req.candidate_ids.includes(a.candidate_id))) forgeError("主体只能引用本次登记的 person 素材");
  }
  const materialIds = new Map<string, string>();
  for (const [index, asset] of assets.entries()) {
    const key = `material-${index}`, intent = join(folder, `${key}.intent.json`), receipt = join(folder, `${key}.result.json`);
    if (existsSync(receipt)) {
      const saved = readForgeJson(receipt) as { material_id: string; sha256: string };
      const live = await api.getMaterialV2(saved.material_id);
      if (saved.sha256 !== asset.sha256 || live.sha256 !== asset.sha256 || live.project_id !== null) forgeError("登记回执与服务端素材不一致");
      materialIds.set(asset.candidate_id, saved.material_id); continue;
    }
    if (existsSync(intent)) forgeError(`素材登记结果未知：${asset.candidate_id}；先查服务端结果，不自动重发`);
    const bytes = readFileSync(asset.path);
    if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) forgeError("登记前图片字节已改变");
    writeForgeJson(intent, { candidate_id: asset.candidate_id, sha256: asset.sha256, target });
    const result = await api.registerMaterial({ type_id: "image", mime_type: asset.mime_type,
      bytes_base64: bytes.toString("base64"), retention_class: "durable", project_id: null,
      metadata_json: { name: asset.name, source: "asset-forge", asset_forge: { batch_id: catalog.batch_id,
        candidate_id: asset.candidate_id, kind: asset.kind, style: asset.style, score: asset.score,
        provenance: asset.provenance, source_sha256: asset.sha256, catalog_revision: catalog.revision } } });
    if (result.sha256 !== asset.sha256) forgeError("服务端素材 SHA 与原图不同");
    writeForgeJson(receipt, { material_id: result.material_id, sha256: result.sha256 });
    materialIds.set(asset.candidate_id, result.material_id);
  }
  let subject: { subject_id: string; version: number } | undefined;
  if (req.subject) {
    const intent = join(folder, "subject.intent.json"), receipt = join(folder, "subject.result.json");
    const ids = req.subject.person_candidate_ids.map(id => materialIds.get(id)!);
    if (existsSync(receipt)) {
      const saved = readForgeJson(receipt) as { subject_id: string; version: number };
      const live = await api.assets.getSubject(saved.subject_id);
      if (live.version !== saved.version || live.material_ids.length !== ids.length || ids.some(id => !live.material_ids.includes(id))) forgeError("已登记主体版本已变化");
      subject = saved;
    } else {
      if (existsSync(intent)) forgeError("主体登记结果未知；先查服务端结果，不自动重发");
      writeForgeJson(intent, { name: req.subject.name, material_ids: ids });
      const result = await api.assets.createSubject({ name: req.subject.name, kind: "person", description: req.subject.description,
        cover_material_id: ids[0]!, material_ids: ids, traits: [], voice_material_id: null });
      subject = { subject_id: result.subject_id, version: result.version };
      writeForgeJson(receipt, subject);
    }
  }
  const updated = ForgeCatalog.parse({ ...catalog, revision: catalog.revision + 1,
    assets: catalog.assets.map(a => ({ ...a, ...(materialIds.has(a.candidate_id) ? { material_id: materialIds.get(a.candidate_id) } : {}) })) });
  return { catalog: updated, subject, receipt_dir: folder, generation_submitted: false, production_approved: false };
}

async function runAssetForgeCommand(sub: string | undefined, body: unknown, flags: Flags, api: RegistrationApi, endpoint: string): Promise<unknown> {
  const known = ["scan", "import", "annotate", "select", "verify", "extract", "contact", "plan", "register"];
  if (!sub || !known.includes(sub)) return forgeError(`asset-forge 支持 ${known.join("|")}`);
  const catalog = () => readForgeJson(flag(flags, "catalog"));
  let result: unknown;
  if (["scan", "import", "annotate", "select", "plan", "register"].includes(sub)) {
    const out = flag(flags, "out");
    if (existsSync(out)) forgeError("--out 已存在；请为新修订指定新文件");
  }
  if (sub === "scan") result = scanForgeDataset(body);
  else if (sub === "import") result = importForgeAssets(body);
  else if (sub === "annotate") result = annotateForgeAssets(catalog(), body);
  else if (sub === "select") result = selectForgeAssets(catalog(), body);
  else if (sub === "verify") {
    const checked = verifyForgeCatalog(catalog());
    return { valid: true, batch_id: checked.batch_id, revision: checked.revision, assets: checked.assets.length, visual_reviewed: false };
  } else if (sub === "extract") {
    const exported = extractForgeAssets(catalog(), body, flag(flags, "out"));
    return { count: exported.assets.length, directory: exported.directory, gallery: exported.gallery, manifest_file: exported.manifest_file };
  }
  else if (sub === "contact") {
    const python = typeof flags.python === "string" ? flags.python : machineConfig().python;
    const processResult = spawnSync(python, ["-X", "utf8", fileURLToPath(new URL("./assets/asset-forge-contact.py", import.meta.url)), "--manifest", flag(flags, "manifest"), "--out-dir", flag(flags, "out")], { encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 });
    if (processResult.error || processResult.status !== 0) throw new PlatformError("VALIDATION_FAILED", "联系表生成失败", String(processResult.error ?? processResult.stderr).slice(0, 2000), 422);
    return JSON.parse(processResult.stdout);
  } else if (sub === "plan") {
    const list = (body as { catalogs?: unknown }).catalogs;
    if (!Array.isArray(list) || !list.length || list.some(p => typeof p !== "string")) forgeError("plan 输入需要 catalogs 文件路径列表");
    const { catalogs: _catalogs, ...request } = body as Record<string, unknown>;
    result = planForgeCombinations(list.map(p => readForgeJson(p as string)), request);
  } else if (sub === "register") {
    const registered = await registerForgeAssets(catalog(), body, api, flag(flags, "receipt-dir"), endpoint);
    writeForgeJson(flag(flags, "out"), registered.catalog);
    return { ...registered, catalog: undefined, catalog_file: resolve(flag(flags, "out")) };
  }
  writeForgeJson(flag(flags, "out"), result);
  if (sub === "plan") return { ...result as object, out_file: resolve(flag(flags, "out")) };
  const c = result as ForgeCatalog;
  return { catalog_file: resolve(flag(flags, "out")), batch_id: c.batch_id, revision: c.revision, assets: c.assets.length, selections: c.selections.length };
}

export async function runAssetForgeCLI(...args: Parameters<typeof runAssetForgeCommand>): Promise<unknown> {
  try { return await runAssetForgeCommand(...args); }
  catch (error) {
    if (error instanceof ZodError) forgeError(error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "));
    const code = (error as NodeJS.ErrnoException).code;
    if (["ENOENT", "EEXIST", "ENOTDIR"].includes(code ?? "")) forgeError(String((error as Error).message));
    throw error;
  }
}
