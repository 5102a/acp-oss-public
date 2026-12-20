import type { AssetsApi } from '@acp/sdk/assets';
import { sdk } from '../../api.ts';

/**
 * The 风格预设库 calls the page makes (list, read, write, draft, stacks), as the SDK's own methods. A panel that is given none generates exactly as before, with no write
 * buttons, so a test or a host can hand in a smaller object.
 */
export type StyleLibraryActions = Pick<AssetsApi, 'listStylePresets' | 'getStylePreset' | 'resolveStylePresets' | 'createStylePreset' | 'updateStylePreset' | 'copyStylePreset' | 'disableStylePreset'
  | 'enableStylePreset' | 'archiveStylePreset' | 'restoreStylePreset' | 'listStylePresetHistory' | 'draftStylePresets' | 'listStyleStacks' | 'saveStyleStack' | 'deleteStyleStack' | 'listStylePresetExamples'>;

/** The calls that make the generation panel's write side: the AI draft, saving a preset, and the 常用组合. */
export type StylePanelActions = Pick<StyleLibraryActions, 'createStylePreset' | 'draftStylePresets' | 'listStyleStacks' | 'saveStyleStack'>;

export const defaultStyleLibrary = (): StyleLibraryActions => sdk.assets;
