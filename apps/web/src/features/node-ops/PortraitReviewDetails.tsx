import { Inline } from "../../design-system/index.ts";
export type PortraitReviewDetailsData = {
  score_range?: [number, number] | null;
  dimension_scores?: Array<{dimension: string; label: string; weight: number; points: number | null; ratings: Array<number | null>; disagreement: boolean}>;
  phases?: Array<{phase: string; judgment: {score: number | null; ratings?: Record<string, {start_sec: number; end_sec: number; evidence: string; shortfall: string; improvement: string}> } | null}>;
};

export function PortraitReviewDetails({report}: {report: PortraitReviewDetailsData}) {
  if (!report.dimension_scores) return null;
  return <section aria-label="六维评分明细">
    <p>总分为两次独立加权评分的均值。{report.score_range && `双审范围：${report.score_range.join('–')} 分。`}基础验收与创作评分分别记录。</p>
    {report.dimension_scores.map(d => <article key={d.dimension}>
      <Inline justify="between"><b>{d.label}</b><em>{d.points ?? '无法判断'} / {d.weight}</em></Inline>
      <small>主审 / 交叉等级：{d.ratings.map(r => r ?? '未知').join(' / ')}（满档 5）{d.disagreement ? ' · 分歧较大' : ''}</small>
      {report.phases?.map(p => {
        const r = p.judgment?.ratings?.[d.dimension];
        return r ? <details key={p.phase}><summary>{p.phase === 'primary' ? '主审' : '交叉审查'} · {r.start_sec}–{r.end_sec}s</summary><p>依据：{r.evidence}</p><p>不足：{r.shortfall}</p><p>建议：{r.improvement}</p></details> : null;
      })}
    </article>)}
  </section>;
}
