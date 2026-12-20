import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { SongCreativeEvidence, creativeWriterResponseRef } from '@acp/contract/music';
import type { Target } from './create-core.ts';
import { fromRecorded, sha256 } from './create-util.ts';

type Ref = { path: string; sha256: string };
const json = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ''));
const safeRelative = (root: string, file: string): string => {
  const path = relative(realpathSync(root), realpathSync(file));
  if (!path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw Error('创作证据不能越出当前 creative 目录');
  return path.replaceAll('\\', '/');
};

/** Only the reviewer references named by the receipt, never arbitrary files found in the run folder. */
export function collectConsensusEvidence(target: Target, dossier: any): SongCreativeEvidence['files'] {
  safeRelative(target.runRoot, target.creative);
  const files = new Map<string, string>();
  const add = (ref: Ref) => {
    if (!ref || typeof ref.path !== 'string' || isAbsolute(ref.path) || ref.path.split(/[\\/]/).includes('..')) throw Error('评审证据须为 creative 内的相对路径');
    const path = resolve(target.creative, ref.path), local = safeRelative(target.creative, path);
    if (!/^(?:best_of(?:\.draft)?\.json|consensus\/(?:history\/[A-Za-z0-9_.-]+\/)?(?:[A-Za-z0-9_.:-]+-(?:independent_proposal|cross_review|final_review|approval)\.json|creative__creative-dossier\.unfrozen\.json))$/.test(local)) throw Error('评审引用不是允许的原回执或轮次档案');
    if (statSync(path).size > 2 * 1024 * 1024) throw Error('评审证据过大');
    const text = readFileSync(path, 'utf8');
    if (sha256(text) !== ref.sha256) throw Error('评审证据摘要已改变');
    files.set(ref.path, text);
    return json(text);
  };
  const consensus = dossier.production_intent?.creative_consensus;
  for (const participant of consensus?.participants ?? []) for (const key of ['independent_proposal', 'cross_review', 'approval']) if (participant[key]) add(participant[key]);
  for (const ref of consensus?.final_reviews ?? []) add(ref);
  if (consensus?.best_of) {
    const best = add(consensus.best_of);
    for (const round of best.rounds ?? []) {
      add(round.dossier);
      for (const ref of [...(round.final_reviews ?? []), ...(round.approvals ?? [])]) add(ref);
    }
  }
  return [...files].map(([path, content]) => ({ path, content }));
}

/** A bounded CAS package of the original run files. No symlink escape, configs, secrets or directory sweep. */
export function collectFreezeEvidence(target: Target, repo: string): SongCreativeEvidence {
  safeRelative(target.runRoot, target.creative);
  const dossierPath = join(target.creative, 'creative-dossier.json'), receiptPath = join(target.creative, 'freeze-receipt.json');
  const readOwn = (file: string, max = 4 * 1024 * 1024) => {
    safeRelative(target.creative, file);
    if (statSync(file).size > max) throw Error('创作证据文件过大');
    return readFileSync(file, 'utf8');
  };
  const dossier = readOwn(dossierPath), frozen = json(dossier), freeze_receipt = readOwn(receiptPath), receipt = json(freeze_receipt);
  const files = collectConsensusEvidence(target, frozen);
  const collectWriter = (doc: any) => {
    const original = creativeWriterResponseRef(doc) as Ref, name = basename(String(original?.path ?? '')), host = !!doc.source_records?.host_agent_response;
    if (!/^(?:final|revise)(?:-r\d+)?(?:-\d+)?-response\.json$/.test(name)) throw Error('创作档案缺少原始 OMP 定稿');
    const directory = host ? 'host' : 'omp';
    if (realpathSync(fromRecorded(original.path, repo)) !== realpathSync(join(target.creative, directory, name))) throw Error('主创原文引用不属于本次运行');
    const label = name.replace(/-response\.json$/, '');
    const refs = Object.fromEntries(Object.entries(host ? { response: 'response.json', record: 'author.json' } : { response: 'response.json', run: 'run.json', proof: 'model-proof.json', prompt: 'prompt.txt', events: 'events.jsonl' }).map(([kind, suffix]) => {
      const path = `${directory}/${label}-${suffix}`, content = readOwn(join(target.creative, path));
      if (!files.some(file => file.path === path)) files.push({ path, content });
      return [kind, { path, sha256: sha256(content) }];
    }));
    return host ? { kind: 'host_agent', ...refs } : refs;
  };
  const writer = collectWriter(frozen), consensus = frozen.production_intent?.creative_consensus;
  if (consensus?.best_of) {
    const best = json(files.find(file => file.path === consensus.best_of.path)!.content);
    for (const round of best.rounds) collectWriter(json(files.find(file => file.path === round.dossier.path)!.content));
  }
  const consensusPath = join(target.consensus, 'creative_consensus.json');
  if (realpathSync(fromRecorded(receipt.consensus.path, repo)) !== realpathSync(consensusPath)) throw Error('冻结回执的共识引用不属于本次运行');
  files.push({ path: receipt.consensus.path, content: readOwn(consensusPath) });
  const result = SongCreativeEvidence.parse({ schema: 'acp-song-creative-evidence-v1', dossier, freeze_receipt, writer, files });
  if (Buffer.byteLength(JSON.stringify(result)) > 16 * 1024 * 1024) throw Error('创作证据包超过16 MiB');
  return result;
}
