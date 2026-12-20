#!/usr/bin/env node
// Cross-platform entry of the ACP MCP server (stdio). Same program as `node --import tsx packages/mcp/src/index.ts`, but it runs from any working directory
// (tsx is resolved from the repository, not from the cwd), on any OS and in any shell. Register it in an MCP client by absolute path, see docs/mcp.md:
//   node <repo>/packages/mcp/bin/acp-mcp.mjs
// The Runtime the tools talk to is ACP_URL of the client's environment (default the production Runtime http://127.0.0.1:8789).
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Same as `node --import tsx`: register the TypeScript loader, then run the server module.
await import(import.meta.resolve('tsx'));
await import(pathToFileURL(resolve(fileURLToPath(import.meta.url), '..', '..', 'src', 'index.ts')).href);
