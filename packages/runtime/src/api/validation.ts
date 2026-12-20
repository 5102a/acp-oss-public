import { PlatformError, SubmitRequest } from "@acp/contract";

/** Shared Runtime HTTP boundary helpers; route modules should not reach into server.ts. */
export function parseBody(body: unknown): Record<string, unknown> {
  if (body == null || typeof body !== "object" || Array.isArray(body)) {
    throw new PlatformError("VALIDATION_FAILED", "Request body must be a JSON object", "Send a JSON body matching the request contract.", 400);
  }
  return body as Record<string, unknown>;
}

export function coerceSubmit(body: Record<string, unknown>): SubmitRequest {
  return coerce(SubmitRequest, body);
}

export function coerce<T>(schema: { safeParse(body: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string }> } } }, body: Record<string, unknown>): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new PlatformError("VALIDATION_FAILED", issues, "Fix the request fields to match the contract.", 400);
  }
  return parsed.data;
}
