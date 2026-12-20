import React from "react";
import type { CreativeSkill } from "@acp/contract/agent";
import { Inline, Button, ContentCard, Menu, StatusChip } from "../../design-system/index.ts";
export interface SkillCardProps {
  skill: CreativeSkill;
  sourceName?: string;
  busy?: boolean;
  onCopyCommand: () => void;
  onInspect: () => void;
  onToggle: () => void;
  onCopy: () => void;
  onRestore: () => void;
  onDelete: () => void;
}
export function SkillCard({ skill, sourceName, busy, onCopyCommand, onInspect, onToggle, onCopy, onRestore, onDelete }: SkillCardProps): JSX.Element {
  return <ContentCard aria-label={"技能 " + skill.name} className={"skills-card" + (skill.enabled ? "" : " is-disabled")} title={skill.name}
    summary={<p>{skill.blurb || skill.description}</p>}
    badges={<Inline justify="between" className="skills-top"><Inline className="skills-badges"><span className="ds-chip is-neutral ds-mono">/{skill.slash_cmd}</span><StatusChip>{skill.is_builtin ? "内置" : skill.copy_of ? "自定义副本" : "自定义"}</StatusChip><StatusChip tone={skill.enabled ? "done" : "neutral"}>{skill.enabled ? "启用中" : "已停用"}</StatusChip></Inline><Button size="sm" variant="ivory" disabled={!skill.enabled || busy} onClick={onCopyCommand}>复制口令</Button></Inline>}
    actions={<><Button size="sm" disabled={busy} onClick={onInspect}>{skill.is_builtin ? "查看" : "编辑"}</Button><Menu label="更多" size="sm" aria-label={skill.name + " 的更多操作"} items={[
      { key: "toggle", label: skill.enabled ? "停用" : "启用", disabled: busy, onSelect: onToggle },
      ...(skill.is_builtin ? [{ key: "copy", label: "另存为自定义副本", disabled: busy, onSelect: onCopy }, { key: "restore", label: "恢复默认", disabled: busy, onSelect: onRestore }]
        : [{ key: "delete", label: skill.copy_of ? "删除副本" : "删除", tone: "danger" as const, disabled: busy, onSelect: onDelete }]),
    ]} /></>}>
    {skill.copy_of && <p className="ds-hint">基于 {sourceName ?? skill.copy_of}</p>}
  </ContentCard>;
}
