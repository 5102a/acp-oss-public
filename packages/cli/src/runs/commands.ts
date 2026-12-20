/** `acp runs list|get`: the Runtime's operation runs, read-only (specs.ts has the contracts). The CLI records the runs itself (operation-run.ts). */
import { PlatformError, type OperationRunListQuery } from '@acp/contract';
import type { CommandContext } from '../common-commands.ts';

const text = (c: CommandContext, flag: string): string | undefined => { const value = c.flags[flag]; return typeof value === 'string' && value ? value : undefined; };

export async function runRunsCommand(sub: 'list' | 'get', c: CommandContext): Promise<unknown> {
  if (sub === 'get') {
    const runId = c.positional[0];
    if (!runId) throw new PlatformError('VALIDATION_FAILED', '缺少 run_id', '运行 acp help runs get 查看用法；run_id 取自 acp runs list。', 400);
    return c.api.system.getOperationRun(runId);
  }
  const query: OperationRunListQuery = {};
  for (const key of ['status', 'command', 'subject', 'holder', 'since'] as const) { const value = text(c, key); if (value !== undefined) (query as Record<string, unknown>)[key] = value; }
  const limit = text(c, 'limit');
  if (limit !== undefined) query.limit = Number(limit);
  return c.api.system.listOperationRuns(query);
}
