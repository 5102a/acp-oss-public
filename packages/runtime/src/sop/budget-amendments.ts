import { readFileSync, writeFileSync, existsSync, realpathSync, lstatSync, openSync, fsyncSync, closeSync, renameSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, SopBudgetSetRequest, SopRhBudgetPolicyEntry as Entry, SopRhBudgetPolicy as Config, type SopRhBudgetPolicyEntry, type SopPaidConsent } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
type Consent = SopPaidConsent['projects'][number];
type Operator = {
    operator_id: string;
    authorization_id: string;
    expires_at?: string | null;
};
export const rhBudgetMicros = (n: number) => { const t = String(n); if (!/^\d+(?:\.\d{1,6})?$/.test(t))
    throw Error('RH_BUDGET_AMOUNT_INVALID'); const [a, b = ''] = t.split('.'), v = Number(a) * 1e6 + Number(b.padEnd(6, '0')); if (!Number.isSafeInteger(v) || v <= 0)
    throw Error('RH_BUDGET_AMOUNT_INVALID'); return v; };
const reject = (c: string): never => { throw new PlatformError('PAUSE_BUDGET_EXCEEDED', c, '通过ACP budget-set恢复同一精确增额请求；不直接修改账本或原收费回执。', 409); };
/** SQLite durable intent + atomic independent policy. A prepared amendment
 * closes admission during either cross-store partial failure, not task polling. */
