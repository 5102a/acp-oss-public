/** Pure closed-turn evidence validator; transport and filesystem ownership stay with the caller. */
const pyStrip = (text: string): string => text.replace(/^[\x09-\x0d\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\x09-\x0d\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '');

/** `-p @file`: OMP wraps the file as the user message `<file name="…">\n{prompt}\n</file>\n`. */
export const wrappedPrompt = (name: string, prompt: string): string => `<file name="${name}">\n${prompt}\n</file>\n`;

export type OmpCheck =
  | { ok: true; text: string; parsed: Record<string, unknown>; provider: string; model: string; session: string | null; stopReason: string; usage: unknown }
  | { ok: false; code: string; message: string; text?: string };

function jsonFromText(text: string): unknown {
  const t = pyStrip(text), fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
  return JSON.parse(fenced ? fenced[1]! : t);
}
/** Everything the event stream must prove before its reply is trusted. */
export function validateOmpEvents(eventsText: string, expect: { selector: string; prompt: string }): OmpCheck {
  const [provider, ...rest] = expect.selector.split('/'), model = rest.join('/');
  const events: any[] = [];
  for (const line of eventsText.split(/\r?\n/)) { if (!line.trim()) continue; try { events.push(JSON.parse(line)); } catch { /* a torn line is skipped, like the legacy parser */ } }
  const assistants = events.filter(e => e?.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
  const users = events.filter(e => e?.type === 'message_end' && e.message?.role === 'user').map(e => e.message);
  const session = events.find(e => e?.type === 'session')?.id ?? null;
  if (!assistants.length) return { ok: false, code: 'no_reply', message: 'OMP 没有完成的助手回复（事件流里没有 assistant 的 message_end）' };
  if (assistants.some(m => m.model !== model || m.provider !== provider)) return { ok: false, code: 'wrong_model', message: `OMP 实际模型不是 ${expect.selector}；不得静默替代` };
  if (events.some(e => e?.type?.includes('tool')) || assistants.some(m => (m.content ?? []).some((c: any) => c?.type === 'toolCall'))) return { ok: false, code: 'tool_call', message: 'OMP 回复里出现了工具调用' };
  if (users.length !== 1) return { ok: false, code: 'user_message_count', message: `事件流里应有恰好 1 条用户消息，实际 ${users.length} 条` };
  const userText = (users[0].content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('');
  const name = /^<file name="([^"\n]+)">\n/.exec(userText)?.[1];
  if (!name || userText !== wrappedPrompt(name, expect.prompt) || (users[0].content ?? []).some((c: any) => c?.type !== 'text')) {
    return { ok: false, code: 'prompt_mismatch', message: 'OMP 实际收到的用户消息不是本 label 的 prompt（应为 <file name="…">原文</file> 包装）' };
  }
  const last = assistants[assistants.length - 1];
  if (last.stopReason !== 'stop') return { ok: false, code: 'stop_reason', message: `OMP 回复的 stopReason 是 ${last.stopReason}，不是 stop` };
  if (!last.usage || !Number.isFinite(last.usage.input) || !Number.isFinite(last.usage.output)) return { ok: false, code: 'no_usage', message: 'OMP 回复缺少真实 usage' };
  const text = (last.content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => c.text ?? '').join('');
  let parsed: unknown;
  try { parsed = jsonFromText(text); } catch (e) { return { ok: false, code: 'invalid_json', message: `OMP 回复不是合法 JSON（${(e as Error).message.slice(0, 120)}）`, text }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, code: 'not_object', message: 'OMP 回复的 JSON 不是对象', text };
  return { ok: true, text, parsed: parsed as Record<string, unknown>, provider: last.provider, model: last.model, session, stopReason: last.stopReason, usage: last.usage };
}
