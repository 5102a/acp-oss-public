// A stand-in for packages/cli/src/index.ts in MCP adapter tests: prints what the adapter handed it as one JSON line, so a test can assert the argv, the stdin body and the environment
// of a call without a Runtime. Behaviour switches (set in the test's process.env, inherited by the child):
//   ACP_ECHO_SLEEP_MS  wait this long before answering (timeout tests)
//   ACP_ECHO_BYTES     answer with a `padding` string of about this many bytes, made of a 3-byte character (output cap and UTF-8 tests)
//   ACP_ECHO_EXIT      exit with this code (default 0)
let stdin = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) stdin += chunk;
const sleep = Number(process.env.ACP_ECHO_SLEEP_MS ?? 0);
if (sleep > 0) await new Promise(done => setTimeout(done, sleep));
const bytes = Number(process.env.ACP_ECHO_BYTES ?? 0);
const result = { ok: true, echo: { argv: process.argv.slice(2), stdin, url: process.env.ACP_URL, human: process.env.ACP_SOP_HUMAN_TOKEN, operator: process.env.ACP_SOP_OPERATOR_TOKEN } };
if (bytes > 0) result.padding = '中'.repeat(Math.ceil(bytes / 3));
process.stdout.write(JSON.stringify(result) + '\n');
process.exitCode = Number(process.env.ACP_ECHO_EXIT ?? 0);
