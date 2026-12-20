/**
 * A binding may name the bindings it replaces (`supersedes`): the inline binding of a model cloned from that model's saved workflow on the same site. Both stay configured so
 * the saved one is the fallback, but only one may be ready at a time, or the site choice sees two ready bindings of one mode on one site and refuses to pick a model.
 * While the replacing binding is ready, each binding it names (same site, same mode) is reported not ready with the reason; once it is not ready they come back as they are.
 */
export interface SupersedingBinding { binding_id: string; region: string; supersedes?: readonly string[] | undefined }
export interface CatalogReadiness { binding_id: string; ready: boolean; reason: string }

export function supersededReason(by: string): string {
  return `已由同一模型的内联方案 ${by} 接替；它不可用时自动回到这个方案`;
}

/** Returns the entries with every binding replaced by a ready binding of the same site and mode switched to not ready. Entries are not mutated. */
export function applySupersession<E extends CatalogReadiness, B extends SupersedingBinding>(entries: readonly E[], bindings: readonly B[], modeOf: (binding: B) => string): E[] {
  const byId = new Map(bindings.map(binding => [binding.binding_id, binding]));
  const ready = new Set(entries.filter(entry => entry.ready).map(entry => entry.binding_id));
  const replacedBy = new Map<string, string>();
  for (const binding of bindings) {
    if (!binding.supersedes?.length || !ready.has(binding.binding_id)) continue;
    for (const old of binding.supersedes) {
      const target = byId.get(old);
      if (target && target.binding_id !== binding.binding_id && target.region === binding.region && modeOf(target) === modeOf(binding) && !replacedBy.has(old)) replacedBy.set(old, binding.binding_id);
    }
  }
  // A replacing binding that is itself replaced (v1 -> v2 chains) keeps its own entry: only bindings listed by a ready replacement switch off.
  return entries.map(entry => {
    const by = replacedBy.get(entry.binding_id);
    return by && entry.ready ? { ...entry, ready: false, reason: supersededReason(by) } : entry;
  });
}
