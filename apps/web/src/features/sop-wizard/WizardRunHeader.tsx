import React from "react";
import { Button, PageHeader, Steps } from "../../design-system/index.ts";
import { UiIcon } from "../../UiIcon.tsx";
import { LockGlyph } from "../../design-system/glyphs.tsx";
import { headerLine, stepBarModel, type WizardRunView } from "./sop-wizard-model.ts";
import { ReadOnlyBanner } from "./WizardStepHead.tsx";
import { PRODUCTIONS_PATH, goToProductionList, isPlainClick } from "./productions-nav.ts";

export interface WizardRunHeaderProps {
  run: WizardRunView;
  /** 0-based index of the step the page shows (a finished one is a read-only look). */
  viewedIndex: number;
  onOpenStep: (index: number) => void;
  /** Back to the step the work is on: the way out of the read-only banner. */
  onReturnLive?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  /** Shown after the title row, for example the stop/pause control of a run. */
  actions?: React.ReactNode;
}

/** Title, the 8-step bar and the one line of facts under it (coins, elapsed time, the step's attempt): the top of every step page of both wizards. */
export function WizardRunHeader({ run, viewedIndex, onOpenStep, onReturnLive, onRefresh, refreshing, actions }: WizardRunHeaderProps): JSX.Element {
  const bar = stepBarModel(run, viewedIndex);
  const viewing = run.steps[viewedIndex] ?? null;
  const facts = headerLine(run, viewing, viewedIndex < run.liveIndex);
  const kindLabel = run.kind === "drama" ? "漫剧与短剧" : "MV";
  return <div className="sw-run">
    <p className="sw-crumb"><a href={PRODUCTIONS_PATH} className="sw-crumb-link" onClick={event => { if (isPlainClick(event.nativeEvent)) { event.preventDefault(); goToProductionList(); } }}>漫剧与 MV</a><span aria-hidden="true"> / </span><span>{kindLabel}</span></p>
    <PageHeader title={run.title} className="sw-title"
      actions={<>{actions}{onRefresh && <Button size="sm" icon="rotateCw" busy={refreshing} onClick={onRefresh}>刷新</Button>}</>}>
      {run.subtitle && <p className="ds-hint sw-subtitle">{run.subtitle}</p>}
    </PageHeader>
    {onReturnLive && <ReadOnlyBanner run={run} viewedIndex={viewedIndex} onReturnLive={onReturnLive} />}
    <section className="sw-bar" aria-label="制作进度">
      <Steps aria-label={`${kindLabel}的 8 个步骤`} items={bar.items} current={bar.current} live={bar.live} done={bar.done}
        onSelect={value => { const index = run.steps.findIndex(step => step.id === value); if (index >= 0) onOpenStep(index); }} />
      <p className="sw-legend">
        <span className="sw-legend-item is-lock"><LockGlyph />你确认后才能前进</span>
        <span className="sw-legend-item is-redo"><UiIcon name="rotateCcw" size={13} />虚线：退回后需重做</span>
        <span className="sw-legend-item"><UiIcon name="eye" size={13} />点已完成的步骤可只读查看</span>
      </p>
      <p className="sw-facts" aria-label="本次制作的用量和进度">
        <span className="sw-fact" data-fact="coins">{facts.coins}</span>
        {facts.elapsed && <span className="sw-fact" data-fact="elapsed"><UiIcon name="history" size={14} />{facts.elapsed}</span>}
        {facts.attempt && <span className="sw-fact" data-fact="attempt"><UiIcon name="rotateCw" size={14} />{facts.attempt}</span>}
      </p>
    </section>
  </div>;
}
