import { CardGrid } from "../../design-system/index.ts";
import React from "react";
import { UiIcon } from "../../UiIcon.tsx";
import type { RollbackDialogModel } from "./sop-wizard-model.ts";

const FATE_ICON = { keep: "check", target: "rotateCcw", redo: "rotateCcw", unaffected: "slash" } as const;

/** What a rollback does, read from the Runtime's preview: the 8-step strip (kept / back here / redo / untouched) and the four impact cards, then the cost estimate. */
export function RollbackImpact({ model }: { model: RollbackDialogModel }): JSX.Element {
  return <div className="sw-impact">
    <ol className="sw-impact-strip" aria-label="八个步骤受到的影响">
      {model.strip.map(item => <li key={item.id} className={`sw-impact-step is-${item.fate}`} data-fate={item.fate}>
        <span className="sw-impact-disc" aria-hidden="true">{item.fate === "target" ? item.index : <UiIcon name={FATE_ICON[item.fate]} size={14} />}</span>
        <span className="sw-impact-label">{item.label}</span>
        <span className="sw-impact-word">{item.word}</span>
      </li>)}
    </ol>
    <CardGrid className="sw-impact-cards">
      <section className="sw-impact-card is-redo" aria-label="需要重做">
        <h4 className="sw-impact-card-title"><UiIcon name="rotateCcw" size={15} />只重做受影响的部分</h4>
        <ul>{model.redo.map(line => <li key={line}>{line}</li>)}</ul>
      </section>
      <section className="sw-impact-card is-keep" aria-label="保留不动">
        <h4 className="sw-impact-card-title"><UiIcon name="check" size={15} />保留不动</h4>
        <ul>{model.keep.map(line => <li key={line}>{line}</li>)}</ul>
      </section>
      {model.auto.length > 0 && <section className="sw-impact-card is-auto" aria-label="随后还要你确认">
        <h4 className="sw-impact-card-title"><UiIcon name="user" size={15} />随后要你再确认</h4>
        <ul>{model.auto.map(line => <li key={line}>{line}</li>)}</ul>
      </section>}
      <section className="sw-impact-card is-cancel" aria-label="要取消的任务">
        <h4 className="sw-impact-card-title"><UiIcon name="slash" size={15} />{model.cancelCount ? `要取消 ${model.cancelCount} 个任务` : "没有进行中的任务需要取消"}</h4>
        <ul>{model.cancel.map(line => <li key={line}>{line}</li>)}</ul>
      </section>
    </CardGrid>
    <p className="sw-impact-estimate" data-estimate={model.estimate ? "yes" : "no"}>
      {model.estimate
        ? <><strong>重做预计 {model.estimate.text}</strong><span className="ds-hint"> {model.estimate.note}（估算，不是报价）</span></>
        : <span>{model.noEstimateText}</span>}
    </p>
    {model.warnings.length > 0 && <ul className="sw-impact-warnings">{model.warnings.map(line => <li key={line}>{line}</li>)}</ul>}
  </div>;
}
