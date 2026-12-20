import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { Menu } from './Menu.tsx';

export const LIST_PAGE_SIZES = [10, 25, 50, 100, 200] as const;
const DENSITIES = { high: '高密度', medium: '中密度', low: '低密度' } as const;
type Density = keyof typeof DENSITIES;
type Preferences = { pageSize: number; density: Density };
const defaults: Preferences = { pageSize: 200, density: 'medium' };
const storageKey = 'acp.list-display.v2';
function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    const previous = saved?.density ? null : JSON.parse(localStorage.getItem('acp.list-display.v1') ?? '{}');
    const density = saved?.density ?? previous?.density;
    return { pageSize: LIST_PAGE_SIZES.includes(saved?.pageSize) ? saved.pageSize : defaults.pageSize, density: Object.hasOwn(DENSITIES, density) ? density : defaults.density };
  } catch { return defaults; }
}
const Context = createContext({ ...defaults, setPageSize: (_: number) => {}, setDensity: (_: Density) => {} });
export function ListPreferencesProvider({ children }: { children: React.ReactNode }) {
  const [preferences, setPreferences] = useState(readPreferences);
  useEffect(() => {
    const update = (event: StorageEvent) => { if (event.key === storageKey || event.key === null) setPreferences(readPreferences()); };
    window.addEventListener('storage', update); return () => window.removeEventListener('storage', update);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.listDensity = preferences.density;
    try { localStorage.setItem(storageKey, JSON.stringify(preferences)); } catch { /* Preferences still work when browser storage is unavailable. */ }
  }, [preferences]);
  const value = useMemo(() => ({ ...preferences,
    setPageSize: (pageSize: number) => { if (LIST_PAGE_SIZES.some(value => value === pageSize)) setPreferences(current => ({ ...current, pageSize })); },
    setDensity: (density: Density) => setPreferences(current => ({ ...current, density })),
  }), [preferences]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export const useListPreferences = () => useContext(Context);
export function ListDisplayMenu() {
  const { density, setDensity } = useListPreferences();
  return <Menu label={`显示：${DENSITIES[density]}`} size="sm" items={Object.entries(DENSITIES).map(([value, label]) => ({ key: value, label, ...(value === density ? { icon: 'check' as const } : {}), onSelect: () => setDensity(value as Density) }))} />;
}
