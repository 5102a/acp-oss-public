import { runCli } from './run-cli.ts';

/**
 * @acp/cli — the process entry (`node --import tsx packages/cli/src/index.ts <command> ...`, `acp`, `bin/acp.mjs`). The command line is run by runCli (run-cli.ts), which gets
 * the process streams here: stdout is pure JSON, stderr is logs, the exit code is process.exitCode. The same function runs inside the MCP server for short read commands.
 * It must start under plain node (strip-only TypeScript): no parameter properties, enums or namespaces in this file or in the modules it imports statically.
 */
const raw = process.argv.slice(2);
// When launched as `tsx src/index.ts <cmd>...`, argv[2] is the script path;
// when launched as an installed bin, it is already the subcommand. Drop the
// script path form so both invocation styles work.
const droppedScript = raw[0] && raw[0].includes("index.ts") ? raw.slice(1) : raw;

void runCli(droppedScript, {
  stdout: text => { process.stdout.write(text); },
  stderr: text => { process.stderr.write(text); },
  setExitCode: code => { process.exitCode = code; },
  // After a failure the exit code is set and the event loop drains; an unref'd timer ends a process something still holds open.
  scheduleHardExit: code => { setTimeout(() => process.exit(code), 2000).unref(); },
});
