import React, { useSyncExternalStore } from 'react';
import '../../public/acp-skin.js';
import { Menu } from './Menu.tsx';

export interface Skin { readonly id: string; readonly label: string; /** Original palette; use useSkin().scheme for the resolved appearance. */ readonly scheme: 'light' | 'dark' }
export type AppearanceMode = 'system' | 'light' | 'dark';
interface Appearance { readonly mode: AppearanceMode; readonly scheme: 'light' | 'dark' }
declare global { var AcpSkin: { readonly list: readonly Skin[]; current(): Skin; appearance(): Appearance; set(id: string): Skin; setMode(mode: AppearanceMode): Appearance }; }
export const SKINS = globalThis.AcpSkin.list;
export const DEFAULT_SKIN = SKINS.find(skin => skin.id === 'record')!;
const subscribe = (update: () => void) => {
  window.addEventListener('acp:skin-change', update);
  return () => window.removeEventListener('acp:skin-change', update);
};
const current = () => globalThis.AcpSkin.current();
const appearance = () => globalThis.AcpSkin.appearance();
const server = () => DEFAULT_SKIN;
const serverAppearance: Appearance = { mode: 'system', scheme: 'light' };
const setSkin = (id: string) => { globalThis.AcpSkin.set(id); };
const setMode = (mode: AppearanceMode) => { globalThis.AcpSkin.setMode(mode); };
export function useSkin() {
  const skin = useSyncExternalStore(subscribe, current, server);
  const resolved = useSyncExternalStore(subscribe, appearance, () => serverAppearance);
  return { skin, ...resolved, setSkin, setMode };
}
const modes = [{id:'system',label:'跟随系统'}, {id:'light',label:'浅色'}, {id:'dark',label:'深色'}] as const;
export function SkinMenu() {
  const { skin, mode, setSkin, setMode } = useSkin();
  return <><Menu label={skin.label} aria-label="切换皮肤" size="sm" items={SKINS.map(item => ({ key: item.id, label: item.label, ...(item.id === skin.id ? { icon: 'check' as const } : {}), onSelect: () => setSkin(item.id) }))} /><Menu label={'外观：' + modes.find(item => item.id === mode)!.label} aria-label="切换深浅模式" size="sm" items={modes.map(item => ({ key: item.id, label: item.label, ...(item.id === mode ? { icon: 'check' as const } : {}), onSelect: () => setMode(item.id) }))} /></>;
}
