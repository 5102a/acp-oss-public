import { z } from "zod";

/**
 * Drive leases: who is driving one long flow right now (a song's `music-workspace auto`, an MV's `mv auto`, any `<kind>:<id>`).
 * The Runtime is the single authority, so the claim holds across shells, OS users, agents and machines; the CLI's local pid lock stays the fast path on one host.
 * A lease is a promise with an expiry, kept alive by heartbeats: when the holder dies the lease runs out and another driver may take the flow over.
 * Cooperative, not a security boundary: `lease_id` is shown by the read routes (the Runtime is a single-user local service), so any caller may release.
 */
export const DRIVE_LEASE_SCOPE_PATTERN = /^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/;
export const DRIVE_LEASE_MIN_TTL_SECONDS = 10;
export const DRIVE_LEASE_MAX_TTL_SECONDS = 3600;
export const DRIVE_LEASE_DEFAULT_TTL_SECONDS = 120;
/** Scope of a song's drive lease (`music-workspace auto`) and of an MV run (`mv auto`: song and aspect, as `9x16` or `16x9`). */
export const songLeaseScope = (songId: string): string => `song:${songId}`;
export const mvLeaseScope = (songId: string, aspect: string): string => `mv:${songId}:${aspect.replace(":", "x")}`;

const iso = z.string().min(1);
export const DriveLeaseScope = z.string().regex(DRIVE_LEASE_SCOPE_PATTERN, "scope 形如 <kind>:<id>，例如 song:song_123 或 mv:song_123:9x16");
export const DriveLeaseHolder = z.string().trim().min(1).max(160);
const ttl = z.number().int().min(DRIVE_LEASE_MIN_TTL_SECONDS).max(DRIVE_LEASE_MAX_TTL_SECONDS);

/** One lease as the read routes show it. `live` until `expires_at`, then `expired` (still listed until somebody takes the scope over or it is pruned a day later). */
export const DriveLease = z.object({
  lease_id: z.string().min(1), scope: DriveLeaseScope, holder: DriveLeaseHolder, ttl_seconds: ttl,
  acquired_at: iso, heartbeat_at: iso, expires_at: iso, state: z.enum(["live", "expired"]),
}).strict();
export type DriveLease = z.infer<typeof DriveLease>;

/** Who holds (or held) a scope, as told to the one who did not get it. */
export const DriveLeaseHolderView = z.object({ holder: DriveLeaseHolder, acquired_at: iso, heartbeat_at: iso, expires_at: iso }).strict();
export type DriveLeaseHolderView = z.infer<typeof DriveLeaseHolderView>;

export const AcquireDriveLeaseInput = z.object({ scope: DriveLeaseScope, holder: DriveLeaseHolder, ttl_seconds: ttl.default(DRIVE_LEASE_DEFAULT_TTL_SECONDS) }).strict();
export type AcquireDriveLeaseInput = z.input<typeof AcquireDriveLeaseInput>;
/**
 * `acquired:true`: the scope is yours (a free scope, an expired lease taken over, or your own live lease again); `lease_id` and `expires_at` are set.
 * `acquired:false` is a normal answer, not an error: somebody else holds a live lease, `current_holder` says who and until when, `lease_id` and `expires_at` are null.
 */
export const AcquireDriveLeaseResult = z.object({
  acquired: z.boolean(), scope: DriveLeaseScope, holder: DriveLeaseHolder, lease_id: z.string().min(1).nullable(), expires_at: iso.nullable(),
  /** The expired lease this acquisition replaced. */
  taken_over: DriveLeaseHolderView.optional(),
  current_holder: DriveLeaseHolderView.optional(),
}).strict();
export type AcquireDriveLeaseResult = z.infer<typeof AcquireDriveLeaseResult>;

export const HeartbeatDriveLeaseInput = z.object({ ttl_seconds: ttl.optional() }).strict();
export type HeartbeatDriveLeaseInput = z.infer<typeof HeartbeatDriveLeaseInput>;

/** Idempotent: releasing a lease that is already gone (expired and taken over, or released before) answers `released:false`. */
export const ReleaseDriveLeaseResult = z.object({ released: z.boolean(), lease_id: z.string().min(1) }).strict();
export type ReleaseDriveLeaseResult = z.infer<typeof ReleaseDriveLeaseResult>;

/** `acp leases get <scope>`: the lease of one scope, or null when nobody holds it (free is a normal answer, not an error). An expired lease nobody took over is still shown, with `state: "expired"`. */
export const DriveLeaseGetResult = z.object({ scope: DriveLeaseScope, lease: DriveLease.nullable() }).strict();
export type DriveLeaseGetResult = z.infer<typeof DriveLeaseGetResult>;

/** `GET /leases`: live leases by default; `state=all` also lists the expired ones that nobody has taken over yet. */
export const DriveLeaseListQuery = z.object({ scope: DriveLeaseScope.optional(), state: z.enum(["live", "all"]).optional() }).strict();
export type DriveLeaseListQuery = z.infer<typeof DriveLeaseListQuery>;
export const DriveLeaseListResponse = z.object({ leases: z.array(DriveLease) }).strict();
export type DriveLeaseListResponse = z.infer<typeof DriveLeaseListResponse>;
