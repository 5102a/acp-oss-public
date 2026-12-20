/** `acp leases list|get|acquire|heartbeat|release`: the Runtime's drive leases by hand (specs.ts has the contracts). The auto drivers use drive-lease.ts directly. */
import { PlatformError } from '@acp/contract';
import { manualHolder } from '../drive-lease.ts';
import type { CommandContext } from '../common-commands.ts';

const required = (c: CommandContext, name: string): string => {
  const value = c.positional[0];
  if (!value) throw new PlatformError('VALIDATION_FAILED', `缺少 ${name}`, `运行 acp help leases 查看用法。`, 400);
  return value;
};
const text = (c: CommandContext, flag: string): string | undefined => { const value = c.flags[flag]; return typeof value === 'string' && value ? value : undefined; };
const seconds = (c: CommandContext): number | undefined => { const value = text(c, 'ttl-seconds'); return value === undefined ? undefined : Number(value); };

export async function runLeaseCommand(sub: 'list' | 'get' | 'acquire' | 'heartbeat' | 'release', c: CommandContext): Promise<unknown> {
  if (sub === 'list') {
    const scope = text(c, 'scope');
    return c.api.system.listLeases({ ...(scope ? { scope } : {}), ...(c.flags.all === true ? { state: 'all' as const } : {}) });
  }
  if (sub === 'get') {
    const scope = required(c, 'scope');
    return { scope, lease: (await c.api.system.listLeases({ scope, state: 'all' })).leases[0] ?? null };
  }
  if (sub === 'acquire') {
    const scope = required(c, 'scope'), holder = text(c, 'holder') ?? manualHolder();
    const answer = await c.api.system.acquireLease({ scope, holder, ttl_seconds: seconds(c) });
    if (answer.acquired) return answer;
    // Somebody else drives it: a normal answer, reported as "in progress" (24) so a wrapper waits instead of treating it as a failure.
    const rerun = `acp leases acquire ${JSON.stringify(scope)}${text(c, 'holder') ? ` --holder ${JSON.stringify(holder)}` : ''}${text(c, 'ttl-seconds') ? ` --ttl-seconds ${text(c, 'ttl-seconds')}` : ''}`;
    return { ...answer, state: 'in_progress', exit_code: 24, next: { actor: 'agent', action: 'wait_and_retry', command: rerun,
      detail: `${scope} 正由 ${answer.current_holder?.holder ?? '另一个持有者'} 驱动，租约到 ${answer.current_holder?.expires_at ?? '未知时间'} 到期（它不再心跳才会到期）；等它结束或到期后重试，不要并发驱动。` } };
  }
  const leaseId = required(c, 'lease_id');
  if (sub === 'heartbeat') return c.api.system.heartbeatLease(leaseId, { ttl_seconds: seconds(c) });
  return c.api.system.releaseLease(leaseId);
}
