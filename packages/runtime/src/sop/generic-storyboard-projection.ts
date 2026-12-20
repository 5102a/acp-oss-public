import { createHash } from 'node:crypto';
import { SopSegmentsDocument, StructuredProductionBible, type SopCloudPlan } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { projectA1VisualStyle, storyboardOwnsStylePort } from './character-identity.ts';

/**
 * The general storyboard projection of the drama SOP (docs/plans/production-autopilot-20261111.md section 9.3 step 5): one storyboard still per P1 segment, drawn by the three-reference graph
 * `sop-s1-three-ref` (character A, character B, scene) from what the run already accepted: the segment's action and camera (P1), the structured visual style (B0) and the approved role and scene
 * images (A1). This projection is mechanical: it cannot change the plan, judge an image or grant an exit. The plan builder runs it
 * before a plan is frozen, the producer runs it before any provider is admitted, and the producer's source check runs it again to prove the prompt it froze.
 *
 * The graph has one text port (`prompt`), so the storyboard contract owns the style port as well (`storyboardOwnsStylePort`): the port is bound to the P1 action and the style of the accepted
 * baseline is projected here, with the same function and contract the image tasks of A1 use.
 */
export const GENERIC_TWO_HANDER = 'generic-two-hander-v1' as const;
export type ThreeRefPort = 'character_a' | 'character_b' | 'scene';
export interface ThreeRefRole { port: ThreeRefPort; kind: 'character' | 'scene'; logical_id: string; state_id: string | null }
export interface StoryboardProjectionInput { project_id: string; planning_bytes: Buffer; planning_ref: { sha256: string }; assets_bytes: Buffer; baseline_bytes: Buffer }

type Task = SopCloudPlan['tasks'][number];
type Segment = SopSegmentsDocument['segments'][number];
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const decode = (bytes: Buffer) => new TextDecoder('utf8', { fatal: true }).decode(bytes);
function need(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(code); }

/**
 * Which accepted A1 asset each reference port of a segment shows: the segment's first character, its second character, the scene. A segment with one person shows the scene again on the second
 * port: the graph wants three images, and the same person on two ports tends to be drawn twice. A segment with more than two people is not a two-hander (the P1 shape check stops it earlier).
 */
export function threeRefRoles(segment: Pick<Segment, 'characters' | 'character_states' | 'scene_id'>): ThreeRefRole[] {
  need(segment.characters.length >= 1 && segment.characters.length <= 2, 'SOP_GENERIC_STORYBOARD_TWO_HANDER_ONLY');
  const person = (id: string): Omit<ThreeRefRole, 'port'> => ({ kind: 'character', logical_id: id, state_id: segment.character_states[id] ?? null });
  const scene: Omit<ThreeRefRole, 'port'> = { kind: 'scene', logical_id: segment.scene_id, state_id: null };
  const [a, b] = segment.characters;
  return [{ port: 'character_a', ...person(a!) }, { port: 'character_b', ...(b ? person(b) : scene) }, { port: 'scene', ...scene }];
}

const GENDER: Record<string, string> = { female: 'woman', male: 'man', nonbinary: 'person' };

