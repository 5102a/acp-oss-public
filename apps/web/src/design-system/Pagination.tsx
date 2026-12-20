import React, { useEffect, useMemo, useState, useCallback, type SetStateAction } from 'react';
import { Button } from './Button.tsx';
import { Input, Select } from './Form.tsx';
import { LIST_PAGE_SIZES, ListDisplayMenu, useListPreferences } from './ListPreferences.tsx';

/** Reset identity before effects run so a new filter never requests the old page. */
export function useListPage(resetKey: string) {
  const [state, setState] = useState({ key: resetKey, page: 1 });
  const page = state.key === resetKey ? state.page : 1;
  if (state.key !== resetKey) setState({ key: resetKey, page: 1 });
  const setPage = useCallback((next: SetStateAction<number>) => setState(current => ({ key: resetKey, page: typeof next === 'function' ? next(current.key === resetKey ? current.page : 1) : next })), [resetKey]);
  return [page, setPage] as const;
}

export function usePagedItems<T>(items: readonly T[], resetKey: string) {
  const { pageSize } = useListPreferences();
  const [selected, setPage] = useListPage(JSON.stringify([resetKey, pageSize]));
  const pages = Math.max(1, Math.ceil(items.length / pageSize)), page = Math.max(1, Math.min(selected, pages));
  const visible = useMemo(() => items.slice((page - 1) * pageSize, page * pageSize), [items, page, pageSize]);
  return { items: visible, page, pages, setPage, pageSize };
}

/** `total` (optional) is the length of the whole list: a list that fits on one page at the smallest page size has nothing to page, and no bar is shown. */
export function Pagination({ page, pages, setPage, label, pageSize, total }: { page: number; pages: number; setPage: (page: number) => void; label: string; pageSize?: number; total?: number }): JSX.Element | null {
  const preferences = useListPreferences(), size = pageSize ?? preferences.pageSize;
  const [jump, setJump] = useState(String(page));
  useEffect(() => setJump(String(page)), [page]);
  const navigate = () => { const value = Number(jump); if (Number.isSafeInteger(value) && value >= 1 && value <= pages) setPage(value); else setJump(String(page)); };
  if (total !== undefined && total <= LIST_PAGE_SIZES[0]) return null;
  return <nav className="ds-pagination" aria-label={label}>
    <Select aria-label="每页数量" value={String(size)} onValueChange={value => { preferences.setPageSize(Number(value)); setPage(1); }}>{LIST_PAGE_SIZES.map(value => <option key={value} value={String(value)}>每页 {value} 项</option>)}</Select>
    <ListDisplayMenu />
    <Button size="sm" icon="chevronLeft" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</Button>
    <span className="ds-hint" role="status" aria-live="polite">第 {page} / {pages} 页 · 每页 {size} 项</span>
    <Button size="sm" icon="chevronRight" disabled={page === pages} onClick={() => setPage(page + 1)}>下一页</Button>
    <Input className="ds-page-jump" aria-label="跳转页码" type="number" min={1} max={pages} step={1} value={jump} onChange={event => setJump(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); navigate(); } }} />
    <Button size="sm" onClick={navigate}>跳转</Button>
  </nav>;
}
