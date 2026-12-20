import React from 'react';
import { homePath, type HomeSection } from '../../app-route.ts';
import { Rail, RailGroup, RailItem } from '../../design-system/index.ts';
import type { UiIconName } from '../../UiIcon.tsx';

const groups: Array<{ title: string; items: Array<[HomeSection, string, UiIconName]> }> = [
  { title: '总览', items: [['projects', '总览看板', 'layoutGrid']] },
  { title: '创作', items: [['planning', '创作策划', 'pencil'], ['images', '图片创作', 'image'], ['music', '音乐创作', 'music'], ['videos', '视频创作', 'video'], ['productions', '漫剧与 MV', 'clapperboard'], ['canvases', '项目与画布', 'folderOpen']] },
  { title: '素材', items: [['assets', '素材库', 'box'], ['library', '资产库', 'imagePlus']] },
  { title: '任务', items: [['tasks', '执行任务', 'list'], ['evaluations', '准出评测', 'check']] },
  { title: '工具', items: [['prompts', '提示词生成器', 'type'], ['screenwriting', '编剧工作台', 'pencil'], ['workflows', '能力与工作流', 'workflow'], ['skills', '创作 Skill', 'sparkles']] },
  { title: '设置', items: [['settings', 'Agent 设置', 'settings'], ['design', '组件库', 'layers'], ['trash', '回收站', 'trash']] },
];

/**
 * The left rail starts with the overview; `brand` is the first row of the rail.
 * `className` is for layout (the shell pins the rail to the viewport).
 */
export function WorkbenchNavigation({ section, onNavigate, brand, className, "aria-label": ariaLabel = "工作台导航" }: { section: HomeSection; onNavigate: (section: HomeSection) => void; brand?: React.ReactNode; className?: string; "aria-label"?: string }): JSX.Element {
  return <Rail aria-label={ariaLabel} className={className}>
    {brand}
    {groups.map(group => <RailGroup key={group.title} title={group.title}>
      {group.items.map(([id, label, icon]) => <RailItem key={id} icon={icon} href={homePath(id)} current={section === id}
        aria-label={label} title={label} onClick={event => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); onNavigate(id);
        }}>{label}</RailItem>)}
    </RailGroup>)}
  </Rail>;
}
