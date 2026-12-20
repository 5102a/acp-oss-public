import assert from "node:assert/strict";
import test from "node:test";
import { asrHasContextEchoWarning } from "../src/features/node-ops/AsrWorkflowResults.tsx";

test("context echo warnings are read from actual transcript records without changing their text", () => {
  const record = JSON.stringify({ text: "上下文原句和识别正文", srt: "1\n00:00:00,000 --> 00:00:01,000\n上下文原句", warnings: ["possible_context_echo"] });
  assert.equal(asrHasContextEchoWarning(record), true);
  assert.equal(JSON.parse(record).text, "上下文原句和识别正文");
  assert.equal(JSON.parse(record).srt.includes("上下文原句"), true);
  assert.equal(asrHasContextEchoWarning(JSON.stringify({ metadata: { warnings: ["possible_context_echo"] } })), true);
  assert.equal(asrHasContextEchoWarning(JSON.stringify({ raw_result: { warnings: ["possible_context_echo"] } })), true);
});

test("a transcript mentioning a warning code does not fabricate warning metadata", () => {
  assert.equal(asrHasContextEchoWarning(JSON.stringify({ text: "possible_context_echo", warnings: ["approximate_segment_timing"] })), false);
  assert.equal(asrHasContextEchoWarning("invalid JSON"), false);
  assert.equal(asrHasContextEchoWarning(undefined), false);
});
