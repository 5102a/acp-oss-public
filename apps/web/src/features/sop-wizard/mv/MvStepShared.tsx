import { mvEditingTracks } from "../../timeline/timeline-adapters.ts";
import { VideoEditAction } from "../../timeline/VideoEditAction.tsx";
import React from "react";
import type { MvAspectView, MvStoryboardView } from "@acp/contract/video";
import type { MvPreparation } from "@acp/contract/autopilot";
import { HumanOnly } from "../../../design-system/index.ts";
import { CommandDisclosure } from "../CommandDisclosure.tsx";
import { VideoPlayer } from "../../../design-system/MediaPlayer.tsx";
import { MediaInfoBadge } from "../../../MediaInfoBadge.tsx";
import { materialDownloadUrl } from "../../../api.ts";
import type { MvClient } from "../../mv/mv-client.ts";
import "../../mv/mv-panel.css";
import "./mv-wizard.css";

/** What every MV step body gets (web-split.md) plus the optional extras; the page passes the same four required fields to all of them. */
export interface MvStepProps {
  preparation?: MvPreparation;
  aspect: MvAspectView;
  storyboard: MvStoryboardView | null;
  songId: string;
  /** Called after one of the user's decisions was recorded: the page reloads the run at once. */
  onChanged: () => void;
  /** Added: the shared client (a test seam; the page uses the default one). */
  client?: MvClient;
  /** Added: a read-only look at a finished step: the bodies show what was decided and offer no decision button. */
  readOnly?: boolean;
  /** A blocked current step may reopen the prior sample's rejection form while ordinary edits stay read-only. */
  allowRework?: boolean;
  /** Added: the song's finalized version the MV confirmation posts to (the Runtime's own request wins when it names one). */
  versionId?: string | null;
  /** Added: the clock the relative times read from (tests pin it). */
  now?: number;
}

/** The hand-over line for the agent: the copyable command and the sentence that says when to use it, collapsed under 「给 Agent 的命令」 (apps/web/AGENTS.md). */
export function AgentCommand({ command, lead = "需要 Agent 接手时，把这行发给它：" }: { command: string | null; lead?: string }): JSX.Element | null {
  return <CommandDisclosure command={command} lead={lead} />;
}

/** 「只供你本人」 next to the human-only buttons of a card the old decision cards render without their own lock. */
export function LockedNote({ children }: { children: React.ReactNode }): JSX.Element {
  return <p className="mvw-locked"><HumanOnly /><span className="mvw-hint">{children}</span></p>;
}

/** A generated video with its real size, aspect and model under it (apps/web/AGENTS.md: every generated preview carries the badge). */
export function MvMedia({ materialId, label, className, storyboard }: { materialId: string; label: string; className?: string; storyboard?: MvStoryboardView | null }): JSX.Element {
  return <div className={className ?? "mvw-media"}>
    <VideoPlayer key={materialId} className="mv-video" preload="metadata" aria-label={label} src={materialDownloadUrl(materialId)} />
    <MediaInfoBadge materialId={materialId} kind="video" />
    <VideoEditAction key={materialId} materialId={materialId} label={label} tracks={mvEditingTracks(materialId, storyboard)} />
  </div>;
}
