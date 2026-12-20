import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

/** Choose the actual registered effect tool; refused commands still exercise the schema boundary. */
export async function callCommand(client: Client, args: Record<string, unknown> & { command: string }) {
  const { tools } = await client.listTools();
  const name = tools.find(tool => (tool.inputSchema.properties?.command as { enum?: string[] } | undefined)?.enum?.includes(args.command))?.name ?? 'acp_write';
  return client.callTool({ name, arguments: args });
}

export function commandNames(tools: Awaited<ReturnType<Client['listTools']>>['tools']) {
  return tools.flatMap(tool => (tool.inputSchema.properties?.command as { enum?: string[] } | undefined)?.enum ?? []);
}
