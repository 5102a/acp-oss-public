import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import type { SopReviewAbandonUnknownRequest } from "@acp/contract/sop";
import type { ArtifactReader, StageContext } from "../sop/service.ts";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Observation = { pid_absent: boolean; observed_at: string; probe_sha256: string };

/** Exact PID only, with observer visibility and explicit NoProcessFound handling.
 * Errors/access denial are never converted into absence. No kill or process scan. */
export function observeReviewPidAbsent(pid: number): Observation {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0 || /sandbox\./i.test(process.env.LOCALAPPDATA ?? "")) throw Error("SOP_REVIEW_ABANDON_OS_SCOPE");
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const code = `$ErrorActionPreference='Stop';$self=Get-Process -Id ${process.pid} -ErrorAction Stop;$absent=$false;try{$target=Get-Process -Id ${pid} -ErrorAction Stop}catch{if($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId*'){throw};$absent=$true};@{schema='acp-review-pid-observation-v1';observer_pid=$self.Id;pid=${pid};pid_absent=$absent;observed_at=[DateTime]::UtcNow.ToString('o')}|ConvertTo-Json -Compress`;
  const raw = execFileSync(executable, ["-NoProfile", "-NonInteractive", "-Command", code], { windowsHide: true, timeout: 10000, maxBuffer: 16384, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), value = JSON.parse(raw);
  if (value.schema !== "acp-review-pid-observation-v1" || value.observer_pid !== process.pid || value.pid !== pid || typeof value.pid_absent !== "boolean" || Math.abs(Date.now() - Date.parse(value.observed_at)) > 30000) throw Error("SOP_REVIEW_ABANDON_OS_UNVERIFIED");
  return { pid_absent: value.pid_absent, observed_at: value.observed_at, probe_sha256: hash(JSON.stringify({ script_sha256: hash(code), powershell_sha256: hash(readFileSync(executable)), raw_sha256: hash(raw) })) };
}

/** Trusted Runtime composition only. The public snapshot does not distribute
 * host-specific native publication evidence; fail closed rather than minting
 * a proof. */
export function reviewAbandonUnknownProofProvider(dataRoot: string, db: DatabaseSync, reader: ArtifactReader,
  authorizedCli: (project: string) => { cli_sha256: string; provider: string; model: string } | null,
  observePid: (pid: number) => Observation = observeReviewPidAbsent) {
  void dataRoot; void db; void reader; void authorizedCli; void observePid;
  return async (_context: StageContext, _input: SopReviewAbandonUnknownRequest): Promise<Record<string, unknown>> => {
    throw new Error("SOP_REVIEW_ABANDON_PROOF_UNAVAILABLE: host-specific native publication evidence is not distributed in the public snapshot");
  };
}