export class SopBudgetAmendments {
    constructor(private db: DatabaseSync, private root: string) { }
    private present() { return Boolean(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_rh_budget_amendments'").get()); }
    private path() { const root = realpathSync(this.root), dir = realpathSync(join(root, 'sop')), rel = relative(root, dir); if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
        reject('RH_BUDGET_POLICY_PATH'); const path = join(dir, 'rh-budget-policy.json'); if (existsSync(path) && lstatSync(path).isSymbolicLink())
        reject('RH_BUDGET_POLICY_PATH'); return path; }
    private config() { const path = this.path(); if (!existsSync(path))
        return { schema: 'acp-sop-rh-budget-policy-v1' as const, projects: [] as SopRhBudgetPolicyEntry[] }; if (lstatSync(path).size > 65536)
        reject('RH_BUDGET_POLICY_SIZE'); const c = Config.parse(JSON.parse(readFileSync(path, 'utf8'))); if (new Set(c.projects.map(e => e.project_id)).size !== c.projects.length)
        reject('RH_BUDGET_POLICY_DUPLICATE_PROJECT'); return c; }
    effective(project: string, consent: Consent): number { const entries = this.config().projects, entry = entries.find(e => e.project_id === project); if (!this.present()) {
        if (entry)
            reject('RH_BUDGET_AMENDMENT_STORAGE_MISSING');
        return rhBudgetMicros(consent.rh_coin_ceiling!);
    } if (this.db.prepare("SELECT idempotency_key FROM drama_sop_rh_budget_amendments WHERE project_id=? AND status='prepared'").get(project))
        reject('RH_BUDGET_AMENDMENT_PENDING'); const account = this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project); if (!entry) {
        if (this.db.prepare("SELECT idempotency_key FROM drama_sop_rh_budget_amendments WHERE project_id=? AND status='applied'").get(project))
            reject('RH_BUDGET_POLICY_MISSING');
        return rhBudgetMicros(consent.rh_coin_ceiling!);
    } const row = this.db.prepare('SELECT * FROM drama_sop_rh_budget_amendments WHERE project_id=? AND idempotency_key=?').get(project, entry.idempotency_key); if (!row || row.status !== 'applied' || snapshotHash(JSON.parse(String(row.policy_entry_json))) !== snapshotHash(entry) || entry.original_authorization_id !== consent.authorization_id || entry.original_quote_sha256 !== consent.quote_sha256 || entry.base_ceiling_micros !== rhBudgetMicros(consent.rh_coin_ceiling!) || !account || account.ceiling_micros !== entry.ceiling_micros || account!.authorization_id !== consent.authorization_id || account!.quote_sha256 !== consent.quote_sha256)
        reject('RH_BUDGET_POLICY_OR_AUTHORITY_CHANGED'); return entry.ceiling_micros; }
    private transaction<T>(fn: () => T): T { if (this.db.isTransaction)
        reject('RH_BUDGET_SET_REQUIRES_OWN_TRANSACTION'); this.db.exec('BEGIN IMMEDIATE'); try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
    }
    catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
    } }
    apply(project: string, raw: SopBudgetSetRequest, actor: Operator, readConsent: () => Consent): void {
        if (!this.present())
            reject('RH_BUDGET_AMENDMENT_MIGRATION_REQUIRED');
        const input = SopBudgetSetRequest.parse(raw), sha = snapshotHash({ project_id: project, ...input }), expected = rhBudgetMicros(input.expected_ceiling_rh_coins), ceiling = rhBudgetMicros(input.ceiling_rh_coins);
        this.transaction(() => { const prior = this.db.prepare('SELECT * FROM drama_sop_rh_budget_amendments WHERE project_id=? AND idempotency_key=?').get(project, input.idempotency_key); if (prior) {
            if (prior.request_sha256 !== sha)
                reject('RH_BUDGET_AMENDMENT_IDEMPOTENCY_CONFLICT');
            return;
        } const consent = readConsent(), current = this.effective(project, consent), account = this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project); if (!account)
            reject('RH_BUDGET_ACCOUNT_MISSING'); if (current !== expected || account!.ceiling_micros !== expected || account!.authorization_id !== consent.authorization_id || account!.quote_sha256 !== consent.quote_sha256)
            reject('RH_BUDGET_AMENDMENT_STALE_OR_FOREIGN'); const rows = this.db.prepare('SELECT actual_micros,reserved_micros FROM drama_sop_rh_budget_reservations WHERE project_id=?').all(project), committed = rows.reduce((n, r) => n + Number(r.actual_micros ?? r.reserved_micros), 0); if (ceiling < committed)
            reject('RH_BUDGET_BELOW_COMMITTED'); const previous = this.config().projects.find(e => e.project_id === project) ?? null, entry = { project_id: project, original_authorization_id: String(account!.authorization_id), original_quote_sha256: String(account!.quote_sha256), base_ceiling_micros: rhBudgetMicros(consent.rh_coin_ceiling!), ceiling_micros: ceiling, idempotency_key: input.idempotency_key, request_sha256: sha, amendment_authorization_id: input.amendment_authorization_id }; this.db.prepare('INSERT INTO drama_sop_rh_budget_amendments VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, ?,NULL)').run(project, input.idempotency_key, sha, JSON.stringify(input), String(account!.authorization_id), String(account!.quote_sha256), entry.base_ceiling_micros, expected, ceiling, input.amendment_authorization_id, actor.operator_id, actor.authorization_id, JSON.stringify(previous), JSON.stringify(entry), 'prepared', new Date().toISOString()); });
        this.transaction(() => { const row = this.db.prepare('SELECT * FROM drama_sop_rh_budget_amendments WHERE project_id=? AND idempotency_key=?').get(project, input.idempotency_key)!; const consent = readConsent(); if (row.request_sha256 !== sha || row.original_authorization_id !== consent.authorization_id || row.original_quote_sha256 !== consent.quote_sha256 || row.base_ceiling_micros !== rhBudgetMicros(consent.rh_coin_ceiling!))
            reject('RH_BUDGET_AMENDMENT_BASE_REVOKED'); if (row.status === 'applied') {
            this.effective(project, consent);
            return;
        } const account = this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project), committed = this.db.prepare('SELECT actual_micros,reserved_micros FROM drama_sop_rh_budget_reservations WHERE project_id=?').all(project).reduce((n, r) => n + Number(r.actual_micros ?? r.reserved_micros), 0); if (!account || account.ceiling_micros !== row.expected_ceiling_micros || account.authorization_id !== row.original_authorization_id || account.quote_sha256 !== row.original_quote_sha256 || ceiling < committed)
            reject('RH_BUDGET_AMENDMENT_STALE_OR_BELOW_COMMITTED'); const config = this.config(), old = config.projects.find(e => e.project_id === project) ?? null, entry = Entry.parse(JSON.parse(String(row.policy_entry_json))); if (![snapshotHash(JSON.parse(String(row.previous_policy_entry_json))), snapshotHash(entry)].includes(snapshotHash(old)))
            reject('RH_BUDGET_AMENDMENT_FILE_CONFLICT'); config.projects = config.projects.filter(e => e.project_id !== project); config.projects.push(entry); const path = this.path(), tmp = path + '.' + randomUUID() + '.tmp', fd = openSync(tmp, 'wx', 0o600); try {
            writeFileSync(fd, JSON.stringify(config, null, 2));
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        } renameSync(tmp, path); const latest = readConsent(); if (snapshotHash(latest) !== snapshotHash(consent))
            reject('RH_BUDGET_AMENDMENT_BASE_CHANGED'); if (this.db.prepare('UPDATE drama_sop_rh_budget_accounts SET ceiling_micros=? WHERE project_id=? AND ceiling_micros=? AND authorization_id=? AND quote_sha256=?').run(ceiling, project, expected, String(row.original_authorization_id), String(row.original_quote_sha256)).changes !== 1)
            reject('RH_BUDGET_AMENDMENT_ACCOUNT_CAS'); this.db.prepare("UPDATE drama_sop_rh_budget_amendments SET status='applied',applied_at=? WHERE project_id=? AND idempotency_key=? AND status='prepared'").run(new Date().toISOString(), project, input.idempotency_key); });
    }
    audits(project: string) { if (!this.present())
        return []; return this.db.prepare('SELECT * FROM drama_sop_rh_budget_amendments WHERE project_id=? ORDER BY created_at,idempotency_key').all(project).map(r => ({ idempotency_key: String(r.idempotency_key), amendment_authorization_id: String(r.amendment_authorization_id), expected_ceiling_rh_coins: Number(r.expected_ceiling_micros) / 1e6, ceiling_rh_coins: Number(r.ceiling_micros) / 1e6, status: r.status as 'prepared' | 'applied', reason: JSON.parse(String(r.request_json)).reason, operator_id: String(r.operator_id), created_at: String(r.created_at), applied_at: r.applied_at === null ? null : String(r.applied_at) })); }
}
