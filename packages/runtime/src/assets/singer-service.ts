import {imageFamily} from './asset-image-versions.ts';
import { generatedOutputExpired } from './generated-output-retention.ts';
import { randomUUID } from "node:crypto";
import {
  CreateSingerInput, PlatformError, RegisterSingerCandidatesInput, SINGER_IMAGE_ACTOR, SINGER_ROLE, SingerCandidateSet, SingerCard, SingerCardInput,
  SingerImageConfirmation, SingerView, singerReferenceMaterialIds, type SingerReference, type SingerState, type Subject,
} from "@acp/contract";
import type { Store } from "../db.ts";
import type { SubjectService } from "./subject-service.ts";
import { singerGeneration } from './singer-candidate-generation.ts';

type SetRow = { set_id: string; subject_id: string; aspect: string; prompt_note: string; candidates_json: string; created_at: string };
type ConfirmationRow = { confirmation_id: string; subject_id: string; set_id: string; candidate_material_id: string; candidate_sha256: string; actor_json: string; created_at: string };
type CardRow = { subject_id: string; version: number; card_json: string; created_at: string };
type ProfileRow = { subject_id: string; voice_json: string; appearance_brief: string; created_at: string };

const unavailable = (): never => { throw new PlatformError("ADAPTER_UNAVAILABLE", "歌手资产持久层未迁移", "应用版本化迁移 0054 后使用歌手资产。", 503); };
const refuse = (message: string, fix: string): never => { throw new PlatformError("TASK_NOT_RUNNABLE", message, fix, 409); };
const corrupt = (message: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, "歌手资产记录只追加不改写；从备份恢复原表行。", 409); };
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);

