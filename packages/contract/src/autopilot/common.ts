import { z } from "zod";

/**
 * Primitives shared by the autopilot contracts (docs/plans/production-autopilot-20261111.md section 5). Named with the Autopilot prefix on purpose: this module is re-exported
 * from the contract root (the CLI reads its schema names from there), so a generic name such as `Id` must not leak.
 */
export const AutopilotId = z.string().min(1).max(300);
export const AutopilotSha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const AutopilotTimestamp = z.string().datetime({ offset: true });

/** The two things the autopilot produces. */
export const AUTOPILOT_KINDS = ["mv", "drama"] as const;
export const AutopilotKind = z.enum(AUTOPILOT_KINDS);
export type AutopilotKind = z.infer<typeof AutopilotKind>;

/** Both product flows show the same 8 user steps on the page (docs/product-spec.md section 11). */
export const AUTOPILOT_STEP_COUNT = 8;
