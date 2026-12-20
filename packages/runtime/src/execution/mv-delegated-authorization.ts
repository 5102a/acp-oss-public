/** Host-only registration of this explicitly delegated batch; never a human/page approval. */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, globSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { MVDelegatedSource as Source, MVDelegatedEntry as Entry, MVDelegatedManifest as Manifest, MVDelegatedSourceLines, PrepareVideoCandidateInput, PlatformError, type GraphNode } from '@acp/contract';
import type { Store } from '../db.ts';
import { GraphService } from '../graph-service.ts';
import { snapshotHash } from './json-snapshot.ts';

export const MV_DELEGATED_FILE = 'mv-delegated-authorizations.json';
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留原任务，由受信本机运维重新登记真实用户委托及准确节点；不补造人工批准。', 409); };

export interface DelegatedMVPolicy {
  /** Phrases that must appear in the scope message (supplied by deployment config). */
  required_scope_phrases: readonly string[];
  /** Exact trimmed text required for the delegation message. */
  expected_delegation_text: string;
  /** Explicit allow-list of delegated song titles. */
  allowed_titles?: readonly string[];
  /** Explicit directory containing session JSONL logs. */
  sessions_dir?: string;
}

export function delegatedMVSource(jsonl: string, source: Source, policy?: DelegatedMVPolicy) {
  if (!policy || !policy.required_scope_phrases.length || !policy.expected_delegation_text.trim()) return fail('未配置委托消息校验策略');
  const records: any[] = [];
  let session = false;
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === 'session_meta' && record.payload?.id === source.thread_id) session = true;
    if (record.type === 'response_item' && record.payload?.role === 'user' && [source.scope_message_id, source.delegation_message_id].includes(record.payload.id)) records.push(record);
    if (session && records.length === 2) break;
  }
  if (!session) return fail('委托会话身份不符');
  const message = (messageId: string) => {
    const r = records.find(r => r.type === 'response_item' && r.payload?.role === 'user' && r.payload.id === messageId);
    if (!r) return fail('找不到真实用户委托消息');
    return { record: r, text: r.payload.content.filter((p: any) => p.type === 'input_text').map((p: any) => p.text).join('\n') as string };
  };
  const scope = message(source.scope_message_id), delegation = message(source.delegation_message_id);
  if (policy.required_scope_phrases.some(phrase => !scope.text.includes(phrase)) || delegation.text.trim() !== policy.expected_delegation_text.trim()
    || records.indexOf(scope.record) >= records.indexOf(delegation.record)) return fail('用户消息未明确委托本批MV制作和审查');
  return sha(JSON.stringify([scope.record, delegation.record]));
}

