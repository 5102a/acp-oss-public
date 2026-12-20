import { VideoEditAction } from "../timeline/VideoEditAction.tsx";
import React, { useState } from "react";
import type { DramaWizardOutput } from "@acp/contract/sop";
import { materialDownloadUrl, materialPosterUrl } from "../../api.ts";
import { AudioPlayer, Button, Loading, MediaFrame, VideoPlayer } from "../../design-system/index.ts";
import { MediaInfoBadge } from "../../MediaInfoBadge.tsx";
import type { PreviewItem } from "../../ImagePreview.tsx";
import { LazySuspense } from "../../lazy-recovery.tsx";

const ImagePreview = React.lazy(() => import("../../ImagePreview.tsx").then(module => ({ default: module.ImagePreview })));

export type OutputKind = "image" | "video" | "audio" | "text" | "other";
export function outputKind(mime: string | null): OutputKind {
  const value = (mime ?? "").toLowerCase();
  if (value.startsWith("image/")) return "image";
  if (value.startsWith("video/")) return "video";
  if (value.startsWith("audio/")) return "audio";
  if (value.startsWith("text/") || value.includes("json") || value.includes("markdown")) return "text";
  return "other";
}
/** The outputs of a step that are pictures/videos/audio/files, by kind, in the order the Runtime listed them. */
export const outputsOfKind = (outputs: readonly DramaWizardOutput[], kind: OutputKind): DramaWizardOutput[] => outputs.filter(output => outputKind(output.mime) === kind);

export interface WizardMaterialProps {
  /** The material; `kind` (from the Runtime's media rows) wins over the MIME type. */
  output: { material_id: string; mime?: string | null; kind?: OutputKind };
  /** The caption: 「段 2 · 追到码头」, 「林汐」 … */
  label: string;
  /** Pictures of one set, so 看大图 pages through them. */
  gallery?: PreviewItem[];
  compact?: boolean;
  /** An asset or library card, where the size/aspect line alone is enough; every other generated preview shows the model too (apps/web/AGENTS.md). */
  assetCard?: boolean;
  /** The picture frame: portrait assets of a cast are square, the storyboard and the shots follow the episode (9:16 by default). */
  ratio?: "square" | "wide" | "tall";
}

/**
 * One generated artefact of a step: a picture in a print frame, a video in a film frame, a sound with its player, any other file as a link. Every picture and video
 * carries the size/aspect/model line (apps/web/AGENTS.md); nothing is generated or changed here.
 */
export function WizardMaterial({ output, label, gallery, compact, assetCard, ratio = "tall" }: WizardMaterialProps): JSX.Element {
  const kind = output.kind ?? outputKind(output.mime ?? null), url = materialDownloadUrl(output.material_id);
  const [opened, setOpened] = useState(false);
  const index = Math.max(0, gallery?.findIndex(item => item.url === url) ?? 0);
  return <figure className={compact ? "sw-material is-compact" : "sw-material"} data-kind={kind}>
    {kind === "image" && <MediaFrame variant="print" ratio={ratio}><img src={url} alt={label} loading="lazy" /></MediaFrame>}
    {kind === "video" && <MediaFrame variant="film" ratio={ratio}><VideoPlayer src={url} poster={materialPosterUrl(output.material_id)} preload="none" aria-label={label} /></MediaFrame>}
    {kind === "audio" && <AudioPlayer src={url} preload="none" aria-label={label} />}
    {kind === "video" && <VideoEditAction key={output.material_id} materialId={output.material_id} label={label} />}
    {(kind === "image" || kind === "video") && <MediaInfoBadge materialId={output.material_id} kind={kind} variant={assetCard ? "compact" : "full"} />}
    <figcaption className="sw-material-caption">
      <span className="sw-material-label">{label}</span>
      {kind === "image" && <Button size="sm" variant="quiet" icon="expand" onClick={() => setOpened(true)}>看大图</Button>}
      {(kind === "text" || kind === "other") && <a className="ds-btn is-quiet is-sm" href={url} target="_blank" rel="noreferrer">查看文件 ↗</a>}
    </figcaption>
    {opened && kind === "image" && <LazySuspense fallback={<Loading label="正在打开预览…" />}><ImagePreview items={gallery?.length ? gallery : [{ url, kind: "image", caption: label }]} index={index} onClose={() => setOpened(false)} /></LazySuspense>}
  </figure>;
}

export const previewItemOf = (output: Pick<DramaWizardOutput, "material_id">, caption: string): PreviewItem => ({ url: materialDownloadUrl(output.material_id), kind: "image", caption });
