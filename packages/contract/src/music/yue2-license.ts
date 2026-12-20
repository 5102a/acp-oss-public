import { z } from "zod";

/**
 * YuE2 model license (docs/product-spec.md section 1.11). The agent collects the model's official license text with its source URL and version and
 * submits it (POST /music/licenses/yue2); the user confirms it ONCE on the song pipeline page (human-only POST .../confirm, web credential). After the
 * confirmation every version made by the native YuE2 route counts as `commercial_release_allowed: true` under that license id, and the release preflight
 * accepts those versions. Before it, the preflight says 「YuE2 许可待你在页面确认一次」.
 *
 * The record is two append-only Runtime tables (migration 0053: music_licenses, music_license_confirmations), so the Python release preflight reads exactly
 * the rows the Runtime wrote, the same way it reads the release choices. `license_id` is derived from the terms (version, url, text sha256): submitting the
 * same terms again returns the same record; new terms are a new license that needs its own confirmation.
 */
export const YUE2_LICENSE_SCHEMA = "acp-yue2-license-v1" as const;
export const YUE2_LICENSE_CONFIRMATION_SCHEMA = "acp-yue2-license-confirmation-v1" as const;
/** The confirmer is fixed by the Runtime: the page button, never a body field. */
export const YUE2_LICENSE_CONFIRMER = Object.freeze({ kind: "human", surface: "song_pipeline_page", identity: "user-web-song-pipeline" } as const);
/** Shown on the page next to the license text; the preflight message while the license is not confirmed. */
export const YUE2_LICENSE_PENDING_MESSAGE = "YuE2 许可待你在页面确认一次" as const;

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.string().datetime({ offset: true });
export const Yue2LicenseId = z.string().regex(/^yue2lic_[a-f0-9]{24}$/);

/** POST /music/licenses/yue2 (agent route). `sha256` is the sha256 of the UTF-8 bytes of `text`; the Runtime recomputes and refuses a mismatch. */
export const CreateYue2LicenseInput = z.object({
  text: z.string().min(1).max(400_000),
  url: z.string().url().max(2000).refine(value => /^https?:\/\//i.test(value), { message: "许可来源地址须为 http(s) 网址" }),
  version: z.string().trim().min(1).max(200),
  sha256: sha,
}).strict();
export type CreateYue2LicenseInput = z.infer<typeof CreateYue2LicenseInput>;

export const Yue2LicenseConfirmation = z.object({
  schema: z.literal(YUE2_LICENSE_CONFIRMATION_SCHEMA), license_id: Yue2LicenseId, text_sha256: sha, confirmed_at: instant,
  decided_by: z.object({ kind: z.literal(YUE2_LICENSE_CONFIRMER.kind), surface: z.literal(YUE2_LICENSE_CONFIRMER.surface), identity: z.literal(YUE2_LICENSE_CONFIRMER.identity) }).strict(),
  commercial_release_allowed: z.literal(true),
}).strict();
export type Yue2LicenseConfirmation = z.infer<typeof Yue2LicenseConfirmation>;

export const Yue2LicenseState = z.enum(["pending_confirmation", "confirmed"]);
export const Yue2License = z.object({
  schema: z.literal(YUE2_LICENSE_SCHEMA), license_id: Yue2LicenseId, version: z.string().min(1).max(200), url: z.string().min(1).max(2000),
  text: z.string().min(1).max(400_000), text_sha256: sha, submitted_at: instant, state: Yue2LicenseState,
  confirmation: Yue2LicenseConfirmation.nullable(),
}).strict().superRefine((value, ctx) => {
  if ((value.state === "confirmed") !== (value.confirmation !== null)) ctx.addIssue({ code: "custom", path: ["confirmation"], message: "confirmed 时必须有确认记录，待确认时没有" });
  if (value.confirmation && (value.confirmation.license_id !== value.license_id || value.confirmation.text_sha256 !== value.text_sha256))
    ctx.addIssue({ code: "custom", path: ["confirmation"], message: "确认记录必须绑定这份许可的 id 与条款 SHA" });
});
export type Yue2License = z.infer<typeof Yue2License>;

/** GET /music/licenses/yue2: the current license (the newest submitted one), or `missing` while the agent has not submitted any. */
export const Yue2LicenseCurrent = z.object({
  state: z.enum(["missing", "pending_confirmation", "confirmed"]),
  license: Yue2License.nullable(),
  /** The older licenses, newest first, without their text (a superseded confirmation stays on record). */
  history: z.array(z.object({ license_id: Yue2LicenseId, version: z.string(), url: z.string(), text_sha256: sha, submitted_at: instant, confirmed_at: instant.nullable() }).strict()).max(200),
  message: z.string().max(400).nullable(),
}).strict();
export type Yue2LicenseCurrent = z.infer<typeof Yue2LicenseCurrent>;

/** Body of the human-only confirm route: the license the page showed (id and the text sha256), so a license replaced after the page loaded cannot be confirmed by a stale click. */
export const ConfirmYue2LicenseInput = z.object({ text_sha256: sha }).strict();
export type ConfirmYue2LicenseInput = z.infer<typeof ConfirmYue2LicenseInput>;

/** The license of one version made by the native YuE2 route: `commercial_release_allowed` is true under the confirmed license and null before it. */
export const Yue2VersionLicense = z.object({
  state: z.enum(["pending_confirmation", "confirmed"]),
  commercial_release_allowed: z.literal(true).nullable(),
  license_id: Yue2LicenseId.nullable(), version: z.string().max(200).nullable(), url: z.string().max(2000).nullable(), confirmed_at: instant.nullable(),
}).strict();
export type Yue2VersionLicense = z.infer<typeof Yue2VersionLicense>;

/** The song detail block: whether the song is made by the native YuE2 route and where the license stands. The text itself is read with GET /music/licenses/yue2. */
export const MusicPipelineYue2License = z.object({
  applies: z.boolean(),
  state: z.enum(["not_applicable", "missing", "pending_confirmation", "confirmed"]),
  license_id: Yue2LicenseId.nullable(), version: z.string().max(200).nullable(), url: z.string().max(2000).nullable(),
  text_sha256: sha.nullable(), text_chars: z.number().int().nonnegative().nullable(), submitted_at: instant.nullable(), confirmed_at: instant.nullable(),
  /** 「YuE2 许可待你在页面确认一次」 while the user still has to confirm; null otherwise. */
  message: z.string().max(400).nullable(),
}).strict();
export type MusicPipelineYue2License = z.infer<typeof MusicPipelineYue2License>;
