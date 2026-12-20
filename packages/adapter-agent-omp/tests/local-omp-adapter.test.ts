import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { LocalOmpAgentAdapter, assertLocalOmpRouteAuthorization, type LocalOmpOptions } from "../src/local-omp-adapter.ts";

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

type SpawnCall = { command: string; args: string[]; options: Record<string, any> };
type Harness = {
  options: LocalOmpOptions;
  cliPath: string;
  cliDir: string;
  spawnCalls: SpawnCall[];
  stdinText: string[];
  step: (options?: LocalOmpOptions) => Promise<unknown>;
};

function harness(t: TestContext, overrides: Partial<LocalOmpOptions> = {}): Harness {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "acp-omp-adapter-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cliDir = join(root, "cli");
  mkdirSync(cliDir, { recursive: true });
  const cliPath = join(cliDir, process.platform === "win32" ? "omp-cli.exe" : "omp-cli");
  writeFileSync(cliPath, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") chmodSync(cliPath, 0o700);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const baseUrl = "http://127.0.0.1:43117/v1";
  const modelsPath = join(agentDir, "models.yml");
  writeFileSync(modelsPath, [
    "providers:",
    "  configured-review-provider:",
    `    baseUrl: ${baseUrl}`,
    "    apiKey: fixture-not-a-real-key",
    "    api: openai-completions",
    "    authHeader: true",
    "    models:",
    "      - id: reviewer-primary",
    "        reasoning: true",
    "        input: [text, image]",
    "        contextWindow: 128000",
    "        maxTokens: 8192",
    "",
  ].join("\n"));
  const spawnCalls: SpawnCall[] = [];
  const stdinText: string[] = [];
  const spawnImpl = ((command: string, args: string[], options: Record<string, any>) => {
    spawnCalls.push({ command, args: [...args], options });
    const child = new EventEmitter() as any;
    child.pid = 4242;
    child.stdin = { on: () => {}, end: (value: string) => { stdinText.push(String(value)); } };
    child.stdout = { on: () => {} };
    child.stderr = { on: () => {} };
    child.kill = () => true;
    queueMicrotask(() => child.emit("error", Object.assign(new Error("fixture spawn refusal"), { code: "ENOENT" })));
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  const options: LocalOmpOptions = {
    cliPath,
    cliSha256: sha256(readFileSync(cliPath)),
    agentDir,
    provider: "configured-review-provider",
    model: "reviewer-primary",
    reasoningEffort: "high",
    receiptDir: join(root, "receipts"),
    route: { kind: "explicit_env_route", api: "openai-completions", baseUrl },
    authorizeGatewayRoute: () => ({
      schema: "acp-omp-local-gateway-proof-v1",
      base_url: baseUrl,
      pid: process.pid,
      binary_sha256: sha256(readFileSync(cliPath)),
      config_sha256: sha256(readFileSync(modelsPath)),
      backend: "configured-gateway",
      model: "reviewer-primary",
      paid_credits: false,
      preview_fallback: false,
      other_provider_fallback: false,
    }),
    timeoutMs: 1000,
    spawnImpl,
    ...overrides,
  };
  const step = async (selected: LocalOmpOptions = options) => {
    const adapter = new LocalOmpAgentAdapter(selected);
    const session = await adapter.createSession("project-1");
    return adapter.step({
      sessionId: session.session_id,
      projectId: "project-1",
      input: { text: "USER_TEXT_SENTINEL", context: { professional_role: "ROLE_SENTINEL" } },
      currentGraphRevision: 0,
    });
  };
  return { options, cliPath, cliDir, spawnCalls, stdinText, step };
}

const isUnavailable = (error: any) => error?.name === "PlatformError" && error?.code === "ADAPTER_UNAVAILABLE" && error?.httpStatus === 503;

async function assertRejectedBeforeSpawn(options: LocalOmpOptions, spawnCalls: SpawnCall[], step: () => Promise<unknown>) {
  assert.throws(() => assertLocalOmpRouteAuthorization(options), isUnavailable);
  await assert.rejects(step, isUnavailable);
  assert.equal(spawnCalls.length, 0);
  assert.equal(existsSync(options.receiptDir), false, "authorization must fail before creating receipt state");
}

test("launches with shell:false and a fixed argv whitelist; prompt stays on stdin", async (t) => {
  const h = harness(t);
  assert.doesNotThrow(() => assertLocalOmpRouteAuthorization(h.options));
  await assert.rejects(h.step(), (error: any) => error?.code === "OMP_PROCESS_ERROR");
  assert.equal(h.spawnCalls.length, 1);
  const call = h.spawnCalls[0]!;
  assert.equal(call.command, realpathSync(h.cliPath));
  assert.equal(call.command, h.cliPath);
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.options.stdio, ["pipe", "pipe", "pipe"]);
  assert.ok(Array.isArray(call.args));
  const expectedPrefix = [
    "--print", "--mode=json", "--no-session", "--no-tools", "--no-lsp", "--no-pty", "--no-extensions",
    "--no-skills", "--no-rules", "--no-title", "--no-prewalk", "--thinking=high",
    "--model=configured-review-provider/reviewer-primary", "--cwd",
  ];
  assert.deepEqual(call.args.slice(0, expectedPrefix.length), expectedPrefix);
  assert.equal(call.args.length, expectedPrefix.length + 5);
  assert.equal(call.args[expectedPrefix.length + 1], "--config");
  assert.equal(call.args[expectedPrefix.length + 3], "--system-prompt");
  assert.equal(call.args.filter(arg => arg.startsWith("--model")).length, 1);
  const argv = call.args.join("\n");
  assert.equal(argv.includes("USER_TEXT_SENTINEL"), false);
  assert.equal(argv.includes("ROLE_SENTINEL"), false);
  assert.equal(h.stdinText.length, 1);
  assert.equal(h.stdinText[0], "专业角色：ROLE_SENTINEL\n\nUSER_TEXT_SENTINEL");
});

test("rejects a relative cliPath before spawning", async (t) => {
  const h = harness(t);
  const fixtureDir = mkdtempSync(join(process.cwd(), ".acp-omp-relative-"));
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const fixturePath = join(fixtureDir, process.platform === "win32" ? "omp-cli.exe" : "omp-cli");
  writeFileSync(fixturePath, readFileSync(h.cliPath));
  if (process.platform !== "win32") chmodSync(fixturePath, 0o700);
  const relativePath = relative(process.cwd(), fixturePath);
  assert.equal(isAbsolute(relativePath), false);
  assert.equal(sha256(readFileSync(relativePath)), h.options.cliSha256);
  const options = { ...h.options, cliPath: relativePath };
  await assertRejectedBeforeSpawn(options, h.spawnCalls, () => h.step(options));
});

test("rejects a symlinked cliPath before spawning", async (t) => {
  const h = harness(t);
  const linkPath = join(h.cliDir, process.platform === "win32" ? "omp-cli-link.exe" : "omp-cli-link");
  let linkedPath = linkPath;
  try {
    symlinkSync(h.cliPath, linkPath, "file");
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES", "UNKNOWN"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      // Unprivileged Windows cannot create file symlinks; a directory junction exercises the same realpath mismatch.
      const junction = join(h.cliDir, "omp-cli-junction");
      symlinkSync(h.cliDir, junction, "junction");
      linkedPath = join(junction, basename(h.cliPath));
    } else {
      throw error;
    }
  }
  assert.notEqual(realpathSync(linkedPath), linkedPath);
  const options = { ...h.options, cliPath: linkedPath };
  await assertRejectedBeforeSpawn(options, h.spawnCalls, () => h.step(options));
});

test("rejects a non-canonical cliPath before spawning", async (t) => {
  const h = harness(t);
  const alias = `${h.cliDir}${sep}..${sep}${basename(h.cliDir)}${sep}${basename(h.cliPath)}`;
  assert.notEqual(alias, h.cliPath);
  assert.equal(realpathSync(alias), h.cliPath);
  const options = { ...h.options, cliPath: alias };
  await assertRejectedBeforeSpawn(options, h.spawnCalls, () => h.step(options));
});

test("rejects a cliSha256 mismatch or malformed digest before spawning", async (t) => {
  const h = harness(t);
  const mismatch = { ...h.options, cliSha256: "0".repeat(64) };
  assert.notEqual(mismatch.cliSha256, h.options.cliSha256);
  await assertRejectedBeforeSpawn(mismatch, h.spawnCalls, () => h.step(mismatch));
  const malformed = { ...h.options, cliSha256: "not-a-sha256" };
  await assertRejectedBeforeSpawn(malformed, h.spawnCalls, () => h.step(malformed));
});

test("rejects a non-regular cliPath before spawning", async (t) => {
  const h = harness(t);
  const options = { ...h.options, cliPath: realpathSync(h.cliDir), cliSha256: "a".repeat(64) };
  await assertRejectedBeforeSpawn(options, h.spawnCalls, () => h.step(options));
});

test("rejects a non-executable regular file on POSIX before spawning", { skip: process.platform === "win32" }, async (t) => {
  const h = harness(t);
  chmodSync(h.cliPath, 0o600);
  const options = { ...h.options };
  await assertRejectedBeforeSpawn(options, h.spawnCalls, () => h.step(options));
});
