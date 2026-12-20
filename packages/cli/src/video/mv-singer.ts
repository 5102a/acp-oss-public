/** `acp mv singer`: the singer library as the MV flow needs it (docs/product-spec.md 3.2). People are Subjects (kind person) with a character card.
 *   list [--deleted]          the library (or the soft-deleted singers)
 *   get --singer <id>         one singer: state, candidate set, the user's pick, the card, what is still missing
 *   create --file F     a new singer { name, description, voice{timbre,range,style_tags}, appearance_brief }
 *   preference-guide --singer <id> --file F   the AI reads the chosen candidate images ({set_id, material_ids}) and proposes visible features for the next batch (text only)
 *   candidates --singer <id> --file F   register the portraits the agent generated (paid image generation through the image workspace) for the user to pick from
 *   card --singer <id> --file F         write the 人物规范卡 on the portrait the user picked
 *   delete --singer <id>      moves the singer to the trash (soft delete, DELETE /singers/:id); restore brings it back. docs/product-spec.md 7.5 lets deleted singers be recovered and does not
 *                             reserve deleting for the user (6.2 lists the user-only decisions), so it is a plain command like asset-generation delete
 *   restore --singer <id>     brings a soft-deleted singer back (the page's 已删除 list)
 * Picking the portrait is the user's button on the singer page (human-only); this command never writes it. */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { CandidatePreferenceInput, CreateSingerInput, GenerateSingerCandidatesInput, RegisterSingerCandidatesInput, SingerCardInput, SingerAppearanceGuideInput } from '@acp/contract/assets';

import { MvRefusal, done, flagString, readJsonFile, requireFlag, type Flags, type MvDeps, type MvResult } from './mv-core.ts';

const SCHEMA = 'mv-singer-result-v1';
const ACTIONS = ['list', 'get', 'create', 'guide', 'preference-guide', 'generate', 'candidates', 'card', 'delete', 'restore'] as const;
type Action = typeof ACTIONS[number];

function input(flags: Flags): unknown {
  const file = requireFlag(flags, 'file');
  if (!existsSync(resolve(file))) throw new MvRefusal('MV_SINGER_INPUT_FILE', `--file 指向的文件不存在：${file}`, '给出存在的 JSON 文件。');
  try { return readJsonFile(resolve(file)); } catch { throw new MvRefusal('MV_SINGER_INPUT_FILE', `--file 不是 JSON：${file}`, '按契约写 JSON（acp help mv singer）。'); }
}
const describe = (singer: Record<string, any>) => ({ subject_id: singer.subject_id, name: singer.name, state: singer.state, voice: singer.voice, cover_material_id: singer.cover_material_id, card_version: singer.card?.version ?? null, missing: singer.missing ?? [], deleted_at: singer.deleted_at ?? null });

