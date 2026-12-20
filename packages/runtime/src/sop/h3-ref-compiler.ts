import { createHash } from 'node:crypto';
import { SopPlannedSegment, type SopSegmentsDocument, type DramaSopArtifactRef } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
export const H3_REF_COMPILER = 'h3-ref-legacy-syntax-v1' as const;
type Segment = SopSegmentsDocument['segments'][number];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const fail = (s: string): never => { throw Error('SOP_R1_COMPILER_' + s); };
export type H3PromptEdit = {
    code: string;
    start: number;
    end: number;
    before: string;
    after: string;
};
/** A deliberately bounded syntax translator. No rewritten prose, inferred
 * speaker, changed spoken bytes, model request or relaxed validator. */
export function compileH3RefPrompt(raw: Segment, source: DramaSopArtifactRef) {
    const segment = SopPlannedSegment.parse(raw), text = segment.prompt, changes: H3PromptEdit[] = [];
    const headers = [...text.matchAll(/^([a-z_]+):[ \t]*\n/gm)];
    if (snapshotHash(headers.map(m => m[1])) !== snapshotHash(['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music']))
        fail('HEADERS');
    const values = headers.map((h, i) => ({ start: h.index! + h[0].length, end: headers[i + 1]?.index ?? text.length }));
    const defs = text.slice(values[0]!.start, values[0]!.end), subjects = new Map<string, number>(), pictures = new Map<string, number>();
    const subjectLines = [...defs.matchAll(/^<Subject ([1-9]\d*)> is (.+)$/gm)];
    if (subjectLines.length !== segment.characters.length)
        fail('SUBJECT_MAP');
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const retBlock = text.slice(values[2]!.start, values[2]!.end);
    const detailBlock = text.slice(values[3]!.start, values[3]!.end);
    const picRetLine = (picNum: number) => retBlock.split('\n').find(l => l.startsWith(`<Picture ${picNum}>`)) ?? '';
    const subjectNumsSequential = subjectLines.every((m, idx) => Number(m[1]) === idx + 1);
    for (const [lineIdx, m] of subjectLines.entries()) {
        const num = Number(m[1]), body = m[2]!.trim();
        const exact = /^([A-Za-z][A-Za-z0-9_-]*)\.$/.exec(body);
        let charId: string | null = exact ? exact[1]! : null;
        if (!charId || !segment.characters.includes(charId)) {
            const matched = segment.characters.filter(id => new RegExp(`(?<![A-Za-z0-9_-])${esc(id)}(?![A-Za-z0-9_-])`).test(body));
            if (matched.length === 1) {
                charId = matched[0]!;
            } else if (matched.length > 1) {
                fail('SUBJECT_AMBIGUOUS');
            } else {
                // Fall back to unambiguous proper-name match against each character's <Picture (i+2)> retention line
                const nameMatch = /^([A-Z][A-Za-z0-9'-]*(?:\s+[A-Z][A-Za-z0-9'-]*){0,2})(?=[\s.,;:(-]|$)/.exec(body);
                const alias = nameMatch?.[1]?.trim();
                const byPic = alias
                    ? segment.characters.filter((_, idx) => new RegExp(`(?<![A-Za-z0-9_-])${esc(alias)}(?![A-Za-z0-9_-])`).test(picRetLine(idx + 2)))
                    : [];
                if (byPic.length === 1) {
                    charId = byPic[0]!;
                } else if (byPic.length > 1) {
                    fail('SUBJECT_AMBIGUOUS');
                } else {
                    // Fall back to explicit speaker binding `<Subject N> (S{k})` in detailed_description (where S{k} === speakers[k-1])
                    const spkHits = [...detailBlock.matchAll(new RegExp(`<Subject ${num}>\\s*\\(S([1-9]\\d*)\\)`, 'g'))]
                        .map(sm => segment.speakers[Number(sm[1]) - 1])
                        .filter((s): s is string => typeof s === 'string' && segment.characters.includes(s));
                    const uniqueSpk = [...new Set(spkHits)];
                    if (uniqueSpk.length === 1) {
                        charId = uniqueSpk[0]!;
                    } else if (uniqueSpk.length > 1) {
                        fail('SUBJECT_AMBIGUOUS');
                    } else if (subjectNumsSequential && segment.characters[lineIdx]) {
                        // Sequential <Subject 1..N> declaration with display names maps 1:1 to frozen segment.characters order
                        charId = segment.characters[lineIdx]!;
                    } else {
                        fail('SUBJECT_MAP');
                    }
                }
            }
        }
        if (!charId || subjects.has(charId) || [...subjects.values()].includes(num))
            fail('SUBJECT_AMBIGUOUS');
        subjects.set(charId!, num);
    }
    if (segment.characters.some(id => !subjects.has(id)))
        fail('SUBJECT_MAP');
    for (const [i, id] of segment.characters.entries()) {
        const n = i + 2, state = segment.character_states[id], line = `<Picture ${n}> is character ${id} in ${state} state.`;
        if (!defs.split('\n').includes(line))
            fail('CHARACTER_PICTURE_MAP');
        pictures.set(id, n);
    }
    if (!defs.split('\n').includes(`<Picture 1> is storyboard ${segment.id}.`) || !defs.split('\n').includes(`<Picture ${segment.characters.length + 2}> is scene ${segment.scene_id}.`))
        fail('PICTURE_MAP');
    const audioLines = [...defs.matchAll(/^<Audio ([1-9]\d*)> is the voice-timbre reference for ([A-Za-z][A-Za-z0-9_-]*) \(S([1-9]\d*)\)\.[ \t]*$/gm)];
    if (audioLines.length !== segment.speakers.length || audioLines.some((m, i) => Number(m[1]) !== i + 1 || Number(m[3]) !== i + 1 || m[2] !== segment.speakers[i]))
        fail('AUDIO_MAP');
    const order = [...new Set(segment.dialogue.map(d => d.speaker))];
    if (snapshotHash(order) !== snapshotHash(segment.speakers))
        fail('FIRST_SPEAKER_ORDER');
    const edit = (code: string, start: number, end: number, after: string) => { const before = text.slice(start, end); if (before !== after)
        changes.push({ code, start, end, before, after }); };
    const summary = values[1]!;
    // A prompt that P1 already wrote in the registered H3 syntax (the summary opens with the task prefix: the P1 producer holds every prompt to the registered AST with
    // `validateSopRefPrompt`) is taken as it is. Nothing is rewritten; only the frozen speaker binding of each spoken line is checked, and R1 validates the registered AST again.
    // The legacy source syntax below is translated exactly as before.
    if (text.slice(summary.start, summary.end).trimStart().startsWith('['))
        return closure(segment, text, text, registeredBindingChecks(segment, text.slice(values[3]!.start, values[3]!.end), subjects), source);
    edit('task_prefix', summary.start, summary.start, '[reference generation' + (segment.speakers.length ? ' + audio reference' : '') + '] ');
    const ret = values[2]!, retText = text.slice(ret.start, ret.end), seen = new Set<string>();
    for (const m of retText.matchAll(/[^\n]+/g)) {
        if (!m[0].trim())
            continue;
        const parsed = /^<(Picture|Audio) ([1-9]\d*)> is (fully_preserved|reference) for (.+)$/.exec(m[0]);
        if (!parsed)
            fail('RETENTION_UNSUPPORTED');
        const [, kind, n, relation, description] = parsed!, key = `${kind} ${n}`;
        if (seen.has(key))
            fail('RETENTION_DUPLICATE');
        seen.add(key);
        const index = Number(n);
        if (kind === 'Picture' && (index < 1 || index > segment.characters.length + 2))
            fail('RETENTION_TARGET');
        if (kind === 'Audio' && (index < 1 || index > segment.speakers.length || relation !== 'reference'))
            fail('RETENTION_AUDIO');
        if (kind === 'Picture' && relation === 'reference' && index !== 1)
            fail('VISUAL_REFERENCE_UNSUPPORTED');
        const marker = kind === 'Audio' ? 'reference' : 'fully_preserved', scope = kind === 'Picture' && index === 1 ? ' (initial-frame framing, composition and camera-blocking reference purpose only; no whole-video movement or pixel-copy constraint)' : '';
        edit('retention_syntax', ret.start + m.index!, ret.start + m.index! + m[0].length, `<${kind} ${n}>${scope}: ${marker} - ${description}`);
    }
    if (seen.size !== segment.characters.length + 2 + segment.speakers.length)
        fail('RETENTION_COVERAGE');
    edit('subject_retention_binding', ret.end, ret.end, segment.characters.map(id => `<Subject ${subjects.get(id)}> (identity, appearance and clothing only; no behavior transfer): fully_preserved - ${id}; the same declared identity, appearance and clothing attributes as <Picture ${pictures.get(id)}>.`).join('\n') + '\n');
    const detail = values[3]!, body = text.slice(detail.start, detail.end), dialogues = [...body.matchAll(/<d>\[Chinese\]([^]*?)<\/d>/g)];
    if (dialogues.length !== segment.dialogue.length || (body.match(/<d>/g)?.length ?? 0) !== dialogues.length)
        fail('DIALOGUE_COUNT');
    let previous = 0;
    for (const [i, m] of dialogues.entries()) {
        const d = segment.dialogue[i]!;
        if (m[1]!.trim() !== d.text.trim())
            fail('DIALOGUE_BYTES');
        const prior = body.slice(previous, m.index), expectedSubject = subjects.get(d.speaker)!, expectedSpeaker = segment.speakers.indexOf(d.speaker) + 1;
        const explicit = [...prior.matchAll(/\(S([1-9]\d*(?:,S[1-9]\d*)*)\)/g)];
        if (explicit.length && explicit.at(-1)![1] !== String(expectedSpeaker))
            fail('EXPLICIT_SPEAKER_CONFLICT');
        const pairs = [...prior.matchAll(/<Subject ([1-9]\d*)>\s*\(S([1-9]\d*)\)/g)];
        if (pairs.length && (Number(pairs.at(-1)![1]) !== expectedSubject || Number(pairs.at(-1)![2]) !== expectedSpeaker))
            fail('EXPLICIT_SUBJECT_SPEAKER_CONFLICT');
        edit('frozen_dialogue_speaker_binding', detail.start + m.index!, detail.start + m.index!, `<Subject ${subjects.get(d.speaker)}> (S${segment.speakers.indexOf(d.speaker) + 1}) `);
        previous = m.index! + m[0].length;
    }
    const ordered = changes.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < ordered.length; i++)
        if (ordered[i]!.start < ordered[i - 1]!.end)
            fail('OVERLAPPING_EDITS');
    let compiled = text;
    for (const e of [...ordered].reverse())
        compiled = compiled.slice(0, e.start) + e.after + compiled.slice(e.end);
    return closure(segment, text, compiled, ordered, source);
}
function closure(segment: Segment, text: string, compiled: string, changes: H3PromptEdit[], source: DramaSopArtifactRef) {
    return { source_prompt: text, compiled_prompt: compiled, prompt_compilation: { transform_version: H3_REF_COMPILER, offset_units: "utf16_code_units", scope: "syntax_transform_and_frozen_binding_not_semantic_or_media_acceptance", speaker_binding_basis: "frozen_p1_dialogue_order_exact_text_not_prose_inference", source_planning: source, source_segment_sha256: snapshotHash(segment), source_prompt_sha256: sha(text), compiled_prompt_sha256: sha(compiled), changes } };
}
/** A registered-syntax prompt: every spoken line is the frozen P1 line in order, and the last explicit speaker label before it (`(Sn)`; `<Subject m> (Sn)` when written) is that line's frozen speaker. No edits. */
function registeredBindingChecks(segment: Segment, body: string, subjects: ReadonlyMap<string, number>): H3PromptEdit[] {
    const dialogues = [...body.matchAll(/<d>\[Chinese\]([^]*?)<\/d>/g)];
    if (dialogues.length !== segment.dialogue.length || (body.match(/<d>/g)?.length ?? 0) !== dialogues.length)
        fail('DIALOGUE_COUNT');
    let previous = 0;
    for (const [i, m] of dialogues.entries()) {
        const d = segment.dialogue[i]!, prior = body.slice(previous, m.index), speaker = segment.speakers.indexOf(d.speaker) + 1;
        if (m[1]!.trim() !== d.text.trim())
            fail('DIALOGUE_BYTES');
        const explicit = [...prior.matchAll(/\(S([1-9]\d*(?:,S[1-9]\d*)*)\)/g)];
        if (!explicit.length || explicit.at(-1)![1] !== String(speaker))
            fail('REGISTERED_SPEAKER_BINDING');
        const pairs = [...prior.matchAll(/<Subject ([1-9]\d*)>\s*\(S([1-9]\d*)\)/g)];
        if (pairs.length && (Number(pairs.at(-1)![1]) !== subjects.get(d.speaker) || Number(pairs.at(-1)![2]) !== speaker))
            fail('EXPLICIT_SUBJECT_SPEAKER_CONFLICT');
        previous = m.index! + m[0].length;
    }
    return [];
}
export function verifyH3CompiledSegment(document: Record<string, unknown>, segment: Segment, source: DramaSopArtifactRef) { const expected = compileH3RefPrompt(segment, source); if (document.prompt !== expected.compiled_prompt || snapshotHash({ source_prompt: document.source_prompt, compiled_prompt: document.compiled_prompt, prompt_compilation: document.prompt_compilation }) !== snapshotHash(expected))
    fail('COMPILED_CLOSURE_CHANGED'); for (const [key, value] of Object.entries(segment)) {
    if (key === 'prompt')
        continue;
    if (snapshotHash(document[key]) !== snapshotHash(value))
        fail('ACCEPTED_SEGMENT_CHANGED');
} }
