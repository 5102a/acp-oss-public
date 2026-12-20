/**
 * Client of the full-MV page (docs/product-spec.md section 3, 6). Reads and the three MV pipeline decisions go through the SDK (`sdk.video`), the same typed client
 * the rest of the web uses; the song's MV confirmation (确认 MV / 不认可) has no SDK method by design, so it is one fetch.
 *
 * The write methods are called only from buttons the user clicks on the page. They are human-only decisions: the Runtime refuses them (HUMAN_ONLY) unless the request
 * carries the web credential, which the web dev server adds to every same-origin browser request of `/api` (apps/web/vite.config.ts). This file never reads or sends
 * that credential; a refusal is shown as HUMAN_ONLY_MESSAGE (mv-model.ts mvErrorText). Agents and the CLI must never call these methods.
 */
import type { AssetsApi } from "@acp/sdk/assets";
import type { VideoApi } from "@acp/sdk/video";
import { sdk } from "../../api.ts";
import type { SubtitleAppearance } from '@acp/contract/subtitle-styles';
import { MvPipelineView as MvPipelineViewSchema, MvSampleView as MvSampleViewSchema } from "@acp/contract/video";
import {
  aspectTagOf, clipSelectionBody, mvConfirmBody, sampleDecisionBody, storyboardConfirmBody,
  type MVAspectRatio, type MvClipSetView, type MvPipelineView, type MvProposalRef, type MvSampleView, type MvStoryboardView, type RejectFormState,
} from "./mv-model.ts";

type MvVideoApi = Pick<VideoApi, "mvPipeline" | "confirmMvStoryboard" | "confirmMvCast" | "confirmMvSample" | "confirmMvClipSelection">;
type MvAssetsApi = Pick<AssetsApi, "getSinger">;

