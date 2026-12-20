import type { FastifyInstance } from "fastify";
import { AcquireDriveLeaseInput, AcquireDriveLeaseResult, DriveLease, DriveLeaseListQuery, DriveLeaseListResponse, HeartbeatDriveLeaseInput, ReleaseDriveLeaseResult } from "@acp/contract";
import type { DriveLeaseService } from "../drive-lease-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/**
 * Drive leases (packages/contract/src/system/leases.ts): which driver holds a long flow (`song:<id>`, `mv:<song>:<aspect>`, any `<kind>:<id>`).
 * A lease held by somebody else is a normal 200 answer (`acquired:false`), so a driver that loses the race can say who is ahead of it.
 */
export function registerLeaseRoutes(app: FastifyInstance, leases: DriveLeaseService): void {
  app.post("/leases", async req => responseContract(AcquireDriveLeaseResult, leases.acquire(coerce(AcquireDriveLeaseInput, parseBody(req.body)))));
  app.post("/leases/:id/heartbeat", async req => {
    const input = coerce(HeartbeatDriveLeaseInput, req.body === undefined ? {} : parseBody(req.body));
    return responseContract(DriveLease, leases.heartbeat((req.params as { id: string }).id, input.ttl_seconds));
  });
  app.delete("/leases/:id", async req => responseContract(ReleaseDriveLeaseResult, leases.release((req.params as { id: string }).id)));
  app.get("/leases", async req => responseContract(DriveLeaseListResponse, { leases: leases.list(coerce(DriveLeaseListQuery, (req.query ?? {}) as Record<string, unknown>)) }));
}