export async function runMvSinger(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const action = (flagString(flags, 'action') ?? 'list') as Action;
  if (!ACTIONS.includes(action)) throw new MvRefusal('MV_SINGER_ACTION', `--action 只能是 ${ACTIONS.join('、')}，收到 ${String(flags.action)}`, '例如 acp mv singer --action list');
  if (action === 'list') {
    const deleted = flags.deleted === true, response = await (deleted ? deps.api.assets.listDeletedSingers() : deps.api.assets.listSingers());
    return { schema: SCHEMA, ok: true, state: 'listed', exit_code: 0, deleted, singers: (response.singers as Array<Record<string, any>>).map(describe), next: done({ actor: 'agent', action: 'match_singer', detail: '按声线和角色挑一位 state=ready 的歌手写进分镜方案；没有合适的就 acp mv singer --action create。' }) };
  }
  if (action === 'create') {
    const body = CreateSingerInput.parse(input(flags)), singer = await deps.api.assets.createSinger(body);
    return { schema: SCHEMA, ok: true, state: 'created', exit_code: 0, singer: describe(singer), next: done({ actor: 'user', action: 'generate_candidates', detail: `在人物资产库页面选择画幅并生成 Krea 2 候选，或 acp mv singer --action generate --singer ${String(singer.subject_id)} --file <generation.json>。` }) };
  }
  const id = requireFlag(flags, 'singer');
  if (action === 'guide') {
    const guide = await deps.api.assets.guideSingerAppearance(id, SingerAppearanceGuideInput.parse(input(flags)));
    return { schema: SCHEMA, ok: true, state: 'guided', exit_code: 0, guide, next: done({ actor: 'user', action: 'review_appearance', detail: '选择方向或编辑描述；本次只返回文本，不生成图片、不修改歌手资料。' }) };
  }
  if (action === 'preference-guide') {
    const preferences = await deps.api.assets.inferSingerPreferences(id, CandidatePreferenceInput.parse(input(flags)));
    return { schema: SCHEMA, ok: true, state: 'preferences_inferred', exit_code: 0, preferences, next: done({ actor: 'user', action: 'choose_preferences', detail: '这些特征只是候选假设：请用户选择要保留的特征，再用 acp mv singer --action generate 带上用户选的特征生成下一批；本次只返回文本，不生成图片、不修改歌手资料。' }) };
  }
  if (action === 'generate') {
    const generation = await deps.api.assets.generateSingerCandidates(id, GenerateSingerCandidatesInput.parse(input(flags)));
    return { schema: SCHEMA, ok: true, state: generation.status, exit_code: 0, generation,
      next: done({ actor: 'cli', action: 'observe_candidates', detail: `正在通过现有图任务生成 ${generation.total} 张候选；用 get 查看进度。同一请求键重试不重复提交，未知结果保留原任务。完成后由用户在页面选定形象。` }) };
  }
  if (action === 'delete') {
    await deps.api.assets.deleteSinger(id);
    return { schema: SCHEMA, ok: true, state: 'deleted', exit_code: 0, singer: { subject_id: id }, next: done({ actor: 'agent', action: 'restore_if_mistaken', detail: `歌手已移入回收站（素材与引用保留）；删错了用 acp mv singer --action restore --singer ${id} 找回。` }) };
  }
  if (action === 'restore') {
    const singer = await deps.api.assets.restoreSinger(id);
    return { schema: SCHEMA, ok: true, state: 'restored', exit_code: 0, singer: describe(singer), next: done({ actor: 'agent', action: 'match_singer', detail: '歌手已回到人物资产库：state=ready 的可以直接写进分镜方案；没有 ready 就按 state 补候选头像或人物规范卡。' }) };
  }
  if (action === 'get') { const singer = await deps.api.assets.getSinger(id); return { schema: SCHEMA, ok: true, state: singer.state, exit_code: 0, singer, next: done() }; }
  if (action === 'candidates') {
    const body = RegisterSingerCandidatesInput.parse(input(flags)), set = await deps.api.assets.registerSingerCandidates(id, body);
    return { schema: SCHEMA, ok: true, state: 'awaiting_pick', exit_code: 21, set: { set_id: set.set_id, aspect: set.aspect, candidates: set.candidates.length },
      next: { actor: 'user', action: 'pick_singer_image', detail: '候选已交给人物资产库页面：请用户挑一张点「确认人物形象」（Agent 不能代挑）。挑定后 acp mv singer --action card 补写人物规范卡。' } };
  }
  const body = SingerCardInput.parse(input(flags));
  try { const card = await deps.api.assets.putSingerCard(id, body); return { schema: SCHEMA, ok: true, state: 'ready', exit_code: 0, card: { version: card.version, references: card.references.length }, next: done({ actor: 'agent', action: 'match_singer', detail: `歌手人物规范卡第 ${card.version} 版已就绪：把 singer { subject_id: "${id}", card_version: ${card.version}, match_reason } 和卡里的参考图写进分镜方案。` }) }; }
  catch (error) {
    if ((error as { httpStatus?: number })?.httpStatus === 409) throw new MvRefusal('MV_SINGER_IMAGE_NOT_PICKED', `歌手 ${id} 的形象还没有被用户挑定：不能写人物规范卡`, '等用户在人物资产库页面点「确认人物形象」。', {}, 'awaiting_pick', { actor: 'user', action: 'pick_singer_image', detail: '请用户在人物资产库页面挑定形象。' });
    throw error;
  }
}
