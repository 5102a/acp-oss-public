/**
 * Client of the user's per-shot storyboard edits (docs/product-spec.md 3.3, 11.3): the lip-sync toggle and a note per shot, saved on the Runtime so the agent replans the
 * storyboard from them. `GET /songs/:song/mv/:aspect/storyboard-edits` is a read (404 = no edits); the PUT is a HUMAN-ONLY decision: the Runtime refuses it unless the
 * request carries the web credential, which the web dev/preview server adds to same-origin browser requests of `/api` (apps/web/vite.config.ts). This file never reads
 * or sends that credential, and agents and the CLI must never call putMvStoryboardEdits; a refusal reads as HUMAN_ONLY_MESSAGE (mv-model.ts mvErrorText).
 *
 * The routes have no SDK method in this branch's SDK, so this follows the one-fetch pattern of features/mv/mv-client.ts (same base URL handling, same error shape) and checks
 * the answer with the contract's schema.
 */
import { MvStoryboardEdits, PutMvStoryboardEditsInput, type MvAspectTag } from "@acp/contract/video";
import { MvApiError } from "../../mv/mv-client.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const aspectTagOf = (aspect: MvAspectTag | "9:16" | "16:9"): MvAspectTag => aspect === "9:16" ? "9x16" : aspect === "16:9" ? "16x9" : aspect;
const editsPath = (songId: string, aspect: MvAspectTag): string => `/songs/${encodeURIComponent(songId)}/mv/${aspect}/storyboard-edits`;

export interface MvEditsTransport { transport?: typeof fetch; base?: string }

async function call(options: MvEditsTransport, path: string, init: RequestInit, signal?: AbortSignal): Promise<{ status: number; value: unknown }> {
  const send = options.transport ?? ((...args: Parameters<typeof fetch>) => fetch(...args)), base = (options.base ?? "/api").replace(/\/$/, "");
  let response: Response;
  try {
    response = await send(`${base}${path}`, { ...init, ...(signal ? { signal } : {}) });
  } catch (failure) {
    if (signal?.aborted) throw failure;
    throw new MvApiError("无法连接 Runtime，请确认本机服务已启动后再试", 0);
  }
  const raw = await response.text();
  let value: unknown = null;
  if (raw) { try { value = JSON.parse(raw); } catch { value = raw; } }
  if (!response.ok && response.status !== 404) {
    const envelope = isRecord(value) ? (isRecord(value.error) ? value.error : value) : {};
    throw new MvApiError(typeof envelope.message === "string" ? envelope.message : typeof value === "string" ? value : "", response.status,
      typeof envelope.code === "string" ? envelope.code : "", typeof envelope.fix === "string" ? envelope.fix : "");
  }
  return { status: response.status, value };
}
function parseEdits(value: unknown, status: number): MvStoryboardEdits {
  const parsed = MvStoryboardEdits.safeParse(value);
  if (!parsed.success) throw new MvApiError("Runtime 返回的内容和这个页面的版本对不上：刷新页面，或把网页服务和 Runtime 更新到同一版本", status, "SCHEMA_MISMATCH");
  return parsed.data;
}

/** The user's saved edits of the aspect's newest storyboard; null when there are none (404). Read only. */
export async function getMvStoryboardEdits(songId: string, aspectTag: MvAspectTag | "9:16" | "16:9", options: MvEditsTransport = {}, signal?: AbortSignal): Promise<MvStoryboardEdits | null> {
  const { status, value } = await call(options, editsPath(songId, aspectTagOf(aspectTag)), { method: "GET" }, signal);
  return status === 404 ? null : parseEdits(value, status);
}

/**
 * User button only: 「保存修改，交给 Agent 重排」. The body is checked against the contract before it leaves; the answer is the stored edits (status pending,
 * with the warnings of the storyboard under these edits).
 */
export async function putMvStoryboardEdits(songId: string, aspectTag: MvAspectTag | "9:16" | "16:9", input: PutMvStoryboardEditsInput, options: MvEditsTransport = {}): Promise<MvStoryboardEdits> {
  const body = PutMvStoryboardEditsInput.parse(input);
  const { status, value } = await call(options, editsPath(songId, aspectTagOf(aspectTag)), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return parseEdits(value, status);
}