/** A failed request, in the shape mvErrorText reads (the SDK's PlatformError has the same fields). */
export class MvApiError extends Error {
  readonly code: string;
  readonly fix: string;
  readonly httpStatus: number;
  constructor(message: string, httpStatus: number, code = "", fix = "") {
    super(message);
    this.name = "MvApiError";
    this.code = code;
    this.fix = fix;
    this.httpStatus = httpStatus;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export class MvClient {
  private readonly video: MvVideoApi;
  private readonly assets: MvAssetsApi;
  private readonly transport: typeof fetch;
  private readonly base: string;
  constructor(options: { video?: MvVideoApi; assets?: MvAssetsApi; transport?: typeof fetch; base?: string } = {}) {
    this.video = options.video ?? sdk.video;
    this.assets = options.assets ?? sdk.assets;
    this.transport = options.transport ?? ((...args) => fetch(...args));
    this.base = (options.base ?? "/api").replace(/\/$/, "");
  }

  /** Both aspects of the song with their seven stages and the records behind the decision cards. Read only. */
  pipeline(songId: string, signal?: AbortSignal): Promise<MvPipelineView> {
    if (!signal) return this.video.mvPipeline(songId);
    // The SDK method takes no abort signal; a polled read that must be cancellable (the wizard page) is the same GET, checked against the same contract schema.
    return this.json(`/songs/${encodeURIComponent(songId)}/mv`, undefined, signal).then(value => {
      const parsed = MvPipelineViewSchema.safeParse(value);
      if (!parsed.success) throw new MvApiError("Runtime 返回的内容和页面不匹配，请让 Agent 确认版本一致后刷新", 200, "SCHEMA_MISMATCH");
      return parsed.data;
    });
  }
  continue(songId: string, aspect: MVAspectRatio): Promise<unknown> {
    return this.json(`/songs/${encodeURIComponent(songId)}/mv/${aspectTagOf(aspect)}/continue`, {});
  }
  sample(songId: string, aspect: MVAspectRatio): Promise<MvSampleView> {
    return this.json(`/songs/${encodeURIComponent(songId)}/mv/${aspectTagOf(aspect)}/sample`).then(value => MvSampleViewSchema.parse(value));
  }
  applySubtitleStyle(songId: string, aspect: MVAspectRatio, styleId: string, sampleDigest: string, appearance: SubtitleAppearance = {}): Promise<unknown> {
    return this.json(`/songs/${encodeURIComponent(songId)}/mv/${aspectTagOf(aspect)}/subtitle-style`, { style_id: styleId, sample_digest: sampleDigest, ...appearance });
  }
  subtitleFonts(): Promise<{ fonts: Array<{ id: string; name: string }> }> { return this.json('/subtitle-styles/fonts') as Promise<{ fonts: Array<{ id: string; name: string }> }>; }
  subtitlePreviewUrl(styleId: string, appearance: SubtitleAppearance = {}): string { return `${this.base}/subtitle-styles/preview?${new URLSearchParams(Object.entries({ style_id: styleId, ...appearance }).map(([key, value]) => [key, String(value)]))}`; }
  subtitlePositionPreviewUrl(styleId: string, aspect: MVAspectRatio, text: string, appearance: SubtitleAppearance = {}, format: 'png' | 'mp4' = 'png'): string {
    const { position_x: _x, position_y: _y, ...visual } = appearance;
    return `${this.base}/subtitle-styles/position-preview?${new URLSearchParams(Object.entries({ style_id: styleId, aspect: aspectTagOf(aspect), text, ...(format === 'mp4' ? { ...appearance, format } : visual) }).map(([key, value]) => [key, String(value)]))}`;
  }

  /** The matched singer's cover (the singer library's cover material id); null when it cannot be read: the storyboard card then shows the name only. */
  async singerCover(subjectId: string): Promise<string | null> {
    try { return (await this.assets.getSinger(subjectId)).cover_material_id; } catch { return null; }
  }

  /** User button only: 确认分镜 (the storyboard and cost estimate the user saw). */
  confirmStoryboard(songId: string, aspect: MVAspectRatio, storyboard: MvStoryboardView, review?: import("@acp/contract/video").MvPreflightReview): Promise<unknown> {
    return this.video.confirmMvStoryboard(songId, aspectTagOf(aspect), { ...storyboardConfirmBody(storyboard), ...(review ? { review } : {}) });
  }
  confirmCast(songId: string, aspect: MVAspectRatio, storyboard: MvStoryboardView): Promise<unknown> {
    return this.video.confirmMvCast(songId, aspectTagOf(aspect), { plan_digest: storyboard.plan_digest });
  }

  /** User button only: 确认样片 (approve) / 不认可样片 (reject, naming shots). */
  decideSample(songId: string, aspect: MVAspectRatio, sample: MvSampleView, decision: "approve" | "reject", form?: RejectFormState, knownShots: readonly string[] = []): Promise<unknown> {
    return this.video.confirmMvSample(songId, aspectTagOf(aspect), sampleDecisionBody(decision, sample, form, knownShots));
  }

  /** User button only: 确认 MV (approve) / 不认可 (reject, naming shots). The body is rebuilt from the MV bytes, the digest and the reject detail: no actor can travel with it. */
  async decideMv(songId: string, versionId: string, proposal: MvProposalRef, decision: "approve" | "reject", form?: RejectFormState, knownShots: readonly string[] = []): Promise<unknown> {
    return this.json(`/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/mv-confirmations`, mvConfirmBody(decision, proposal, form, knownShots));
  }

  /** User button only: 勾选短视频 (the ticked clips; none ticked = no short videos). */
  selectClips(songId: string, aspect: MVAspectRatio, set: MvClipSetView, selected: readonly string[]): Promise<unknown> {
    return this.video.confirmMvClipSelection(songId, aspectTagOf(aspect), clipSelectionBody(set, selected));
  }

  private async json(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await this.transport(`${this.base}${path}`, body === undefined ? { method: "GET", ...(signal ? { signal } : {}) } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    } catch (failure) {
      if (signal?.aborted) throw failure;
      throw new MvApiError("无法连接 Runtime，请确认本机服务已启动后再试", 0);
    }
    const raw = await response.text();
    let value: unknown = null;
    if (raw) { try { value = JSON.parse(raw); } catch { value = raw; } }
    if (!response.ok) {
      const envelope = isRecord(value) ? value : {};
      throw new MvApiError(typeof envelope.message === "string" ? envelope.message : typeof value === "string" ? value : "", response.status,
        typeof envelope.code === "string" ? envelope.code : "", typeof envelope.fix === "string" ? envelope.fix : "");
    }
    return value;
  }
}

export const defaultMvClient = new MvClient();
