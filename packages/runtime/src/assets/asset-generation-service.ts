import {imageFamily} from './asset-image-versions.ts';
import { generatedOutputExpired } from './generated-output-retention.ts';
import { randomUUID } from 'node:crypto';
import { AssetImageVersions, SelectAssetImageVersionInput, AssetGenerationView, CreateAssetGenerationInput, CreateSingerImageConfirmationInput, PlatformError, RegisterSingerCandidatesInput, SingerCandidateSet, type SingerVoice } from '@acp/contract';
import type { Store } from '../db.ts';
import type { SingerService } from './singer-service.ts';
import type { SubjectService } from './subject-service.ts';
import { candidateGeneration } from './candidate-generation.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';

/** Asset-specific persistence; scheduling, prompts and the picker remain shared with singers. */
export class AssetGenerationService {
  constructor(private readonly store: Store, private readonly subjects: SubjectService, private readonly singers: SingerService, private readonly resolveImage?: (id:string)=>void) {}
  private get db() { return this.store.db; }
  usesLegacyCandidates(id: string) { return Boolean(this.db.prepare('SELECT 1 FROM singer_profiles WHERE subject_id=?').get(id)); }
  /**
   * A debug profile (output_purpose 'debug') is a hidden working profile: no subject, so no person entry and no asset item; it is read by id only
   * and every batch on it is debug (product-spec 9.3). `idempotency_key`: the same key and content return the same profile, other content is refused.
   */
  /** The rules of 生成音色 that need no model: checked before the voice is designed, so a refused request costs nothing. */
  static checkVoiceRequest(input: { category: string; voice?: unknown; generate_voice?: unknown }): void {
    if (!input.generate_voice) return;
    if (input.category !== 'person') throw new PlatformError('VALIDATION_FAILED', '只有人物资产可以生成音色', '去掉 generate_voice，或把分类改为人物。', 422);
    if (input.voice) throw new PlatformError('VALIDATION_FAILED', 'voice 与 generate_voice 只能给一个', '完整的声音设定放在 voice；要让系统推断，就把已确定的项放进 generate_voice。', 422);
  }
  /** True when this idempotency key already made a profile: the replay returns it (or is refused) without designing a voice again. */
  hasRequestKey(key: string | undefined): boolean { return Boolean(key && this.db.prepare('SELECT 1 FROM asset_generation_profiles WHERE request_key=?').get(key)); }
  /** `designed`: the voice the text model designed for a `generate_voice` request (the request's own fields already in it). The idempotency digest covers the request, not the designed result. */
  create(raw: unknown, designed?: SingerVoice): AssetGenerationView {
    const input = CreateAssetGenerationInput.parse(raw), { idempotency_key: key, ...content } = input, digest = key ? snapshotHash(content) : null;
    const debug = input.output_purpose === 'debug';
    AssetGenerationService.checkVoiceRequest(input);
    return this.store.transaction(() => {
      if (key) {
        const old = this.db.prepare('SELECT asset_id,request_sha256 FROM asset_generation_profiles WHERE request_key=?').get(key);
        if (old) {
          if (old.request_sha256 !== digest) throw new PlatformError('IDEMPOTENCY_CONFLICT', '同一个创建请求键的内容已改变', '读取原档案（asset-generation get），新的内容使用新键。', 409);
          return this.get(String(old.asset_id));
        }
      }
      if (input.generate_voice && !designed) throw new PlatformError('ADAPTER_UNAVAILABLE', '音色还没有生成', '重新提交；档案尚未创建。', 503);
      const voice = input.voice ?? designed;
      const subject = !debug && ['person', 'animal', 'object'].includes(input.category) ? this.subjects.createSubject({ name: input.name, kind: input.category as 'person' | 'animal' | 'object', description: input.description, material_ids: [], traits: [], cover_material_id: null, voice_material_id: null }) : null;
      const id = subject?.subject_id ?? `asset_${randomUUID()}`, now = new Date().toISOString();
      this.db.prepare('INSERT INTO asset_generation_profiles(asset_id,category,name,description,appearance_brief,subject_id,created_at,updated_at,voice_json,output_purpose,request_key,request_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, input.category, input.name, input.description, input.appearance_brief, subject?.subject_id ?? null, now, now, voice ? JSON.stringify(voice) : null, debug ? 'debug' : 'user', key ?? null, digest);
      return this.get(id);
    });
  }
  get(id: string): AssetGenerationView {
    if (this.usesLegacyCandidates(id)) {
      const singer = this.singers.get(id);
      return AssetGenerationView.parse({ asset_id: id, category: 'person', name: singer.name, description: singer.description, appearance_brief: singer.appearance_brief,
        current_material_id:singer.cover_material_id, candidate_set: singer.candidate_set, generation: singer.generation ?? null, picked_material_id: singer.image_confirmation?.candidate_material_id ?? null, voice: singer.voice });
    }
    const row = this.db.prepare('SELECT * FROM asset_generation_profiles WHERE asset_id=?').get(id);
    const subject = !row || row.subject_id ? this.subjects.getSubject(id) : null;
    if (row?.deleted_at) throw new PlatformError('SUBJECT_NOT_FOUND', '资产档案已移除', '从已移除档案中恢复。', 404);
    return AssetGenerationView.parse({ asset_id: id, category: row?.category ?? subject!.kind, name: subject?.name ?? row!.name, description: subject?.description ?? row!.description,
      current_material_id:subject?.cover_material_id??row?.picked_material_id??null, appearance_brief: row?.appearance_brief ?? [subject!.description, ...subject!.traits].filter(Boolean).join('；').slice(0, 1000),
      candidate_set: row?.candidate_set_json ? { ...JSON.parse(String(row.candidate_set_json)), candidates: JSON.parse(String(row.candidate_set_json)).candidates.filter((item: {material_id: string}) => !generatedOutputExpired(this.store, item.material_id)) } : null, generation: candidateGeneration(this.store, id, 'asset_candidate_generations'), picked_material_id: row?.picked_material_id ?? null, voice: row?.voice_json ? JSON.parse(String(row.voice_json)) : undefined, output_purpose: row?.output_purpose === 'debug' ? 'debug' : 'user' });
  }
  /** Old profiles join lazily on an explicit write; reading never rewrites their history. */
  ensure(id: string): void {
    const view = this.get(id);
    if (this.usesLegacyCandidates(id) || this.db.prepare('SELECT 1 FROM asset_generation_profiles WHERE asset_id=?').get(id)) return;
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO asset_generation_profiles(asset_id,category,name,description,appearance_brief,subject_id,created_at,updated_at,voice_json) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, view.category, view.name, view.description, view.appearance_brief, id, now, now, view.voice ? JSON.stringify(view.voice) : null);
  }
  owner(id: string) { const view = this.get(id); return { ...view, image_confirmation: view.picked_material_id }; }
  private image(id: string) {
    const material = this.store.getMaterialV2(id);
    if (generatedOutputExpired(this.store, id)) throw new PlatformError('MATERIAL_NOT_FOUND', '候选已到期清理', '重新生成候选后再选择。', 410);
    if (!material || material.type_id !== 'image' || !material.mime_type.startsWith('image/')) throw new PlatformError('VALIDATION_FAILED', '候选必须是已登记的图片素材', '选择当前批次的有效图片。', 422);
    return { material_id: material.material_id, sha256: material.sha256 };
  }
  registerCandidates(id: string, raw: unknown) {
    const input = RegisterSingerCandidatesInput.parse(raw), view = this.get(id);
    const candidates = input.candidates.map(item => ({ ...this.image(item.material_id), label: item.label, ...(item.tags ? { tags: item.tags } : {}) }));
    if (new Set(candidates.map(item => item.sha256)).size !== candidates.length) throw new PlatformError('GRAPH_CONFLICT', '本批出现重复图片', '原候选保留，检查生成结果后重试。', 409);
    const set = SingerCandidateSet.parse({ ...input, candidates, set_id: `assetset_${randomUUID()}`, subject_id: id, created_at: new Date().toISOString() });
    this.db.prepare('UPDATE asset_generation_profiles SET candidate_set_json=?,appearance_brief=?,updated_at=? WHERE asset_id=?')
      .run(JSON.stringify(set), view.generation?.appearance_brief ?? view.appearance_brief, set.created_at, id);
    return set;
  }
  confirm(id: string, raw: unknown): AssetGenerationView {
    const input = CreateSingerImageConfirmationInput.parse(raw), view = this.get(id);
    if (this.usesLegacyCandidates(id)) { this.singers.confirmImage(id, input); return this.get(id); }
    if (['preparing','running'].includes(view.generation?.status ?? '')) throw new PlatformError('GRAPH_CONFLICT', '本批候选仍在生成', '完成后再选择。', 409);
    const set = view.candidate_set, candidate = set?.candidates.find(item => item.material_id === input.candidate_material_id);
    if (!set || set.set_id !== input.set_id || !candidate || this.image(candidate.material_id).sha256 !== candidate.sha256)
      throw new PlatformError('GRAPH_CONFLICT', '候选批次或图片已变化', '刷新当前候选再选择。', 409);
    if (view.picked_material_id === candidate.material_id) return view;
    this.store.transaction(() => {
      this.db.prepare('UPDATE asset_generation_profiles SET picked_material_id=?,updated_at=? WHERE asset_id=?').run(candidate.material_id, new Date().toISOString(), id);
      this.db.prepare('INSERT INTO material_asset_selections(material_id,category,created_at) VALUES (?,?,?) ON CONFLICT(material_id) DO UPDATE SET category=excluded.category').run(candidate.material_id, view.category, new Date().toISOString());
      this.db.prepare("UPDATE materials_v2 SET retention_class='durable' WHERE material_id=?").run(candidate.material_id);
      if (this.db.prepare('SELECT subject_id FROM asset_generation_profiles WHERE asset_id=?').get(id)?.subject_id) {
        const subject = this.subjects.getSubject(id);
        this.subjects.updateSubject(id, { cover_material_id: candidate.material_id, material_ids: [...new Set([...subject.material_ids, candidate.material_id])] });
      }
    });
    return this.get(id);
  }
  imageVersions(id:string):AssetImageVersions {
    const asset=this.get(id),subject=this.subjects.getSubject(id);
    if(asset.category!=='person')throw new PlatformError('VALIDATION_FAILED','当前只支持人物图片版本','从人物档案打开版本列表。',422);
    const root=subject.cover_material_id??asset.picked_material_id,current=root;
    const images=root?imageFamily(this.store,root):[],unique=new Map<string,typeof images[number]>();
    for(const image of images){const old=unique.get(image.sha256);if(!old||image.material_id===current||!old.available&&image.available)unique.set(image.sha256,{...image,kind:image.kind==='original'&&old?old.kind:image.kind});}
    return AssetImageVersions.parse({asset_id:id,subject_version:subject.version,current_material_id:current,versions:[...unique.values()].map(image=>{let available=!!image.available;try{if(available)this.resolveImage?.(image.material_id);}catch{available=false;}return {...image,available};})});
  }
  selectImageVersion(id:string,raw:unknown):AssetImageVersions {
    const input=SelectAssetImageVersionInput.parse(raw);
    return this.store.transaction(()=>{
      const view=this.imageVersions(id),choice=view.versions.find(v=>v.material_id===input.material_id);
      if(view.subject_version!==input.expected_subject_version)throw new PlatformError('GRAPH_CONFLICT','人物档案已变化','刷新版本列表，核对后重新确认。',409);
      if(!choice?.available)throw new PlatformError('VALIDATION_FAILED','该图片不属于本人物或已不可用','从本档案可用版本中选择。',422);
      if(view.current_material_id===choice.material_id)return view;
      const subject=this.subjects.getSubject(id),family=imageFamily(this.store,choice.material_id),ids=new Set(family.map(v=>v.material_id)),now=new Date().toISOString();
      for(const image of family.filter(v=>v.available)){
        this.db.prepare("UPDATE materials_v2 SET retention_class='durable' WHERE material_id=?").run(image.material_id);
        this.db.prepare('UPDATE generated_output_retention SET preserved_at=COALESCE(preserved_at,?) WHERE material_id=? AND expired_at IS NULL').run(now,image.material_id);
      }
      this.db.prepare("INSERT INTO material_asset_selections(material_id,category,created_at) VALUES(?,'person',?) ON CONFLICT(material_id) DO NOTHING").run(choice.material_id,now);
      this.subjects.updateSubject(id,{cover_material_id:choice.material_id,material_ids:[choice.material_id,...subject.material_ids.filter(material=>!ids.has(material))]});
      return this.imageVersions(id);
    });
  }
  remove(id: string): void {
    const view = this.get(id);
    if (['preparing','running'].includes(view.generation?.status ?? '')) throw new PlatformError('GRAPH_CONFLICT', '候选仍在生成', '完成后再移除档案。', 409);
    if (id.startsWith('subj_')) this.subjects.deleteSubject(id);
    else this.db.prepare('UPDATE asset_generation_profiles SET deleted_at=? WHERE asset_id=?').run(new Date().toISOString(), id);
  }
  restore(id: string): void {
    if (id.startsWith('subj_')) this.subjects.restoreSubject(id);
    else if (!this.db.prepare('UPDATE asset_generation_profiles SET deleted_at=NULL WHERE asset_id=? AND deleted_at IS NOT NULL').run(id).changes)
      throw new PlatformError('SUBJECT_NOT_FOUND', '没有可恢复的档案', '刷新已移除档案列表。', 404);
  }
}
