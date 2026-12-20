import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("actual MCP exposes strict SOP actions without human decide and preserves diagnostic errors", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "packages/mcp/src/index.ts"], env: { ...process.env, ACP_SOP_HUMAN_TOKEN: "cpu-test-not-a-real-secret" } as Record<string, string>, stderr: "pipe" });
  const client = new Client({ name: "sop-cpu-contract", version: "1" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const write = listed.tools.find(tool => tool.name === "acp_write")!;
    const commands = (write.inputSchema.properties!.command as { enum: string[] }).enum;
    assert.ok(commands.includes("sop advance"));
    assert.ok(!commands.includes("sop decide"));
    const diagnostic = await client.callTool({ name: "acp_write", arguments: { command: "h3 check-prompt", input: { text: "invalid prompt" } } });
    assert.equal(diagnostic.isError, true); // Real worker failure retains CLI's semantic error.
    assert.equal(JSON.stringify(diagnostic).includes("cpu-test-not-a-real-secret"), false);
  } finally { await client.close(); }
});
