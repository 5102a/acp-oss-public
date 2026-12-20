import * as Assets from '@acp/contract/assets';
import { PlatformError } from '@acp/contract';
import type { z } from 'zod';
import { createMaterialLibraryApi } from './material-library.ts';

/** Subject assets use the existing HTTP client's validation and transport. */
export function createAssetsApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    inferAssetPreferences(id: string, input: Assets.CandidatePreferenceInput) {
      return requestSchema(Assets.CandidatePreferenceResult, 'POST', `/asset-generations/${encodeURIComponent(id)}/preference-guide`, inputSchema(Assets.CandidatePreferenceInput, input));
    },
    inferSingerPreferences(id: string, input: Assets.CandidatePreferenceInput) {
      return requestSchema(Assets.CandidatePreferenceResult, 'POST', `/singers/${encodeURIComponent(id)}/preference-guide`, inputSchema(Assets.CandidatePreferenceInput, input));
    },
    ...createMaterialLibraryApi(requestSchema, inputSchema),
    /** 风格预设库 (read-only, phase 1): the presets a category can use, with the rules the page needs to grey out and replace a choice. */
    listStylePresets(query: z.input<typeof Assets.StylePresetListQuery> = {}) {
      const parsed = inputSchema(Assets.StylePresetListQuery, query), params = new URLSearchParams(Object.entries(parsed).filter(([, value]) => value !== undefined).map(([key, value]): [string, string] => [key, String(value)])).toString();
      return requestSchema(Assets.StylePresetListResponse, 'GET', `/style-presets${params ? `?${params}` : ''}`);
    },
    getStylePreset(id: string, query: z.input<typeof Assets.StylePresetGetQuery> = {}) {
      const parsed = inputSchema(Assets.StylePresetGetQuery, query);
      return requestSchema(Assets.StylePresetView, 'GET', `/style-presets/${encodeURIComponent(id)}${parsed.revision === undefined ? '' : `?revision=${parsed.revision}`}`);
    },
    /** Checks a selection without side effects: conflicts, warnings, the shot that shows every accent, the cost and a text preview. A bad stack answers `ok:false`, not an error. */
    resolveStylePresets(input: z.input<typeof Assets.StyleResolveInput>) { return requestSchema(Assets.StyleResolution, 'POST', '/style-presets/resolve', inputSchema(Assets.StyleResolveInput, input)); },
    // ---- 风格预设库, phase 2: custom presets, the on/off and archive switches, the history, the AI draft and the 常用组合
    /** Writes a custom preset (source manual / agent / ai_draft). `validate_only: true` checks it and saves nothing. A named reference or a platform rule is a 422 that says how to fix it. */
    createStylePreset(input: z.input<typeof Assets.StylePresetCreateInput>) { return requestSchema(Assets.StylePresetWriteResult, 'POST', '/style-presets', inputSchema(Assets.StylePresetCreateInput, input)); },
    /** Appends a new version of a custom preset; `base_revision` must be the current one (409 otherwise). */
    updateStylePreset(id: string, input: z.input<typeof Assets.StylePresetUpdateInput>) { return requestSchema(Assets.StylePresetWriteResult, 'PUT', `/style-presets/${encodeURIComponent(id)}`, inputSchema(Assets.StylePresetUpdateInput, input)); },
    /** Copies a built-in or custom preset as the caller's own (post-pass and casting replacement are dropped, with a warning). */
    copyStylePreset(id: string, input: z.input<typeof Assets.StylePresetCopyInput> = {}) { return requestSchema(Assets.StylePresetWriteResult, 'POST', `/style-presets/${encodeURIComponent(id)}/copy`, inputSchema(Assets.StylePresetCopyInput, input)); },
    disableStylePreset(id: string) { return requestSchema(Assets.StylePresetSummary, 'POST', `/style-presets/${encodeURIComponent(id)}/disable`); },
    enableStylePreset(id: string) { return requestSchema(Assets.StylePresetSummary, 'POST', `/style-presets/${encodeURIComponent(id)}/enable`); },
    archiveStylePreset(id: string) { return requestSchema(Assets.StylePresetSummary, 'POST', `/style-presets/${encodeURIComponent(id)}/archive`); },
    restoreStylePreset(id: string) { return requestSchema(Assets.StylePresetSummary, 'POST', `/style-presets/${encodeURIComponent(id)}/restore`); },
    listStylePresetHistory(id: string) { return requestSchema(Assets.StylePresetHistory, 'GET', `/style-presets/${encodeURIComponent(id)}/history`); },
    /** AI draft: at most three single-dimension drafts and a suggested stack from one sentence or the picked feature points. Uses the text model of the Agent settings; saves nothing. */
    draftStylePresets(input: z.input<typeof Assets.StyleDraftInput>) { return requestSchema(Assets.StyleDraftResult, 'POST', '/style-presets/draft', inputSchema(Assets.StyleDraftInput, input)); },
    listStyleStacks(query: z.input<typeof Assets.StyleStackListQuery> = {}) {
      const parsed = inputSchema(Assets.StyleStackListQuery, query);
      return requestSchema(Assets.StyleStackListResponse, 'GET', `/style-stacks${parsed.category ? `?category=${encodeURIComponent(parsed.category)}` : ''}`);
    },
    saveStyleStack(input: z.input<typeof Assets.SaveStyleStackInput>) { return requestSchema(Assets.StyleStackView, 'POST', '/style-stacks', inputSchema(Assets.SaveStyleStackInput, input)); },
    deleteStyleStack(id: string) { return requestSchema(Assets.StyleStackDeleteResponse, 'DELETE', `/style-stacks/${encodeURIComponent(id)}`); },
    /** 风格示例图: the example picture of each preset (and the common baseline it was made on), by asset category. Read-only. */
    listStylePresetExamples(query: z.input<typeof Assets.StylePresetExampleQuery> = {}) {
      const parsed = inputSchema(Assets.StylePresetExampleQuery, query), search = new URLSearchParams(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
      return requestSchema(Assets.StylePresetExampleList, 'GET', `/style-presets/examples${search.size ? `?${search}` : ''}`);
    },
    /** Sets a preset's example: copies the given image (and baseline) into durable materials. Free; replaces the previous example of the same preset, style and category. */
    setStylePresetExample(id: string, input: z.input<typeof Assets.SetStylePresetExampleInput>) { return requestSchema(Assets.StylePresetExample, 'PUT', `/style-presets/${encodeURIComponent(id)}/example`, inputSchema(Assets.SetStylePresetExampleInput, input)); },

    createAssetGeneration(input: z.input<typeof Assets.CreateAssetGenerationInput>) { return requestSchema(Assets.AssetGenerationView, 'POST', '/asset-generations', inputSchema(Assets.CreateAssetGenerationInput, input)); },
    getAssetImageVersions(id:string) { return requestSchema(Assets.AssetImageVersions,'GET',`/asset-generations/${encodeURIComponent(id)}/image-versions`); },
    selectAssetImageVersion(id:string,input:Assets.SelectAssetImageVersionInput) { return requestSchema(Assets.AssetImageVersions,'POST',`/asset-generations/${encodeURIComponent(id)}/image-versions/select`,inputSchema(Assets.SelectAssetImageVersionInput,input)); },
    getAssetGeneration(id: string) { return requestSchema(Assets.AssetGenerationView, 'GET', `/asset-generations/${encodeURIComponent(id)}`); },
    guideAssetAppearance(id: string, input: Assets.SingerAppearanceGuideInput) { return requestSchema(Assets.AssetAppearanceGuide, 'POST', `/asset-generations/${encodeURIComponent(id)}/appearance-guide`, inputSchema(Assets.AssetAppearanceGuideInput, input)); },
    generateAssetCandidates(id: string, input: z.input<typeof Assets.GenerateAssetCandidatesInput>) { return requestSchema(Assets.AssetCandidateGeneration, 'POST', `/asset-generations/${encodeURIComponent(id)}/candidate-generations`, inputSchema(Assets.GenerateAssetCandidatesInput, input)); },
    confirmAssetImage(id: string, input: Assets.CreateSingerImageConfirmationInput) { return requestSchema(Assets.AssetGenerationView, 'POST', `/asset-generations/${encodeURIComponent(id)}/image-confirmations`, inputSchema(Assets.CreateSingerImageConfirmationInput, input)); },
    /** 音色试听: the clips of a person asset's designed voice and whether one more can be made (with the median cost of past runs). Free. */
    listVoiceAuditions(id: string) { return requestSchema(Assets.VoiceAuditionView, 'GET', `/asset-generations/${encodeURIComponent(id)}/voice-auditions`); },
    /** One more clip (paid: one RunningHub task with a new seed). The same idempotency key returns the same audition and never pays twice. */
    startVoiceAudition(id: string, input: Assets.StartVoiceAuditionInput) { return requestSchema(Assets.VoiceAudition, 'POST', `/asset-generations/${encodeURIComponent(id)}/voice-auditions`, inputSchema(Assets.StartVoiceAuditionInput, input)); },
    deleteAssetGeneration(id: string) { return requestSchema(Assets.SubjectDeleteResponse, 'DELETE', `/asset-generations/${encodeURIComponent(id)}`); },
    restoreAssetGeneration(id: string) { return requestSchema(Assets.AssetGenerationView, 'POST', `/asset-generations/${encodeURIComponent(id)}/restore`); },
    listSubjects(kind?: Assets.SubjectKind) {
      const query = inputSchema(Assets.SubjectListQuery, { kind });
      return requestSchema(Assets.SubjectListResponse, "GET", `/subjects${query.kind ? `?kind=${encodeURIComponent(query.kind)}` : ""}`);
    },
    getSubject(subjectId: string): Promise<Assets.Subject> {
      return requestSchema(Assets.Subject, "GET", `/subjects/${encodeURIComponent(subjectId)}`);
    },
    createSubject(input: z.input<typeof Assets.CreateSubjectInput>): Promise<Assets.Subject> {
      return requestSchema(Assets.Subject, "POST", "/subjects", inputSchema(Assets.CreateSubjectInput, input));
    },
    updateSubject(subjectId: string, input: z.input<typeof Assets.UpdateSubjectInput>): Promise<Assets.Subject> {
      return requestSchema(Assets.Subject, "PUT", `/subjects/${encodeURIComponent(subjectId)}`, inputSchema(Assets.UpdateSubjectInput, input));
    },
    listSubjectVersions(subjectId: string) {
      return requestSchema(Assets.SubjectVersionsResponse, "GET", `/subjects/${encodeURIComponent(subjectId)}/versions`);
    },
    getSubjectVersion(subjectId: string, version: number): Promise<Assets.Subject> {
      if (!Number.isSafeInteger(version) || version < 1) throw new PlatformError("VALIDATION_FAILED", "主体版本须为正整数", "使用版本列表中的版本号。", 400);
      return requestSchema(Assets.Subject, "GET", `/subjects/${encodeURIComponent(subjectId)}/versions/${version}`);
    },
    /** Soft delete: the subject is hidden and can be restored (listDeletedSubjects / restoreSubject); nothing is erased. */
    async deleteSubject(subjectId: string): Promise<void> {
      await requestSchema(Assets.SubjectDeleteResponse, "DELETE", `/subjects/${encodeURIComponent(subjectId)}`);
    },
    listDeletedSubjects(kind?: Assets.SubjectKind) {
      const query = inputSchema(Assets.SubjectListQuery, { kind });
      return requestSchema(Assets.SubjectListResponse, "GET", `/subjects/deleted${query.kind ? `?kind=${encodeURIComponent(query.kind)}` : ""}`);
    },
    async restoreSubject(subjectId: string): Promise<void> {
      await requestSchema(Assets.SubjectRestoreResponse, "POST", `/subjects/${encodeURIComponent(subjectId)}/restore`);
    },

    // ---- singer library (docs/product-spec.md 3.2) ----
    listSingers(): Promise<Assets.SingerListResponse> { return requestSchema(Assets.SingerListResponse, "GET", "/singers"); },
    listDeletedSingers(): Promise<Assets.SingerListResponse> { return requestSchema(Assets.SingerListResponse, "GET", "/singers/deleted"); },
    getSinger(subjectId: string): Promise<Assets.SingerView> { return requestSchema(Assets.SingerView, "GET", `/singers/${encodeURIComponent(subjectId)}`); },
    guideSingerAppearance(subjectId: string, input: Assets.SingerAppearanceGuideInput): Promise<Assets.SingerAppearanceGuide> {
      return requestSchema(Assets.SingerAppearanceGuide, 'POST', `/singers/${encodeURIComponent(subjectId)}/appearance-guide`, inputSchema(Assets.SingerAppearanceGuideInput, input));
    },
    generateSingerCandidates(subjectId: string, input: z.input<typeof Assets.GenerateSingerCandidatesInput>): Promise<Assets.SingerCandidateGeneration> {
      return requestSchema(Assets.SingerCandidateGeneration, 'POST', `/singers/${encodeURIComponent(subjectId)}/candidate-generations`, inputSchema(Assets.GenerateSingerCandidatesInput, input));
    },
    createSinger(input: z.input<typeof Assets.CreateSingerInput>): Promise<Assets.SingerView> {
      return requestSchema(Assets.SingerView, "POST", "/singers", inputSchema(Assets.CreateSingerInput, input));
    },
    /** The agent registers the 2-8 candidate portraits it generated with the paid image workspace. */
    registerSingerCandidates(subjectId: string, input: z.input<typeof Assets.RegisterSingerCandidatesInput>): Promise<Assets.SingerCandidateSet> {
      return requestSchema(Assets.SingerCandidateSet, "POST", `/singers/${encodeURIComponent(subjectId)}/candidates`, inputSchema(Assets.RegisterSingerCandidatesInput, input));
    },
    /** The user's 「确认歌手形象」 (the web page button): 403 HUMAN_ONLY unless the client carries the web credential. */
    confirmSingerImage(subjectId: string, input: Assets.CreateSingerImageConfirmationInput): Promise<Assets.SingerImageConfirmation> {
      return requestSchema(Assets.SingerImageConfirmation, "POST", `/singers/${encodeURIComponent(subjectId)}/image-confirmations`, inputSchema(Assets.CreateSingerImageConfirmationInput, input));
    },
    /** The agent completes the 人物规范卡 on the user's picked image. */
    putSingerCard(subjectId: string, input: z.input<typeof Assets.SingerCardInput>): Promise<Assets.SingerCard> {
      return requestSchema(Assets.SingerCard, "PUT", `/singers/${encodeURIComponent(subjectId)}/card`, inputSchema(Assets.SingerCardInput, input));
    },
    async deleteSinger(subjectId: string): Promise<void> {
      await requestSchema(Assets.SubjectDeleteResponse, "DELETE", `/singers/${encodeURIComponent(subjectId)}`);
    },
    restoreSinger(subjectId: string): Promise<Assets.SingerView> { return requestSchema(Assets.SingerView, "POST", `/singers/${encodeURIComponent(subjectId)}/restore`); },
  };
}

export type AssetsApi = ReturnType<typeof createAssetsApi>;
