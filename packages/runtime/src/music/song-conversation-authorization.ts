import { createHash, randomUUID } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PlatformError, RestoreConversationFinalizationInput, type SongMaterialIdentity, type SongVersion } from '@acp/contract';
import type { RuntimeService } from '../store.ts';

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留真实用户授权及原版本，不补造页面试听记录。', 409); };
export { RestoreConversationFinalizationInput } from '@acp/contract';
export const SONG_CONVERSATION_AUTHORIZATION_MIME = 'application/vnd.acp.song-conversation-authorization+json';

export function conversationRegenerationSource(jsonl: string, threadId: string, messageId: string) {
  const records = jsonl.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  const source = records.find(row => row.type === 'response_item' && row.payload?.role === 'user' && row.payload.id === messageId);
  if (!records.some(row => row.type === 'session_meta' && row.payload?.id === threadId) || !source) return fail('找不到同一会话中的真实用户重生成指令');
  const text = source.payload.content.filter((part: any) => part.type === 'input_text').map((part: any) => part.text).join('\n').trim();
  if (text.length > 2000 || !/(重新生成|再(?:优化)?生成|再?优化(?:生成)?一版|重做一版)/.test(text)
    || /<send_user_message_question_reply>|(?:后续|以后|下次).{0,12}(?:我说|我让|我要求)|如果|假如|(?:不要|不用|不必|暂不|先别|别再|不再).{0,12}(?:生成|优化|重做)/s.test(text)) return fail('该消息不是本次明确的重生成指令');
  if (!Number.isFinite(Date.parse(source.timestamp))) return fail('用户指令缺少有效时间');
  return { thread_id: threadId, message_id: messageId, timestamp: source.timestamp as string, user_words: text, user_message_sha256: sha(JSON.stringify(source)) };
}

function configuredSessionsRoot(explicit?: string) {
  const root = explicit ?? process.env.ACP_CONVERSATION_SESSIONS_DIR;
  if (!root) return fail('未配置会话日志目录 ACP_CONVERSATION_SESSIONS_DIR');
  return root;
}

export function loadConversationRegenerationSource(threadId: string, messageId: string, sessionsRoot?: string) {
  const root = configuredSessionsRoot(sessionsRoot);
  const paths = [...globSync(`**/*-${threadId}.jsonl`, { cwd: root })];
  if (paths.length !== 1) return fail('用户会话来源缺失或不唯一');
  return conversationRegenerationSource(readFileSync(join(root, paths[0]!), 'utf8'), threadId, messageId);
}

export function conversationStateRepairSource(jsonl: string, threadId: string, messageId: string, titles: string[]) {
  let session = false, source: any = null;
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === 'session_meta' && record.payload?.id === threadId) session = true;
    if (record.type === 'response_item' && record.payload?.role === 'user' && record.payload.id === messageId) source = record;
  }
  if (!session || !source) return fail('找不到同一会话中的真实用户消息');
  const text = source.payload.content.filter((part: any) => part.type === 'input_text').map((part: any) => part.text).join('\n');
  const wrapped = text.match(/<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>/);
  if (!wrapped) return fail('授权消息不是用户对状态修复问题的直接回复');
  const reply = JSON.parse(wrapped[1]!).find((item: any) => typeof item.question === 'string' && titles.every(title => item.question.includes(`《${title}》`)));
  // shortcut: this migration accepts explicit historical state-repair replies only; add other decision types separately.
  if (!reply || typeof reply.answer !== 'string' || !reply.answer.includes('直接把状态流转') || !reply.answer.includes('授权') || reply.answer.includes('不授权')) return fail('用户没有明确授权这些歌曲的状态修复');
  return { thread_id: threadId, message_id: messageId, timestamp: source.timestamp, question: reply.question, answer: reply.answer, user_message_sha256: sha(JSON.stringify(source)) };
}

