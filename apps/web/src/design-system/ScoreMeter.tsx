import React from 'react';

/** Fixed rubric segments; the text keeps fractional scores accessible. */
export function ScoreMeter({ value, label, warning = false, max = 4 }: { value: number; label: string; warning?: boolean; max?:3|4|5 }): JSX.Element {
  return <span className={`ds-score-meter${warning ? ' is-warning' : ''}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
    <span className="ds-score-track" aria-hidden="true">{Array.from({length:max},(_,i)=>i).map(i => <span key={i} className={value >= i+1 ? 'is-full' : value > i ? 'is-half' : ''} />)}</span>
    <span>{value} / {max}</span>
  </span>;
}
