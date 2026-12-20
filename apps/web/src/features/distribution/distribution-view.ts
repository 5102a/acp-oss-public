/** Both historical timestamp IDs and current durable UUID IDs are valid receipts. */
export function distributionRunIdFromError(message: unknown): string | undefined {
  return String(message ?? "").match(/\bdist_[a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*/)?.[0];
}
