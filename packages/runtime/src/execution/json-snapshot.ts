import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";

/** Match JSON's omitted object optionals and null array slots before hashing. */
export function jsonSnapshot<T>(value: T): T {
  const ancestors = new Set<object>();
  const visit = (item: unknown): void => {
    if (item === undefined || item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (typeof item !== "object" || (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) || ancestors.has(item)) {
      throw new PlatformError("VALIDATION_FAILED", "请求快照含不可持久化的JSON值", "只使用有限数值、文本、布尔值、数组和普通对象。", 422);
    }
    ancestors.add(item);
    for (const child of Object.values(item)) visit(child);
    ancestors.delete(item);
  };
  visit(value);
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new PlatformError("VALIDATION_FAILED", "请求快照不能为空", "提供完整JSON快照。", 422);
  return JSON.parse(encoded) as T;
}

// Preserve the previous digest algorithm only to prove a historical serialization defect.
export function legacyCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(legacyCanonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${legacyCanonical(item)}`).join(",")}}`;
  if (typeof value === "number" && !Number.isFinite(value)) throw new PlatformError("VALIDATION_FAILED", "请求快照含不可持久化的JSON值", "只使用有限数值、文本、布尔值、数组和普通对象。", 422);
  return JSON.stringify(value);
}

/** A value from JSON.parse already has JSON properties and array slots. Numeric overflow still needs validation. */
export function parsedSnapshotHash(value: unknown): string {
  if (value === undefined) throw new PlatformError("VALIDATION_FAILED", "请求快照不能为空", "提供完整JSON快照。", 422);
  return createHash("sha256").update(legacyCanonical(value)).digest("hex");
}

export const snapshotHash = (value: unknown): string => parsedSnapshotHash(jsonSnapshot(value));

/** Key-sorted JSON (keys compared with localeCompare('en'), arrays kept in order) and its SHA-256: the library document hash and the native
 *  Comfy YuE2 proofs depend on these exact bytes (moved unchanged from the deleted normal YuE2 collector, 2026-11-07). */
export const sha256Hex = (v: Uint8Array | string): string => createHash('sha256').update(v).digest('hex');
export function sortedKeyJson(v: unknown): string { const sort = (x: unknown): unknown => Array.isArray(x) ? x.map(sort) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([k, y]) => [k, sort(y)])) : x; return JSON.stringify(sort(v)); }
