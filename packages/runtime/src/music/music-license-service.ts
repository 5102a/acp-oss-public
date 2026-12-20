import { createHash } from "node:crypto";
import {
  ConfirmYue2LicenseInput, CreateYue2LicenseInput, PlatformError, YUE2_LICENSE_CONFIRMATION_SCHEMA, YUE2_LICENSE_CONFIRMER, YUE2_LICENSE_PENDING_MESSAGE, YUE2_LICENSE_SCHEMA,
  Yue2License, Yue2LicenseCurrent, type MusicPipelineYue2License, type Yue2VersionLicense,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { NATIVE_COMFY_PROMPT_SHA256S } from "./native-comfy-yue2-source-proof.ts";

type LicenseRow = { license_id: string; kind: string; version: string; source_url: string; text: string; text_sha256: string; submitted_by_json: string; submitted_at: string };
type ConfirmationRow = { license_id: string; text_sha256: string; actor_json: string; confirmed_at: string };

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
/** The version-ancestry depth searched for the native render (a master is one step below it; the cap only stops a damaged chain). */
const ANCESTRY_LIMIT = 16;

/**
 * Model licenses (product spec 1.11). The agent submits the YuE2 official license terms (text, url, version, sha256); the user confirms them once on the
 * page (a human-only route). The newest submitted license is the current one: a confirmed current license makes every version of the native YuE2 route
 * `commercial_release_allowed: true` under its id, anything else leaves that null and the release preflight says 「YuE2 许可待你在页面确认一次」.
 * The tables are append-only (migration 0053); the confirmer is fixed by the Runtime and never comes from the body.
 */
export class MusicLicenseService {
  constructor(private readonly runtime: RuntimeService, private readonly options: { now?: () => string } = {}) {}

  private get db() { return this.runtime.getStore().db; }
  private now(): string { return this.options.now?.() ?? new Date().toISOString(); }
  hasTable(): boolean { return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_licenses'").get(); }
  private ready(): void {
    if (!this.hasTable()) throw new PlatformError("ADAPTER_UNAVAILABLE", "许可记录持久层未迁移", "应用版本化迁移 0053 后使用许可接口。", 503);
  }
  private hasTableNamed(name: string): boolean { return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }

  private rows(): LicenseRow[] {
    return this.db.prepare("SELECT * FROM music_licenses WHERE kind='yue2' ORDER BY rowid").all() as LicenseRow[];
  }
  private confirmationOf(licenseId: string): ConfirmationRow | null {
    return (this.db.prepare("SELECT * FROM music_license_confirmations WHERE license_id=?").get(licenseId) as ConfirmationRow | undefined) ?? null;
  }
  private view(row: LicenseRow): Yue2License {
    const confirmation = this.confirmationOf(row.license_id);
    return Yue2License.parse({
      schema: YUE2_LICENSE_SCHEMA, license_id: row.license_id, version: row.version, url: row.source_url, text: row.text, text_sha256: row.text_sha256, submitted_at: row.submitted_at,
      state: confirmation ? "confirmed" : "pending_confirmation",
      confirmation: confirmation ? { schema: YUE2_LICENSE_CONFIRMATION_SCHEMA, license_id: row.license_id, text_sha256: confirmation.text_sha256, confirmed_at: confirmation.confirmed_at,
        decided_by: JSON.parse(confirmation.actor_json), commercial_release_allowed: true } : null,
    });
  }

  /** POST /music/licenses/yue2 (agent route): stores the submitted terms; the same terms again return the same record. */
  submitYue2(raw: unknown): Yue2License {
    this.ready();
    const input = CreateYue2LicenseInput.parse(raw);
    if (sha256(input.text) !== input.sha256)
      throw new PlatformError("VALIDATION_FAILED", "许可条款的 sha256 与条款原文不符", "sha256 是条款原文（UTF-8）的 SHA-256；用实际抓取的原文重新计算后提交。", 400);
    const licenseId = "yue2lic_" + sha256(JSON.stringify(["yue2", input.version, input.url, input.sha256])).slice(0, 24);
    return this.runtime.getStore().transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM music_licenses WHERE license_id=?").get(licenseId))
        this.db.prepare("INSERT INTO music_licenses (license_id,kind,version,source_url,text,text_sha256,submitted_by_json,submitted_at) VALUES (?,?,?,?,?,?,?,?)")
          .run(licenseId, "yue2", input.version, input.url, input.text, input.sha256, JSON.stringify({ kind: "agent", surface: "runtime_api" }), this.now());
      return this.view(this.db.prepare("SELECT * FROM music_licenses WHERE license_id=?").get(licenseId) as LicenseRow);
    });
  }

  /** The newest submitted license (the one the page shows), the older ones without their text, and what is still missing. */
  current(): Yue2LicenseCurrent {
    if (!this.hasTable()) return Yue2LicenseCurrent.parse({ state: "missing", license: null, history: [], message: "Agent 还没有提交 YuE2 官方许可条款" });
    const rows = this.rows(), latest = rows.at(-1);
    const history = rows.slice(0, -1).reverse().map(row => ({ license_id: row.license_id, version: row.version, url: row.source_url, text_sha256: row.text_sha256,
      submitted_at: row.submitted_at, confirmed_at: this.confirmationOf(row.license_id)?.confirmed_at ?? null }));
    if (!latest) return Yue2LicenseCurrent.parse({ state: "missing", license: null, history, message: "Agent 还没有提交 YuE2 官方许可条款" });
    const license = this.view(latest);
    return Yue2LicenseCurrent.parse({ state: license.state, license, history, message: license.state === "confirmed" ? null : YUE2_LICENSE_PENDING_MESSAGE });
  }

  /**
   * POST /music/licenses/yue2/:license_id/confirm (human-only, web credential): the user's one-time confirmation. The body names the terms the page showed
   * (their sha256); only the newest submitted license can be confirmed, so a stale click on replaced terms is refused. Confirming twice returns the first record.
   */
  confirmYue2(licenseId: string, raw: unknown): Yue2License {
    this.ready();
    const input = ConfirmYue2LicenseInput.parse(raw);
    return this.runtime.getStore().transaction(() => {
      const row = this.db.prepare("SELECT * FROM music_licenses WHERE license_id=? AND kind='yue2'").get(licenseId) as LicenseRow | undefined;
      if (!row) throw new PlatformError("TASK_NOT_FOUND", "许可记录不存在", "先由 Agent 提交 YuE2 官方许可条款，再在页面确认。", 404);
      if (row.text_sha256 !== input.text_sha256)
        throw new PlatformError("GRAPH_CONFLICT", "页面上看到的条款与这份许可不一致", "刷新页面，核对条款后再确认。", 409);
      if (this.confirmationOf(licenseId)) return this.view(row);
      const latest = this.rows().at(-1);
      if (latest && latest.license_id !== licenseId)
        throw new PlatformError("GRAPH_CONFLICT", "Agent 已提交了更新的许可条款，这份已被替代", "刷新页面，核对最新条款后再确认。", 409);
      this.db.prepare("INSERT INTO music_license_confirmations (license_id,text_sha256,actor_json,confirmed_at) VALUES (?,?,?,?)")
        .run(licenseId, row.text_sha256, JSON.stringify(YUE2_LICENSE_CONFIRMER), this.now());
      return this.view(row);
    });
  }

  /** Native registrations and legacy versions bound to a successful execution of the pinned YuE2 template share the model license. */
  isNativeYue2Version(versionId: string): boolean {
    const hasMeta = this.hasTableNamed("song_version_render_meta");
    let current: string | null = versionId;
    for (let hop = 0; current && hop < ANCESTRY_LIMIT; hop++) {
      const row = this.db.prepare("SELECT idempotency_key,parent_version_id,project_id,payload_json FROM song_versions WHERE version_id=?").get(current) as { idempotency_key: string; parent_version_id: string | null; project_id: string; payload_json: string } | undefined;
      if (!row) return false;
      if (row.idempotency_key.startsWith("simple:")) return true;
      if (hasMeta && this.db.prepare("SELECT 1 FROM song_version_render_meta WHERE version_id=?").get(current)) return true;
      const audio = JSON.parse(row.payload_json).assets?.filter((asset: { role: string }) => asset.role === "audio") ?? [];
      if (audio.length === 1 && this.hasTableNamed("graph_provider_tasks") && this.db.prepare(`SELECT 1 FROM material_lineages l
        JOIN graph_node_runs r ON r.node_run_id=l.produced_by JOIN graph_provider_tasks p ON p.node_run_id=r.node_run_id
        WHERE l.material_id=? AND r.project_id=? AND r.status='succeeded' AND p.provider='runninghub' AND p.state='succeeded'
        AND CASE WHEN json_valid(p.receipt_json) THEN json_extract(p.receipt_json,'$.provider_prompt_sha256') END IN (?,?)
        AND (SELECT COUNT(*) FROM material_lineages WHERE material_id=l.material_id)=1`).get(audio[0].material_id, row.project_id, ...NATIVE_COMFY_PROMPT_SHA256S)) return true;
      current = row.parent_version_id;
    }
    return false;
  }

  /** The license of one version of the native YuE2 route, or null for any other version (other routes keep their own license snapshots). */
  versionLicense(versionId: string): Yue2VersionLicense | null {
    if (!this.isNativeYue2Version(versionId)) return null;
    const latest = this.hasTable() ? this.rows().at(-1) : undefined;
    const confirmation = latest ? this.confirmationOf(latest.license_id) : null;
    if (!latest || !confirmation) return { state: "pending_confirmation", commercial_release_allowed: null, license_id: latest?.license_id ?? null, version: latest?.version ?? null, url: latest?.source_url ?? null, confirmed_at: null };
    return { state: "confirmed", commercial_release_allowed: true, license_id: latest.license_id, version: latest.version, url: latest.source_url, confirmed_at: confirmation.confirmed_at };
  }

  /** The block of the song detail for the version the release would carry (the candidate): applies only to the native YuE2 route. */
  songBlock(versionId: string | null): MusicPipelineYue2License {
    const none = { applies: false, state: "not_applicable" as const, license_id: null, version: null, url: null, text_sha256: null, text_chars: null, submitted_at: null, confirmed_at: null, message: null };
    if (!versionId || !this.isNativeYue2Version(versionId)) return none;
    const latest = this.hasTable() ? this.rows().at(-1) : undefined;
    if (!latest) return { ...none, applies: true, state: "missing", message: "Agent 还没有提交 YuE2 官方许可条款；提交后由你在页面确认一次" };
    const confirmation = this.confirmationOf(latest.license_id);
    return { applies: true, state: confirmation ? "confirmed" : "pending_confirmation", license_id: latest.license_id, version: latest.version, url: latest.source_url,
      text_sha256: latest.text_sha256, text_chars: [...latest.text].length, submitted_at: latest.submitted_at, confirmed_at: confirmation?.confirmed_at ?? null,
      message: confirmation ? null : YUE2_LICENSE_PENDING_MESSAGE };
  }
}
