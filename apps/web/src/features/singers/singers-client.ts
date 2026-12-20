/**
 * Client of the singer library page (docs/product-spec.md 3.2), over the SDK's `sdk.assets`. 「确认歌手形象」 is a human-only decision: the Runtime refuses it
 * (HUMAN_ONLY) unless the request carries the web credential, which the web dev server adds to same-origin browser requests (apps/web/vite.config.ts). This file never
 * reads or sends that credential. Agents and the CLI must never call `confirmImage`.
 */
import type { AssetsApi } from "@acp/sdk/assets";
import type { SingerView, Subject, SingerAppearanceGuideInput, CandidatePreferenceInput } from "@acp/contract/assets";
import { sdk } from "../../api.ts";
import { pickBody, type SingerCreateBody } from "./singers-model.ts";
import type { StylePanelActions } from "../assets/style-library-actions.ts";

type SingersAssetsApi = Pick<AssetsApi, "getSinger" | "listSingers" | "listDeletedSingers" | "createSinger" | "confirmSingerImage" | "deleteSinger" | "restoreSinger" | "listDeletedSubjects" | "restoreSubject"> & Partial<Pick<AssetsApi, 'generateSingerCandidates' | 'guideSingerAppearance' | 'confirmAssetImage' | 'inferSingerPreferences' | 'listStylePresets' | 'resolveStylePresets' | 'listStylePresetExamples' | 'createStylePreset' | 'draftStylePresets' | 'listStyleStacks' | 'saveStyleStack'>>;

export interface SingerLibrary { singers: SingerView[]; deleted: SingerView[]; deletedSubjects: Subject[]; errors: { singers: unknown | null; deleted: unknown | null; deletedSubjects: unknown | null } }

export class SingersClient {
  private readonly assets: SingersAssetsApi;
  // The preset-card calls are handed to the panel as props that its effects depend on, so each is one stable function per client.
  private panelActions: StylePanelActions | null | undefined;
  private listCall: AssetsApi['listStylePresets'] | undefined;
  private resolveCall: AssetsApi['resolveStylePresets'] | undefined;
  private examplesCall: AssetsApi['listStylePresetExamples'] | undefined;
  constructor(assets: SingersAssetsApi = sdk.assets) { this.assets = assets; }
  get(id: string): Promise<SingerView> { return this.assets.getSinger(id); }

  /** The library in one read: the singers, the deleted singers and the deleted subjects. One list failing does not hide the others (its error is returned beside it). */
  async load(): Promise<SingerLibrary> {
    const [singers, deleted, subjects] = await Promise.allSettled([this.assets.listSingers(), this.assets.listDeletedSingers(), this.assets.listDeletedSubjects()]);
    return {
      singers: singers.status === "fulfilled" ? singers.value.singers : [], deleted: deleted.status === "fulfilled" ? deleted.value.singers : [],
      deletedSubjects: subjects.status === "fulfilled" ? subjects.value.subjects : [],
      errors: { singers: singers.status === "rejected" ? singers.reason : null, deleted: deleted.status === "rejected" ? deleted.reason : null, deletedSubjects: subjects.status === "rejected" ? subjects.reason : null },
    };
  }
  create(body: SingerCreateBody): Promise<SingerView> { return this.assets.createSinger(body); }
  guide(subjectId: string, input: SingerAppearanceGuideInput) {
    if (!this.assets.guideSingerAppearance) return Promise.reject(new Error('AI 润色暂不可用'));
    return this.assets.guideSingerAppearance(subjectId, input);
  }
  inferPreferences(subjectId: string, input: CandidatePreferenceInput) {
    if (!this.assets.inferSingerPreferences) return Promise.reject(new Error('图片偏好分析暂不可用'));
    return this.assets.inferSingerPreferences(subjectId, input);
  }
  /** 风格预设库 (read-only); undefined when the injected API has none, then the panel shows no preset card. */
  get listStylePresets(): AssetsApi['listStylePresets'] | undefined { const list = this.assets.listStylePresets; return list ? this.listCall ??= query => list(query) : undefined; }
  get listStylePresetExamples(): AssetsApi['listStylePresetExamples'] | undefined { const list = this.assets.listStylePresetExamples; return list ? this.examplesCall ??= query => list(query) : undefined; }
  get resolveStylePresets(): AssetsApi['resolveStylePresets'] | undefined { const resolve = this.assets.resolveStylePresets; return resolve ? this.resolveCall ??= input => resolve(input) : undefined; }
  /**
   * The write side of the preset card (save a preset, AI draft, 常用组合); undefined when the injected API lacks any of them. One object per client: the generation panel
   * lists the 常用组合 in an effect that depends on it, so a new object on every read would reload them on every render (every 3 s poll while a batch runs).
   */
  get styleActions(): StylePanelActions | undefined {
    if (this.panelActions !== undefined) return this.panelActions ?? undefined;
    const { createStylePreset, draftStylePresets, listStyleStacks, saveStyleStack } = this.assets;
    this.panelActions = createStylePreset && draftStylePresets && listStyleStacks && saveStyleStack
      ? { createStylePreset: input => createStylePreset(input), draftStylePresets: input => draftStylePresets(input), listStyleStacks: query => listStyleStacks(query), saveStyleStack: input => saveStyleStack(input) } : null;
    return this.panelActions ?? undefined;
  }
  generate(subjectId: string, input: Parameters<AssetsApi['generateSingerCandidates']>[1]) {
    if (!this.assets.generateSingerCandidates) return Promise.reject(new Error('候选生成服务不可用'));
    return this.assets.generateSingerCandidates(subjectId, input);
  }
  /** User button only: 确认歌手形象 (the candidate set and the picked candidate the user saw). */
  confirmImage(singer: SingerView, materialId: string): Promise<unknown> {
    if (!singer.candidate_set) return Promise.reject(new Error("这位歌手还没有候选形象"));
    const body = pickBody(singer.candidate_set, materialId);
    if (!singer.roles.includes('singer') && this.assets.confirmAssetImage) return this.assets.confirmAssetImage(singer.subject_id, body);
    return this.assets.confirmSingerImage(singer.subject_id, body);
  }
  /** Soft delete: the singer moves to the deleted list and can be restored. */
  remove(subjectId: string): Promise<void> { return this.assets.deleteSinger(subjectId); }
  restore(subjectId: string): Promise<SingerView> { return this.assets.restoreSinger(subjectId); }
  restoreSubject(subjectId: string): Promise<void> { return this.assets.restoreSubject(subjectId); }
}

export const defaultSingersClient = new SingersClient();
