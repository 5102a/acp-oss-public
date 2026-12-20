import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { freePort } from "../../../tests/helpers/owned-runtime-process.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const runtimeScript = join(repoRoot, "packages", "runtime", "src", "bootstrap", "server.ts");
const dataDir = mkdtempSync(join(tmpdir(), "acp-mcp-smoke-"));

async function startRuntime(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import", "tsx", runtimeScript], {
    cwd: repoRoot,
    env: { ...process.env, ACP_PORT: String(port), ACP_HOST: "127.0.0.1", ACP_DATA_DIR: dataDir, ACP_DATA_ROOT: dataDir,
      ACP_DB_PATH: join(dataDir, 'skills-router', 'acp.sqlite'), ACP_MATERIALS_DIR: join(dataDir, 'skills-router', 'materials'),
      ACP_RELEASES_DIR: join(dataDir, 'releases'), ACP_DANCE_DIR: join(dataDir, 'dance-motion'), ACP_ADAPTER: "mock", ACP_ENABLE_COMFY_GEN: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  // A busy machine (the parallel gates share the CPUs) can need well over ten seconds to start a Runtime: allow a minute.
  for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
    if (child.exitCode !== null) throw new Error(`isolated Runtime exited ${child.exitCode}: ${stderr}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return child;
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`isolated Runtime did not become healthy: ${stderr}`);
}

async function stopRuntime(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolveClose) => child.once("close", () => resolveClose()));
  child.kill("SIGTERM");
  await Promise.race([closed, new Promise<void>((resolveWait) => setTimeout(resolveWait, 15_000))]);
  if (child.exitCode === null && child.signalCode === null) throw new Error(`owned Runtime PID ${child.pid} did not stop after SIGTERM`);
}

const port = await freePort();
const runtime = await startRuntime(port);
const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
env.ACP_URL = `http://127.0.0.1:${port}`;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--import", "tsx", "packages/mcp/src/index.ts"],
  cwd: repoRoot,
  env,
  stderr: "pipe",
});
transport.stderr?.on("data", (chunk) => process.stderr.write(chunk));
const client = new Client({ name: "acp-mcp-smoke", version: "0.6.0" });

try {
  await client.connect(transport);
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 6);
  for (const name of ["acp_catalog", "acp_help", "acp_schema", "acp_read", "acp_write", "acp_spend"]) assert.ok(listed.tools.some((tool) => tool.name === name), `missing generic tool: ${name}`);
  for (const tool of listed.tools) assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", `${tool.name} carries annotations`);
  // human_only decisions are made by the user on the web page: no tool offers them (their CLI commands are refused locally with exit 22).
  for (const name of ["stage_accept", "stage_reject", "baseline_proposal_accept", "baseline_proposal_reject"]) assert.ok(!listed.tools.some((tool) => tool.name === name), `human_only tool still registered: ${name}`);

  const discovered=await client.callTool({name:'acp_catalog',arguments:{}});
  assert.equal(discovered.isError??false,false);
  const commandText=discovered.content.find(item=>item.type==='text');
  assert.ok(commandText&&commandText.type==='text');
  const index=JSON.parse(commandText.text);
  assert.equal(index.view,'index');assert.ok(index.catalog_revision);assert.ok(index.commands.some((c:{command:string})=>c.command==='graph job-cancel'));
  assert.ok(commandText.text.length<100_000,'the default acp_commands answer is the compact index, not the catalog');
  const mvOnly=JSON.parse((await client.callTool({name:'acp_catalog',arguments:{group:'mv',effect:['paid','human_only']}})).content.find(item=>item.type==='text')!.text as string);
  assert.ok(mvOnly.commands.length>0&&mvOnly.commands.every((c:{command:string;effect:string})=>c.command.startsWith('mv ')&&['paid','human_only'].includes(c.effect)));
  const one=JSON.parse((await client.callTool({name:'acp_help',arguments:{command:'mv status'}})).content.find(item=>item.type==='text')!.text as string);
  assert.equal(one.view,'command');assert.deepEqual(one.commands.map((c:{command:string})=>c.command),['mv status']);
  const badFilter=await client.callTool({name:'acp_catalog',arguments:{group:'no-such-group'}});
  assert.equal(badFilter.isError,true,'an unknown group is a VALIDATION_FAILED failure');
  const common=await client.callTool({name:'acp_read',arguments:{command:'tasks list'}});
  assert.equal(common.isError??false,false);
  const commonText=common.content.find(item=>item.type==='text');assert.ok(commonText&&commonText.type==='text');assert.ok(Array.isArray(JSON.parse(commonText.text)));

  // The generic tools run any catalog command by effect class against the same Runtime.
  const readTasks = await client.callTool({ name: 'acp_read', arguments: { command: 'tasks list' } });
  assert.equal(readTasks.isError ?? false, false);
  const readStructured = readTasks.structuredContent as { ok: boolean; exit_class: string; result: unknown[] };
  assert.deepEqual([readStructured.ok, readStructured.exit_class, Array.isArray(readStructured.result)], [true, 'ok', true]);
  const generic = await client.callTool({ name: 'acp_write', arguments: { command: 'projects create', input: { name: 'MCP generic smoke' } } });
  assert.equal(generic.isError ?? false, false);
  const genericProject = JSON.parse((generic.content.find((item) => item.type === 'text') as { text: string }).text).project_id as string;
  const genericGet = await client.callTool({ name: 'acp_read', arguments: { command: 'projects get', positional: [genericProject] } });
  assert.equal(JSON.parse((genericGet.content.find((item) => item.type === 'text') as { text: string }).text).project_id, genericProject);
  const wrongClass = await client.callTool({ name: 'acp_spend', arguments: { command: 'tasks list' } });
  assert.equal(wrongClass.isError, true, 'a read command is not an acp_spend command');
  const refusedFlag = await client.callTool({ name: 'acp_read', arguments: { command: 'tasks list', flags: { 'base-url': 'http://127.0.0.1:1' } } });
  assert.equal(refusedFlag.isError, true, '--base-url cannot be set through MCP');
  const humanOnly = await client.callTool({ name: 'acp_write', arguments: { command: 'projects purge', positional: [genericProject] } });
  assert.equal(humanOnly.isError, true, 'human_only commands are not runnable through MCP');
  assert.equal((await client.callTool({ name: 'acp_read', arguments: { command: 'projects get', positional: [genericProject] } })).isError ?? false, false, 'the refused purge removed nothing');

  const called = await client.callTool({ name: "acp_read", arguments: { command: "describe", positional: ["text-to-image"] } });
  assert.equal(called.isError ?? false, false);
  const text = called.content.find((item) => item.type === "text");
  assert.ok(text && text.type === "text");
  const parsed = JSON.parse(text.text);
  assert.equal(parsed.pipeline, "text-to-image");
  assert.ok(Array.isArray(parsed.variants));
  assert.ok(parsed.input_json_schema);
  const savedCases = await client.callTool({ name: "acp_write", arguments: { command: "template-cases set", positional: ["t2i-krea"], input: { case_images: ["mat_test_case"] } } });
  assert.equal(savedCases.isError ?? false, false);
  const listedCases = await client.callTool({ name: "acp_read", arguments: { command: "template-cases list" } });
  assert.equal(listedCases.isError ?? false, false);
  const casesText = listedCases.content.find((item) => item.type === "text");
  assert.ok(casesText && casesText.type === "text");
  assert.deepEqual(JSON.parse(casesText.text)["t2i-krea"], ["mat_test_case"]);
  const createdProject = await client.callTool({ name: "acp_write", arguments: { command: "projects create", input: { name: "MCP session smoke" } } });
  assert.equal(createdProject.isError ?? false, false);
  const projectText = createdProject.content.find((item) => item.type === "text");
  assert.ok(projectText && projectText.type === "text");
  const projectId = JSON.parse(projectText.text).project_id as string;
  const createdSession = await client.callTool({ name: "acp_write", arguments: { command: "agent-session create", input: { project_id: projectId } } });
  assert.equal(createdSession.isError ?? false, false);
  const sessionText = createdSession.content.find((item) => item.type === "text");
  assert.ok(sessionText && sessionText.type === "text");
  const session = JSON.parse(sessionText.text);
  assert.equal(session.execution_mode, "deterministic_preview");
  const readSession = await client.callTool({ name: "acp_read", arguments: { command: "agent-session get", positional: [session.session_id] } });
  assert.equal(readSession.isError ?? false, false);
  const channelHealth = await client.callTool({ name: "acp_read", arguments: { command: "distribution health" } });
  assert.equal(channelHealth.isError ?? false, false);
  const healthText = channelHealth.content.find((item) => item.type === "text");
  assert.ok(healthText && healthText.type === "text");
  assert.equal(JSON.parse(healthText.text).douyin.ok, false);
  console.log(JSON.stringify({ ok: true, tools: listed.tools.length, called: "describe_pipeline", pipeline: parsed.pipeline }, null, 2));
} finally {
  await client.close();
  await stopRuntime(runtime);
}
