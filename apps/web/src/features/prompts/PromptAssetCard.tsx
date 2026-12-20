import React from "react";
import type { PromptAsset } from "@acp/contract/assets";
import { ContentCard } from "../../design-system/index.ts";
const labels = { image: "图片", video: "视频", music: "音乐" };
export function PromptAssetCard({ asset, retention, actions }: {
  asset: Pick<PromptAsset, "name" | "media_type" | "model" | "prompt">;
  retention: React.ReactNode;
  actions: React.ReactNode;
}): JSX.Element {
  return <ContentCard title={asset.name} summary={<p className={asset.prompt.length <= 120 ? "pg-prompt-summary is-brief" : "pg-prompt-summary"}>{asset.prompt}</p>}
    badges={<span>{labels[asset.media_type]} · {asset.model}</span>} metadata={<span className="ds-hint">{retention}</span>} actions={actions} />;
}