/** Person assets used for performance; legacy singer rows and human confirmations retain their original identities. */
export class SingerService {
  constructor(private readonly store: Store, private readonly subjects: SubjectService) {}
  private get db() { return this.store.db; }
  hasTables(): boolean {
    return ["subject_roles", "singer_profiles", "singer_candidate_sets", "singer_image_confirmations", "singer_cards", "subject_soft_deletes"]
      .every(name => Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)));
  }
  private assertTables(): void { if (!this.hasTables()) unavailable(); }

  /** A material the singer library may use: a registered image. Returns its identity. */
  private image(materialId: string): { material_id: string; sha256: string } {
    const row = this.store.getMaterialV2(materialId);
    if (generatedOutputExpired(this.store, materialId)) throw new PlatformError('MATERIAL_NOT_FOUND', '候选已到期清理', '重新生成候选后再选择。', 410);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `素材 ${materialId} 不存在`, "先把图片登记为素材。", 404);
    if (row.type_id !== "image" || !row.mime_type.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", `素材 ${materialId} 不是图片`, "歌手资产只接受图片素材。", 422);
    return { material_id: row.material_id, sha256: row.sha256 };
  }

  create(raw: unknown): SingerView {
    this.assertTables();
    const input = CreateSingerInput.parse(raw);
    const now = new Date().toISOString();
    // createSubject runs its own transaction; the role and the voice profile follow, and a failure there hides the half-made subject again.
    const subject = this.subjects.createSubject({ name: input.name, kind: "person", description: input.description, cover_material_id: null, material_ids: [], traits: [], voice_material_id: null });
    try {
      this.subjects.addRole(subject.subject_id, SINGER_ROLE);
      this.db.prepare("INSERT INTO singer_profiles (subject_id,voice_json,appearance_brief,created_at) VALUES (?,?,?,?)").run(subject.subject_id, canonical(input.voice), input.appearance_brief, now);
    } catch (error) {
      // Undo the half-made singer completely: without its voice profile it must not stay a singer (the deleted list would fail on it).
      try { this.subjects.removeRole(subject.subject_id, SINGER_ROLE); this.subjects.deleteSubject(subject.subject_id); } catch { /* keep the original error */ }
      throw error;
    }
    return this.view(subject.subject_id);
  }

  private requireSinger(subjectId: string, options: { includeDeleted?: boolean } = {}): Subject {
    this.assertTables();
    const subject = options.includeDeleted ? this.subjects.getSubjectIncludingDeleted(subjectId) : this.subjects.getSubject(subjectId);
    if (subject.kind !== 'person') throw new PlatformError("SUBJECT_NOT_FOUND", `资产 ${subjectId} 不是人物`, "从人物资产中选择演唱人物。", 404);
    return subject;
  }

  list(): SingerView[] {
    if (!this.hasTables()) return [];
    return this.subjects.listSubjects("person").map(subject => this.build(subject));
  }
  listDeleted(): SingerView[] {
    if (!this.hasTables()) return [];
    return this.subjects.listDeletedSubjects("person").map(subject => this.build(subject));
  }
  get(subjectId: string): SingerView { return this.view(subjectId); }
  /** Whether the singer is deleted too (the page's deleted list opens it). */
  view(subjectId: string, options: { includeDeleted?: boolean } = {}): SingerView { return this.build(this.requireSinger(subjectId, options)); }

  private profile(subjectId: string): { voice: SingerView["voice"]; appearance_brief: string } {
    const row = this.db.prepare("SELECT * FROM singer_profiles WHERE subject_id=?").get(subjectId) as ProfileRow | undefined;
    if (!row) {
      const subject = this.subjects.getSubjectIncludingDeleted(subjectId);
      if (subject.roles.includes(SINGER_ROLE)) return corrupt(`人物 ${subjectId} 的历史声音档案缺失`);
      const asset = this.store.hasTable('asset_generation_profiles') ? this.db.prepare('SELECT appearance_brief,voice_json FROM asset_generation_profiles WHERE asset_id=?').get(subjectId) : undefined;
      return { voice: asset?.voice_json ? JSON.parse(String(asset.voice_json)) : this.latestCard(subjectId)?.voice, appearance_brief: String(asset?.appearance_brief ?? subject.description) };
    }
    try { return { voice: JSON.parse(row.voice_json), appearance_brief: row.appearance_brief }; } catch { return corrupt("歌手声音档案已损坏"); }
  }
  private latestSet(subjectId: string): SingerCandidateSet | null {
    const row = this.db.prepare("SELECT * FROM singer_candidate_sets WHERE subject_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(subjectId) as SetRow | undefined;
    if (row) return this.setOf(row);
    if (!this.store.hasTable('asset_generation_profiles')) return null;
    const asset = this.db.prepare('SELECT candidate_set_json FROM asset_generation_profiles WHERE asset_id=?').get(subjectId);
    if (!asset?.candidate_set_json) return null;
    const set = SingerCandidateSet.parse(JSON.parse(String(asset.candidate_set_json)));
    return { ...set, candidates: set.candidates.filter(item => !generatedOutputExpired(this.store,item.material_id)) };
  }
  private setOf(row: SetRow): SingerCandidateSet {
    try { return SingerCandidateSet.parse({ set_id: row.set_id, subject_id: row.subject_id, aspect: row.aspect, prompt_note: row.prompt_note, candidates: JSON.parse(row.candidates_json).filter((item: {material_id: string}) => !generatedOutputExpired(this.store, item.material_id)), created_at: row.created_at }); }
    catch { return corrupt("歌手候选图记录已损坏"); }
  }
  private confirmationOf(row: ConfirmationRow): SingerImageConfirmation {
    try { return SingerImageConfirmation.parse({ confirmation_id: row.confirmation_id, subject_id: row.subject_id, set_id: row.set_id, candidate_material_id: row.candidate_material_id, candidate_sha256: row.candidate_sha256, actor: JSON.parse(row.actor_json), created_at: row.created_at }); }
    catch { return corrupt("歌手形象确认记录已损坏"); }
  }
  /** The newest confirmation of the newest candidate set (a pick on an older set no longer counts once new candidates were registered). */
  private latestConfirmation(subjectId: string, setId: string): SingerImageConfirmation | null {
    const row = this.db.prepare("SELECT * FROM singer_image_confirmations WHERE subject_id=? AND set_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(subjectId, setId) as ConfirmationRow | undefined;
    return row ? this.confirmationOf(row) : null;
  }
  private cardOf(row: CardRow): SingerCard {
    try { return SingerCard.parse(JSON.parse(row.card_json)); } catch { return corrupt("人物规范卡记录已损坏"); }
  }
  latestCard(subjectId: string): SingerCard | null {
    if (!this.hasTables()) return null;
    const row = this.db.prepare("SELECT * FROM singer_cards WHERE subject_id=? ORDER BY version DESC LIMIT 1").get(subjectId) as CardRow | undefined;
    return row ? this.cardOf(row) : null;
  }
  cardVersion(subjectId: string, version: number): SingerCard | null {
    const row = this.db.prepare("SELECT * FROM singer_cards WHERE subject_id=? AND version=?").get(subjectId, version) as CardRow | undefined;
    return row ? this.cardOf(row) : null;
  }

  private build(subject: Subject): SingerView {
    const set = this.latestSet(subject.subject_id), confirmation = set ? this.latestConfirmation(subject.subject_id, set.set_id) : null, card = this.latestCard(subject.subject_id);
    // The card counts only while it is built on the current pick; new candidates and a new pick start the card again.
    const asset = this.store.hasTable('asset_generation_profiles') ? this.db.prepare('SELECT picked_material_id FROM asset_generation_profiles WHERE asset_id=?').get(subject.subject_id) : undefined;
    const identityPicked=confirmation?.candidate_material_id ?? (asset?.picked_material_id ? String(asset.picked_material_id) : null);
    const picked=identityPicked ? subject.cover_material_id&&imageFamily(this.store,identityPicked).some(image=>image.material_id===subject.cover_material_id) ? subject.cover_material_id : identityPicked : null;
    const cardCurrent = card !== null && picked !== null && card.front_portrait_material_id === picked;
    const state: SingerState = picked ? cardCurrent ? 'ready' : 'picked' : set ? 'awaiting_pick' : 'draft';
    const missing = state === "draft" ? ["候选形象图：填写共同特征，用 Krea 2 按指定数量生成不同人物与画风的候选"] : state === "awaiting_pick" ? ["你在人物资产中选定形象"]
      : state === "picked" ? ["人物规范卡：由 Agent 补全三视图或至少 3 张参考图，以及服装发型、年龄气质、主色调和可复用提示词"] : [];
    const profile = this.profile(subject.subject_id);
    const generation = singerGeneration(this.store, subject.subject_id, this.db.prepare('SELECT 1 FROM singer_profiles WHERE subject_id=?').get(subject.subject_id) ? 'singer_candidate_generations' : 'asset_candidate_generations');
    const generatedBrief = generation ? this.db.prepare("SELECT appearance_brief FROM singer_candidate_generations WHERE subject_id=? AND status='succeeded' AND COALESCE(json_extract(plan_json,'$[0].output_purpose'),'user')<>'debug' ORDER BY rowid DESC LIMIT 1").get(subject.subject_id)?.appearance_brief : null;
    return SingerView.parse({
      subject_id: subject.subject_id, name: subject.name, description: subject.description, roles: subject.roles.filter(role => role === SINGER_ROLE), state,
      voice: profile.voice, appearance_brief: typeof generatedBrief === 'string' ? generatedBrief : profile.appearance_brief, cover_material_id: picked ?? subject.cover_material_id,
      picked_material_id:identityPicked, candidate_set: set, image_confirmation: confirmation, card: cardCurrent ? card : null, missing, deleted_at: subject.deleted_at, created_at: subject.created_at, updated_at: subject.updated_at,
      generation,
    });
  }

  /** The agent registers the candidate portraits it generated (one or more images). A new set replaces the previous one for the pick. */
  registerCandidates(subjectId: string, raw: unknown): SingerCandidateSet {
    this.requireSinger(subjectId);
    if (!this.db.prepare('SELECT 1 FROM singer_profiles WHERE subject_id=?').get(subjectId)) return refuse('请使用人物资产的候选登记入口', '通过共享资产生成服务登记候选。');
    const input = RegisterSingerCandidatesInput.parse(raw);
    const candidates = input.candidates.map(candidate => ({ ...this.image(candidate.material_id), label: candidate.label, ...(candidate.tags ? { tags: candidate.tags } : {}) }));
    const previous = this.latestSet(subjectId);
    // The same request again returns the same set instead of piling up copies.
    if (previous && previous.aspect === input.aspect && previous.prompt_note === input.prompt_note && canonical(previous.candidates) === canonical(candidates)) return previous;
    const set = SingerCandidateSet.parse({ set_id: `singerset_${randomUUID()}`, subject_id: subjectId, aspect: input.aspect, prompt_note: input.prompt_note, candidates, created_at: this.stamp("singer_candidate_sets", subjectId) });
    this.db.prepare("INSERT INTO singer_candidate_sets (set_id,subject_id,aspect,prompt_note,candidates_json,created_at) VALUES (?,?,?,?,?,?)")
      .run(set.set_id, subjectId, set.aspect, set.prompt_note, canonical(set.candidates), set.created_at);
    return set;
  }
  /** created_at strictly increases per subject, so "newest" never depends on rowid ties. */
  private stamp(table: "singer_candidate_sets" | "singer_image_confirmations", subjectId: string): string {
    const newest = (this.db.prepare(`SELECT MAX(created_at) AS at FROM ${table} WHERE subject_id=?`).get(subjectId) as { at: string | null }).at;
    const now = new Date().toISOString();
    return newest && newest >= now ? new Date(Date.parse(newest) + 1).toISOString() : now;
  }

  /** The user's pick on the page (human-only route): the set and the picked candidate are the ones the user saw, and the set must still be the newest one. */
  confirmImage(subjectId: string, raw: unknown): SingerImageConfirmation {
    this.requireSinger(subjectId);
    if (!this.db.prepare('SELECT 1 FROM singer_profiles WHERE subject_id=?').get(subjectId)) return refuse('请在人物资产中确认形象', '使用人物资产的候选确认入口，原确认校验仍然适用。');
    const generation = singerGeneration(this.store, subjectId);
    if (generation && ['preparing', 'running'].includes(generation.status)) refuse('新一批候选正在生成', '等待本批次结束，再选定形象。');
    const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const keys = Object.keys(body);
    if (keys.some(key => key !== "set_id" && key !== "candidate_material_id") || typeof body.set_id !== "string" || typeof body.candidate_material_id !== "string")
      throw new PlatformError("VALIDATION_FAILED", "请求体只允许 set_id 与 candidate_material_id", "页面按钮只提交你看到的候选集和选中的那张。", 400);
    const set = this.latestSet(subjectId);
    if (!set || set.set_id !== body.set_id) throw new PlatformError("GRAPH_CONFLICT", "页面上的候选图已不是最新一组", "刷新人物资产后再选。", 409);
    const candidate = set.candidates.find(item => item.material_id === body.candidate_material_id);
    if (!candidate) throw new PlatformError("VALIDATION_FAILED", "选中的图片不在这组候选里", "只能选页面上列出的候选图。", 422);
    if (this.image(candidate.material_id).sha256 !== candidate.sha256) throw new PlatformError("GRAPH_CONFLICT", "候选图的内容已变化", "刷新页面后重选。", 409);
    const last = this.latestConfirmation(subjectId, set.set_id);
    if (last && last.candidate_material_id === candidate.material_id) return last;
    const record = SingerImageConfirmation.parse({
      confirmation_id: `singerconf_${randomUUID()}`, subject_id: subjectId, set_id: set.set_id, candidate_material_id: candidate.material_id, candidate_sha256: candidate.sha256,
      actor: { ...SINGER_IMAGE_ACTOR }, created_at: this.stamp("singer_image_confirmations", subjectId),
    });
    this.store.transaction(() => {
      this.db.prepare("INSERT INTO singer_image_confirmations (confirmation_id,subject_id,set_id,candidate_material_id,candidate_sha256,actor_json,created_at) VALUES (?,?,?,?,?,?,?)")
        .run(record.confirmation_id, subjectId, record.set_id, record.candidate_material_id, record.candidate_sha256, canonical(record.actor), record.created_at);
      this.db.prepare("INSERT OR IGNORE INTO material_asset_selections(material_id,created_at,category) VALUES (?,?,'person')").run(candidate.material_id, record.created_at);
      this.db.prepare("UPDATE materials_v2 SET retention_class='durable' WHERE material_id=?").run(candidate.material_id);
    });
    return record;
  }

  /** The agent completes the character card on the user's pick: the picked image is the front portrait; each save is a new card version. */
  putCard(subjectId: string, raw: unknown): SingerCard {
    this.requireSinger(subjectId);
    const input = SingerCardInput.parse(raw);
    const set = this.latestSet(subjectId), pick = set ? this.latestConfirmation(subjectId, set.set_id) : null;
    const asset = this.store.hasTable('asset_generation_profiles') ? this.db.prepare('SELECT picked_material_id FROM asset_generation_profiles WHERE asset_id=?').get(subjectId) : undefined;
    if (!pick && !asset?.picked_material_id) return refuse("还没有用户选定的人物形象", "先在人物资产中选定形象，再补全人物规范卡。");
    const front = this.image(this.get(subjectId).cover_material_id ?? pick?.candidate_material_id ?? String(asset!.picked_material_id));
    const references: SingerReference[] = [{ ...front, role: "front" }];
    if (input.three_view_material_id) references.push({ ...this.image(input.three_view_material_id), role: "three_view" });
    for (const materialId of input.reference_material_ids) references.push({ ...this.image(materialId), role: "reference" });
    if (new Set(references.map(reference => reference.material_id)).size !== references.length) throw new PlatformError("VALIDATION_FAILED", "人物规范卡里的图片不可重复", "三视图、参考图与正面照应是不同的图片。", 422);
    const previous = this.latestCard(subjectId), now = new Date().toISOString();
    const body = { subject_id: subjectId, front_portrait_material_id: front.material_id, front_portrait_sha256: front.sha256, three_view_material_id: input.three_view_material_id,
      reference_material_ids: input.reference_material_ids, outfit_hair: input.outfit_hair, age_temperament: input.age_temperament, voice: input.voice, main_colors: input.main_colors,
      reusable_prompt: input.reusable_prompt, references };
    if (previous) { const { version: _v, created_at: _c, ...old } = previous; if (canonical(old) === canonical(body)) return previous; }
    const card = SingerCard.parse({ ...body, version: (previous?.version ?? 0) + 1, created_at: previous && previous.created_at >= now ? new Date(Date.parse(previous.created_at) + 1).toISOString() : now });
    this.db.prepare("INSERT INTO singer_cards (subject_id,version,card_json,created_at) VALUES (?,?,?,?)").run(subjectId, card.version, canonical(card), card.created_at);
    if (input.voice && this.store.hasTable('asset_generation_profiles')) this.db.prepare('UPDATE asset_generation_profiles SET voice_json=? WHERE asset_id=?').run(canonical(input.voice),subjectId);
    // The subject mirrors the card (cover, references, colors) so every place that lists subjects sees the same singer. The card is the record; the mirror may lag.
    try { this.subjects.updateSubject(subjectId, { cover_material_id: front.material_id, material_ids: singerReferenceMaterialIds(card), traits: card.main_colors.slice(0, 8) }); } catch { /* mirror only */ }
    return card;
  }

  /** The singer a song may be matched to: undeleted, with a complete card on the current pick. */
  ready(subjectId: string): { view: SingerView; card: SingerCard } {
    const view = this.view(subjectId);
    if (view.state !== "ready" || !view.card) return refuse(`人物 ${view.name} 还没有可用的人物规范卡（${view.missing.join("；") || "状态 " + view.state}）`, "先让人物形象与人物规范卡到位，再匹配到歌曲。");
    return { view, card: view.card };
  }

  deleteSinger(subjectId: string): void { this.requireSinger(subjectId); this.subjects.deleteSubject(subjectId); }
  restoreSinger(subjectId: string): SingerView {
    this.requireSinger(subjectId, { includeDeleted: true });
    this.subjects.restoreSubject(subjectId);
    return this.view(subjectId);
  }
}
