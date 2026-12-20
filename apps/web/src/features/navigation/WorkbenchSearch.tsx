import { useEffect, useState } from 'react';
import { IconButton, Input } from '../../design-system/index.ts';
import { UiIcon } from '../../UiIcon.tsx';

/** Keep typing local; only settled, committed text refreshes workspace lists. */
export function WorkbenchSearch({ music, onSearch }: { music: boolean; onSearch: (value: string) => void }) {
  const [draft, setDraft] = useState(''), [composing, setComposing] = useState(false);
  const term = draft.trim();
  useEffect(() => {
    if (composing) return;
    if (!term) { onSearch(''); return; }
    const timer = setTimeout(() => onSearch(term), 200);
    return () => clearTimeout(timer);
  }, [term, composing, onSearch]);
  return <div className="home-search">
    <span className="home-search-icon"><UiIcon name="search" size={14} /></span>
    <Input type="text" aria-label="搜索作品、项目或素材" placeholder={music ? '搜索歌曲或曲库风格...' : '搜索作品、项目或素材...'}
      value={draft} onChange={event => setDraft(event.target.value)} onCompositionStart={() => setComposing(true)} onCompositionEnd={event => { setDraft(event.currentTarget.value); setComposing(false); }} />
    {draft && <IconButton className="home-search-clear" variant="quiet" size="sm" icon="x" aria-label="清空搜索" title="清空搜索" onClick={() => { setDraft(''); setComposing(false); }} />}
  </div>;
}