export function loadConversationStateRepairSource(threadId: string, messageId: string, titles: string[], sessionsRoot?: string) {
  RestoreConversationFinalizationInput.shape.thread_id.parse(threadId);
  const root = configuredSessionsRoot(sessionsRoot);
  const paths = [...globSync(`**/*-${threadId}.jsonl`, { cwd: root })];
  if (paths.length !== 1) return fail('用户会话来源缺失或不唯一');
  return conversationStateRepairSource(readFileSync(join(root, paths[0]!), 'utf8'), threadId, messageId, titles);
}

export function registerConversationStateRepair(runtime: RuntimeService, version: SongVersion, source: ReturnType<typeof conversationStateRepairSource>, candidate: SongMaterialIdentity) {
  const body = { schema: 'song-conversation-authorization-v1', source, target: { song_id: version.song_id, version_id: version.version_id, version_sha256: version.content_sha256, candidate, audio_role: 'master' } };
  const bytes = Buffer.from(JSON.stringify(body)), db = runtime.getStore().db;
  const existing = db.prepare("SELECT detail_json FROM song_events WHERE song_id=? AND version_id=? AND kind='user_instruction_confirmed'").all(version.song_id, version.version_id).map(row => JSON.parse(String(row.detail_json))).find(detail => detail.message_id === source.message_id && detail.authorization?.sha256 === sha(bytes));
  if (existing) { verifyConversationStateRepair(runtime, version, existing.authorization); return existing.authorization as SongMaterialIdentity; }
  const material = runtime.registerMaterial({ project_id: version.project_id, type_id: 'structured-data', mime_type: SONG_CONVERSATION_AUTHORIZATION_MIME, retention_class: 'durable', bytes_base64: bytes.toString('base64'), metadata_json: { song_id: version.song_id, version_id: version.version_id, conversation_message_id: source.message_id } });
  const authorization = { material_id: material.material_id, sha256: material.sha256 };
  const song = db.prepare('SELECT revision FROM songs WHERE song_id=?').get(version.song_id) as { revision: number };
  db.prepare('INSERT INTO song_events VALUES(?,?,?,?,?,?,?)').run(`songev_${randomUUID()}`, version.song_id, song.revision, 'user_instruction_confirmed', version.version_id, JSON.stringify({ authorization, message_id: source.message_id, source: 'codex_conversation', web_click_claimed: false, listening_coverage_claimed: false }), new Date().toISOString());
  return authorization;
}

export function verifyConversationStateRepair(runtime: RuntimeService, version: SongVersion, authorization: SongMaterialIdentity) {
  const material = runtime.getMaterialV2(authorization.material_id), bytes = runtime.readMaterialV2Bytes(authorization.material_id).bytes;
  if (material.project_id !== version.project_id || material.mime_type !== SONG_CONVERSATION_AUTHORIZATION_MIME || material.sha256 !== authorization.sha256 || sha(bytes) !== authorization.sha256 || material.size_bytes !== bytes.length) return fail('对话授权素材身份或实际字节不符');
  const body = JSON.parse(bytes.toString('utf8')), target = body.target, source = body.source;
  const events = runtime.getStore().db.prepare("SELECT detail_json FROM song_events WHERE song_id=? AND version_id=? AND kind='user_instruction_confirmed'").all(version.song_id, version.version_id);
  if (!events.some(row => { const detail = JSON.parse(String(row.detail_json)); return detail.authorization?.material_id === authorization.material_id && detail.authorization.sha256 === authorization.sha256 && detail.message_id === source?.message_id; })) return fail('对话授权没有服务端确认事件');
  if (body.schema !== 'song-conversation-authorization-v1' || target?.song_id !== version.song_id || target.version_id !== version.version_id || target.version_sha256 !== version.content_sha256 || target.audio_role !== 'master' || !version.assets.some(asset => asset.role === 'master' && asset.material_id === target.candidate?.material_id && asset.sha256 === target.candidate?.sha256) || !source?.question?.includes(`《${version.brief.title}》`) || !source.answer?.includes('直接把状态流转') || !source.answer.includes('授权') || source.answer.includes('不授权')) return fail('对话授权与当前歌曲、版本、母带或决定不一致');
  return body as { source: { timestamp: string; message_id: string; answer: string }; target: { candidate: SongMaterialIdentity; audio_role: string } };
}
