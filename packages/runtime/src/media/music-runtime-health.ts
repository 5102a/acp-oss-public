/** The local music worker was deleted with the old music routes (2026-11-07); /health still reports its fields, always false. */
export async function probeMusicRuntime() {
  return { worker_ok: false, yue2: false, mulacover: false };
}
