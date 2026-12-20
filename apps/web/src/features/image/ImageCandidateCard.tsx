import React, { useState } from "react";
import { Button, ContentCard, Dialog, Menu, type MenuItemDef } from "../../design-system/index.ts";
export interface ImageCandidateCardProps {
  label: string;
  status: React.ReactNode;
  selected?: boolean;
  media: React.ReactNode;
  info: React.ReactNode;
  actions: React.ReactNode;
  moreItems?: MenuItemDef[];
  details?: React.ReactNode;
}
export function ImageCandidateCard({ label, status, selected, media, info, actions, moreItems = [], details }: ImageCandidateCardProps): JSX.Element {
  const [opened, setOpened] = useState(false);
  const items = [...moreItems, ...(details != null ? [{ key: "records", label: "记录与处理", onSelect: () => setOpened(true) }] : [])];
  return <>
    <ContentCard title={label} selected={selected} media={media} badges={status} metadata={info} actions={<>{actions}<Menu label="更多" size="sm" aria-label={label + " 的更多操作"} items={items} /></>} />
    {opened && <Dialog open closeOnOverlay size="wide" title={label + " · 记录与处理"} onClose={() => setOpened(false)} footer={<Button onClick={() => setOpened(false)}>关闭</Button>}>{details}</Dialog>}
  </>;
}
