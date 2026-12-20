import { Stack, DrawerSection, Section } from "../../design-system/index.ts";
import React from "react";

import type { PipelineProduction } from "./music-pipeline-client.ts";

export type SongFreeze = NonNullable<PipelineProduction["freeze"]>;

const BASIS_LABEL: Record<SongFreeze["consensus_basis"], string> = { agreed: "两位评审达成一致", best_of: "评审没有完全一致，取最优方案" };

/** Sung lines only: blank lines and bare section tags such as [Verse] are not counted. */
export function lyricLineCount(lyrics: string): number {
  return lyrics.split("\n").filter((line) => line.trim() && !/^\[[^\]]*\]$/.test(line.trim())).length;
}

/** The one line that says which creative version the page is showing and how the reviewers got there. */
export function freezeBasisText(freeze: SongFreeze): string {
  return `第 ${freeze.revision} 版 · ${BASIS_LABEL[freeze.consensus_basis]}${freeze.unresolved_objections.length ? ` · 还有 ${freeze.unresolved_objections.length} 条未解决异议` : ""}`;
}

/**
 * The plan the Agent froze for a song (title, theme, style and the lyrics the render uses), read only. Nothing here edits it: a change goes through the Agent,
 * which freezes a new version. Without a freeze yet it says what is being waited for.
 */
export function FreezeView({ freeze, title = "Agent 准备的方案（只读）", inDrawer = false }: { freeze: SongFreeze | null; title?: string; inDrawer?: boolean }): JSX.Element {
  const Frame = inDrawer ? DrawerSection : FreezePlain;
  if (!freeze) return <Frame aria-label={title} title={title}>
    <p className="ds-hint">还没有冻结的创作方案。Agent 完成写词和两位评审后，方案会显示在这里。</p>
  </Frame>;
  const brief = freeze.brief;
  return <Frame aria-label={title} title={title}>
    <Stack className="mp-stack">
      <p className="ds-hint">{freezeBasisText(freeze)}。需要修改时，请让 Agent 重新写词评审并冻结新的一版。</p>
      <dl className="mp-dl">
        <dt>标题</dt><dd>{brief.title}</dd>
        <dt>主题</dt><dd>{brief.theme}</dd>
        <dt>语言</dt><dd>{brief.language}{brief.kind === "instrumental" ? " · 纯音乐" : ""}</dd>
        <dt>风格</dt><dd>{brief.style}</dd>
      </dl>
      <details className="mp-fold" open>
        <summary>歌词（{lyricLineCount(freeze.lyrics)} 行）</summary>
        <pre className="mp-pre">{freeze.lyrics}</pre>
      </details>
      {freeze.unresolved_objections.length > 0 && <details className="mp-fold" open>
        <summary>未解决的评审异议（{freeze.unresolved_objections.length}）</summary>
        <ul className="mp-lines">{freeze.unresolved_objections.map((objection) => <li key={objection}>{objection}</li>)}</ul>
      </details>}
      <details className="mp-fold">
        <summary>方案指纹（高级）</summary>
        <p className="ds-mono mp-pre">版本 {freeze.revision} · {freeze.freeze_sha256}</p>
      </details>
    </Stack>
  </Frame>;
}

/** The same block outside a drawer (the read-only plan list of the Agent's plans view). */
function FreezePlain({ title, children, ...rest }: { title: string; children: React.ReactNode; "aria-label": string }): JSX.Element {
  return <Section level={3} title={title} {...rest}>{children}</Section>;
}