/** The prompt of one storyboard task and the hash of everything it was derived from. Throws (a stable code) when the task does not match the accepted documents. */
export function projectGenericTwoHanderStoryboard(task: Task, input: StoryboardProjectionInput, raw: string): { prompt: string; contract_sha256: string } {
  const c = task.storyboard_contract;
  need(c?.projection === GENERIC_TWO_HANDER && c.port === 'prompt' && storyboardOwnsStylePort(task), 'SOP_GENERIC_STORYBOARD_PROJECTION_SCOPE');
  need(sha(input.planning_bytes) === input.planning_ref.sha256 && c.source_sha256 === input.planning_ref.sha256, 'SOP_GENERIC_STORYBOARD_PLANNING_SHA');
  const match = /^\/segments\/(0|[1-9]\d*)\/action$/.exec(c.source.pointer), planning = SopSegmentsDocument.parse(JSON.parse(decode(input.planning_bytes)));
  need(match && c.source.stage === 'P1' && c.source.slot === 'segments', 'SOP_GENERIC_STORYBOARD_SOURCE_POINTER');
  const segment = planning.segments[Number(match[1])];
  need(segment && segment.id === c.segment_id && segment.action === raw, 'SOP_GENERIC_STORYBOARD_ACCEPTED_ACTION_CHANGED');
  need(task.expected_outputs.length === 1 && task.expected_outputs[0]?.role === 'storyboard' && task.expected_outputs[0].segment_id === segment.id
    && task.input_bindings.some(b => b.port === c.port && snapshotHash(b.source) === snapshotHash(c.source)), 'SOP_GENERIC_STORYBOARD_CONTRACT_BINDING');

  const baseline = JSON.parse(decode(input.baseline_bytes)) as { production_bible?: { visual_style?: unknown } };
  const bible = StructuredProductionBible.parse(baseline.production_bible);
  const style = projectA1VisualStyle(task, input.baseline_bytes, JSON.stringify(baseline.production_bible?.visual_style));

  const assets = JSON.parse(decode(input.assets_bytes)) as { schema?: unknown; bindings?: Array<{ kind?: unknown; logical_id?: unknown; state_id?: unknown; artifact?: { sha256?: unknown } }> };
  need(assets?.schema === 'drama-sop-assets-v1' && Array.isArray(assets.bindings), 'SOP_GENERIC_STORYBOARD_ACCEPTED_ASSETS');
  const roles = threeRefRoles(segment);
  need(task.input_bindings.length === roles.length + 1, 'SOP_GENERIC_STORYBOARD_UNEXPECTED_BINDING');
  const physical = roles.map(role => {
    const binding = task.input_bindings.find(b => b.port === role.port), m = binding && /^\/bindings\/(0|[1-9]\d*)\/artifact$/.exec(binding.source.pointer ?? ''), asset = m ? assets.bindings![Number(m[1])] : undefined;
    need(binding?.source.stage === 'A1' && binding.source.slot === 'assets' && asset?.kind === role.kind && asset.logical_id === role.logical_id
      && (role.kind !== 'character' || asset.state_id === role.state_id) && typeof asset.artifact?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(asset.artifact.sha256), 'SOP_GENERIC_STORYBOARD_REFERENCE_ROLE_MAPPING');
    return { ...role, artifact: asset.artifact };
  });

  const who = (id: string): string => {
    const character = bible.characters.find(item => item.name === id);
    need(character, 'SOP_GENERIC_STORYBOARD_CHARACTER_NOT_IN_BIBLE');
    return `${id}, a ${character.age_years}-year-old ${GENDER[character.gender!] ?? 'person'}`;
  };
  const [first, second, place] = physical as unknown as [ThreeRefRole, ThreeRefRole, ThreeRefRole];
  const people = segment.characters.map(who);
  const prompt = [
    `Render ONE unified full-bleed cinematic photograph for segment ${segment.id}: the opening instant of a single unbroken shot captured through one camera lens in one continuous 3D space, edge-to-edge full frame in the accepted visual style, with clean unobstructed edges and no captions or readable text. Reference numbers identify input images and are instructions only.`,
    style.prompt,
    `Reference image 1: the approved look of ${who(first.logical_id)} (${first.state_id} state); keep the face, hair, build and costume.`,
    second.kind === 'character'
      ? `Reference image 2: the approved look of ${who(second.logical_id)} (${second.state_id} state); keep the face, hair, build and costume.`
      : `Reference image 2: the same approved location as reference image 3, repeated; it adds no person.`,
    `Reference image 3: the approved location ${place.logical_id}; keep its architecture, light and palette.`,
    `Exactly ${people.length === 1 ? 'one person' : 'two people'} in frame: ${people.join('; ')}. No other people.`,
    `Accepted P1 action, unchanged: ${segment.action}`,
    `Accepted P1 camera, unchanged: ${segment.camera}`,
  ].join('\n');
  return { prompt, contract_sha256: snapshotHash({ projection: GENERIC_TWO_HANDER, contract: c, style_contract: task.style_contract, planning_sha256: input.planning_ref.sha256, baseline_sha256: sha(input.baseline_bytes),
    assets_sha256: sha(input.assets_bytes), style_sha256: style.style_sha256, physical, prompt }) };
}
