import React from "react";
import { mediaInfoParts, type MediaInfoDisplayInput } from "@acp/contract/media-info";
import { cx } from "./cx.ts";

export interface MediaInfoLineProps extends Omit<React.HTMLAttributes<HTMLParagraphElement>, "style" | "children"> {
  /** What to show; the shape of the Runtime's media info (or only the size, for a page that measured the media itself). */
  info?: (MediaInfoDisplayInput & { material_id?: string }) | null;
  /** `full`: size, aspect, model and site. `compact`: size and aspect only (library and catalog cards, where a model would crowd the card). */
  variant?: "full" | "compact";
  /** Reading the info: keeps the line's height so the layout does not jump when it arrives. */
  loading?: boolean;
  /** A short sentence shown instead of the info (for example the info could not be read). */
  message?: string;
}

/**
 * The one-line "what is this image or video" label of a generated media preview: "1080×1920 · 9:16 · Krea 2" with the site as small text, a video adds
 * "· 5.0 秒 · 24 fps". Display only: it sends no request (MediaInfoBadge in `src/` reads the Runtime and renders this). Wraps instead of overflowing; hover
 * shows the exact pixels, the real ratio behind a nearby standard frame, megapixels, the full workflow title and the material id.
 */
export function MediaInfoLine({ info, variant = "full", loading = false, message, className, title, ...rest }: MediaInfoLineProps): JSX.Element {
  if (loading) return <p {...rest} className={cx("ds-media-info", "is-loading", className)} role="status" aria-busy="true"><span className="ds-media-info-size">&nbsp;</span><span className="ds-sr-only">正在读取媒体信息</span></p>;
  if (message !== undefined || !info) return <p {...rest} className={cx("ds-media-info", "is-muted", className)}><span>{message ?? ""}</span></p>;
  // A compact line (library and catalog cards) says nothing about the model, hover text included.
  const parts = mediaInfoParts(variant === "compact" ? { ...info, model: null } : info);
  const failed = parts.dimensions === null && info.probe === "failed";
  const hover = [parts.title, info.material_id ? `素材 ${info.material_id}` : ""].filter(Boolean).join("\n");
  return (
    <p {...rest} className={cx("ds-media-info", `is-${variant}`, failed && "is-fail", parts.dimensions === null && !failed && "is-muted", className)} title={title ?? (hover || undefined)}
      data-probe={info.probe ?? "ready"}>
      {parts.dimensions !== null
        ? <span className="ds-media-info-size">{parts.dimensions}{parts.notice && <span className="ds-media-info-note">（{parts.notice}）</span>}</span>
        : parts.notice && <span className="ds-media-info-size">{parts.notice}</span>}
      {parts.aspect && <span className="ds-media-info-aspect">{parts.aspect}</span>}
      {variant === "full" && parts.model && <span className={cx("ds-media-info-model", parts.model_missing && "is-missing")}>{parts.model}{parts.site && <span className="ds-media-info-site">{parts.site}</span>}</span>}
      {variant === "full" && parts.duration && <span className="ds-media-info-duration">{parts.duration}</span>}
      {variant === "full" && parts.fps && <span className="ds-media-info-fps">{parts.fps}</span>}
    </p>
  );
}