function* sourceLines(file: string) {
  const fd = openSync(file, 'r'), chunk = Buffer.alloc(65536);
  let pending = Buffer.alloc(0), offset = 0;
  try {
    for (let count; (count = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      pending = Buffer.concat([pending, chunk.subarray(0, count)]);
      let end;
      while ((end = pending.indexOf(10)) !== -1) {
        yield { offset, bytes: pending.subarray(0, end) };
        pending = pending.subarray(end + 1); offset += end + 1;
      }
    }
    if (pending.length) yield { offset, bytes: pending };
  } finally { closeSync(fd); }
}
function sourceDigest(source: Source, frozen?: MVDelegatedSourceLines, policy?: DelegatedMVPolicy) {
  Source.parse(source);
  const root = policy?.sessions_dir ?? process.env.ACP_DELEGATED_SESSIONS_DIR;
  if (!root) return fail('未配置委托会话目录 ACP_DELEGATED_SESSIONS_DIR');
  const paths = [...globSync(`**/*-${source.thread_id}.jsonl`, { cwd: root })];
  if (paths.length !== 1) return fail('真实用户会话来源缺失或不唯一');
  const file = join(root, paths[0]!);
  if (frozen) {
    MVDelegatedSourceLines.parse(frozen);
    if (frozen.session_meta.offset !== 0 || frozen.scope.offset <= frozen.session_meta.offset + frozen.session_meta.length || frozen.delegation.offset <= frozen.scope.offset + frozen.scope.length) return fail('委托用户消息偏移顺序不符');
    const fd = openSync(file, 'r');
    try {
      const lines = [frozen.session_meta, frozen.scope, frozen.delegation].map(ref => {
        const bytes = Buffer.alloc(ref.length);
        if (readSync(fd, bytes, 0, bytes.length, ref.offset) !== bytes.length || sha(bytes) !== ref.sha256) return fail('真实用户委托消息字节已变化');
        return bytes.toString('utf8');
      });
      return { source_sha256: delegatedMVSource(lines.join('\n'), source, policy), source_lines: frozen };
    } finally { closeSync(fd); }
  }
  const found: Partial<Record<keyof MVDelegatedSourceLines, { offset: number; length: number; sha256: string }>> = {}, lines: string[] = [];
  for (const { offset, bytes } of sourceLines(file)) {
    const text = bytes.toString('utf8');
    if (offset !== 0 && !text.includes(source.scope_message_id) && !text.includes(source.delegation_message_id)) continue;
    const record = JSON.parse(text), p = record.payload;
    const key = offset === 0 && record.type === 'session_meta' && p?.id === source.thread_id ? 'session_meta'
      : record.type === 'response_item' && p?.role === 'user' ? p.id === source.scope_message_id ? 'scope' : p.id === source.delegation_message_id ? 'delegation' : null : null;
    if (key && !found[key]) { found[key] = { offset, length: bytes.length, sha256: sha(bytes) }; lines.push(text); }
    if (found.session_meta && found.scope && found.delegation) break;
  }
  const source_lines = MVDelegatedSourceLines.parse(found);
  return { source_sha256: delegatedMVSource(lines.join('\n'), source, policy), source_lines };
}
function planDigest(dataDir: string, path: string) {
  const root = realpathSync(dataDir), file = realpathSync(resolve(root, path));
  if (!file.startsWith(root + sep)) return fail('委托计划必须在Runtime数据目录内');
  return sha(readFileSync(file));
}
function currentSong(store: Store, songId: string, allowedTitles?: readonly string[]) {
  const version = store.db.prepare('SELECT v.version_id,v.content_sha256,v.payload_json,s.brief_json FROM songs s JOIN song_versions v ON v.version_id=s.finalized_version_id AND v.song_id=s.song_id WHERE s.song_id=?').get(songId);
  if (!version) return fail('委托歌曲没有当前定稿版本');
  const payload = JSON.parse(String(version.payload_json)), title = JSON.parse(String(version.brief_json)).title;
  if ((allowedTitles && !allowedTitles.includes(title)) || snapshotHash(payload) !== version.content_sha256) return fail('歌曲不属于当前委托范围或定稿快照已变化');
  const masters = store.db.prepare("SELECT a.material_id,a.sha256 FROM song_version_materials a JOIN materials_v2 m ON m.material_id=a.material_id AND m.sha256=a.sha256 WHERE a.version_id=? AND a.role='master'").all(String(version.version_id));
  if (masters.length !== 1) return fail('歌曲必须有唯一且有效的当前定稿母带');
  return { title, version_id: String(version.version_id), version_sha256: String(version.content_sha256), master: { material_id: String(masters[0]!.material_id), sha256: String(masters[0]!.sha256) } };
}
function targetOf(node: GraphNode) {
  const t = PrepareVideoCandidateInput.shape.paid_target.unwrap().parse(node.params.paid_target);
  if (!t.shot_id.startsWith('9x16.')) return fail('本批委托仅包含9:16镜头');
  return { song_id: t.song_id, target_key: `mv:${t.song_id}:${t.shot_id}` };
}

/** Explicit local operation only: freezes prepared nodes and plans without submitting, changing policy or writing a human confirmation. */
export function registerDelegatedMVNodes(store: Store, options: { dataDir: string; source: Source; targets: Array<{ project_id: string; node_id: string; plan_path: string }>; policy?: DelegatedMVPolicy }) {
  const file = join(options.dataDir, MV_DELEGATED_FILE);
  const prior = existsSync(file) ? Manifest.parse(JSON.parse(readFileSync(file, 'utf8'))) : null;
  const { source_sha256, source_lines } = sourceDigest(options.source, prior?.source_lines, options.policy);
  if (prior && (prior.source_sha256 !== source_sha256 || snapshotHash(prior.source) !== snapshotHash(options.source))) return fail('已有委托属于另一份用户指令');
  const targets = [...(prior?.targets ?? [])];
  for (const input of options.targets) {
    const node = new GraphService(store).getGraph(input.project_id).nodes.find(n => n.id === input.node_id);
    if (!node) return fail('委托镜头节点不存在');
    const target = targetOf(node), song = currentSong(store, target.song_id, options.policy?.allowed_titles);
    const entry = Entry.parse({ ...input, ...target, ...song, node_sha256: snapshotHash(node), plan_sha256: planDigest(options.dataDir, input.plan_path) });
    const previous = targets.find(t => t.project_id === input.project_id && t.node_id === input.node_id);
    if (previous && snapshotHash(previous) !== snapshotHash(entry)) return fail('已登记镜头内容变化，不能覆盖旧委托');
    if (!previous) targets.push(entry);
  }
  const manifest = Manifest.parse({ schema: 'mv-delegated-authorizations-v1', source: options.source, source_sha256, source_lines, targets });
  writeFileSync(file + '.tmp', JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  renameSync(file + '.tmp', file);
  return manifest;
}

export function hasDelegatedMVAuthorization(store: Store, dataDir: string, projectId: string, node: GraphNode, targetKey: string, policy?: DelegatedMVPolicy): boolean {
  const file = join(dataDir, MV_DELEGATED_FILE);
  if (!existsSync(file)) return false;
  const manifest = Manifest.parse(JSON.parse(readFileSync(file, 'utf8')));
  const entry = manifest.targets.find(t => t.project_id === projectId && t.node_id === node.id && t.target_key === targetKey);
  if (!entry) return false;
  if (manifest.source_sha256 !== sourceDigest(manifest.source, manifest.source_lines, policy).source_sha256 || entry.node_sha256 !== snapshotHash(node) || entry.plan_sha256 !== planDigest(dataDir, entry.plan_path)
    || snapshotHash(currentSong(store, entry.song_id, policy?.allowed_titles)) !== snapshotHash({ title: entry.title, version_id: entry.version_id, version_sha256: entry.version_sha256, master: entry.master })
    || snapshotHash(targetOf(node)) !== snapshotHash({ song_id: entry.song_id, target_key: entry.target_key })) return fail('委托来源、计划、节点或定稿母带已变化');
  return true;
}
