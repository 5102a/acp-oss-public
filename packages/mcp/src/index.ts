import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { machineNetwork } from "@acp/contract/system";
import { loadCatalog } from "./catalog-tools.ts";
import { createCliExecutor, executorModeFromEnv } from "./executor.ts";
import { CLI_SCRIPT, REPO_ROOT, createAcpMcpServer } from "./server.ts";

/** The stdio entry: `node packages/mcp/bin/acp-mcp.mjs` (any working directory) or `node --import tsx packages/mcp/src/index.ts` from the repository root. */
const baseUrl = machineNetwork(process.env, { host: { resolve, readFile: path => readFileSync(path, 'utf8'), platform: process.platform } }).runtimeUrl;
const executorMode = executorModeFromEnv(process.env);
if (executorMode !== 'subprocess') {
  // Short read commands run inside this process (executor.ts). They must see what a subprocess would: the CLI's working directory, and no human or operator credential
  // (a tool call never carries them; callCli blanks them for a child, and nothing in this process uses them).
  process.chdir(REPO_ROOT);
  process.env.ACP_SOP_HUMAN_TOKEN = '';
  process.env.ACP_SOP_OPERATOR_TOKEN = '';
  // A promise a command leaves behind must not end the server the way it would end a one-shot process.
  process.on('unhandledRejection', reason => { console.error(`[acp-mcp] unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`); });
}
// The tools are generated from the catalog of the CLI this server runs; one offline `acp commands --full` call reads it. Without it there is nothing to offer.
const catalog = await loadCatalog({ script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl }).catch(error => {
  console.error(`[acp-mcp] cannot start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
const executor = createCliExecutor({ script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl, commands: catalog.commands, mode: executorMode });
const server = createAcpMcpServer({ catalog, baseUrl, executor });
await server.connect(new StdioServerTransport());
console.error(`[acp-mcp] official SDK stdio server ready (catalog_revision ${catalog.revision}, ${catalog.commands.length} commands, Runtime ${baseUrl}, executor ${executorMode})`);
// The first load of the CLI's modules is the slow part of an in-process call; do it now, while the client is still reading the tool list.
void executor.warm();
