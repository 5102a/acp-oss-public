import test from "node:test";
import assert from "node:assert/strict";
import { parseKeyValuePairs, replaceEditInstructionSlot, stripKeyValuePairs } from "../src/agent/skills-router.ts";
import { readMusicReviewJSON } from "../src/music/music-review-json.ts";
import { gatewayReplyText } from "../src/music/song-dual-listening.ts";

const ADVERSARIAL_LENGTH = 200_000;
const MAX_ELAPSED_MS = 500;

test("key=value scanning preserves the quoted/unquoted grammar and stays linear on adversarial dashes", () => {
  assert.deepEqual(
    parseKeyValuePairs('prompt="霓虹 雨夜" mode=\'x\' Platform=douyin empty=""'),
    { prompt: "霓虹 雨夜", mode: "x", platform: "douyin", empty: "" },
  );
  assert.equal(stripKeyValuePairs('title="a b" mode=x 确认发布'), "  确认发布");
  const adversarial = "-".repeat(ADVERSARIAL_LENGTH);
  let started = performance.now();
  const parsed = parseKeyValuePairs(adversarial);
  const parseMs = performance.now() - started;
  assert.deepEqual(parsed, {});
  assert.ok(parseMs < MAX_ELAPSED_MS, `parseKeyValuePairs took ${parseMs}ms`);
  started = performance.now();
  const stripped = stripKeyValuePairs(`${adversarial}确认`);
  const stripMs = performance.now() - started;
  assert.equal(stripped, `${adversarial}确认`);
  assert.ok(stripMs < MAX_ELAPSED_MS, `stripKeyValuePairs took ${stripMs}ms`);
});

test("edit-instruction slot replacement is linear and preserves first-match replacement semantics", () => {
  assert.equal(replaceEditInstructionSlot("前缀 [编辑指令: 换背景] 后缀", "蓝色背景"), "前缀 蓝色背景 后缀");
  assert.equal(replaceEditInstructionSlot("[编辑指令:][编辑指令:x]", "P"), "[编辑指令:]P");
  assert.equal(replaceEditInstructionSlot("没有占位符", "P"), "没有占位符");
  assert.equal(
    replaceEditInstructionSlot("A[编辑指令:x]B", "<$&|$`|$'>"),
    "A<[编辑指令:x]|A|B>B",
  );
  const adversarial = "[编辑指令:".repeat(Math.floor(ADVERSARIAL_LENGTH / 6));
  const started = performance.now();
  const result = replaceEditInstructionSlot(adversarial, "P");
  const elapsed = performance.now() - started;
  assert.equal(result, adversarial);
  assert.ok(elapsed < MAX_ELAPSED_MS, `replaceEditInstructionSlot took ${elapsed}ms`);
});

test("music review JSON fence handling stays linear on adversarial whitespace", () => {
  assert.deepEqual(readMusicReviewJSON('```json\n{"ok":true}\n```'), { value: { ok: true }, normalizations: [] });
  const padded = `{"a":${" ".repeat(ADVERSARIAL_LENGTH)}1}`;
  let started = performance.now();
  const parsed = readMusicReviewJSON(padded);
  const paddedMs = performance.now() - started;
  assert.deepEqual(parsed, { value: { a: 1 }, normalizations: [] });
  assert.ok(paddedMs < MAX_ELAPSED_MS, `readMusicReviewJSON padded took ${paddedMs}ms`);
  const invalid = `{"a":1}x${"\t".repeat(ADVERSARIAL_LENGTH)}`;
  started = performance.now();
  assert.throws(() => readMusicReviewJSON(invalid), SyntaxError);
  const invalidMs = performance.now() - started;
  assert.ok(invalidMs < MAX_ELAPSED_MS, `readMusicReviewJSON invalid took ${invalidMs}ms`);
});

test("gateway reply fence handling preserves the envelope path and stays linear on adversarial tabs", () => {
  const content = '```json\n{"ok":true}\n```';
  const raw = JSON.stringify({ choices: [{ message: { content } }] });
  assert.deepEqual(gatewayReplyText(raw, { ok: true }), { text: content, source: "envelope_content" });
  const adversarial = `\`\`\`${"\t".repeat(ADVERSARIAL_LENGTH)}x`;
  const rawAdversarial = JSON.stringify({ choices: [{ message: { content: adversarial } }] });
  const started = performance.now();
  const result = gatewayReplyText(rawAdversarial, { ok: true });
  const elapsed = performance.now() - started;
  assert.deepEqual(result, { text: JSON.stringify({ ok: true }), source: "parsed_value" });
  assert.ok(elapsed < MAX_ELAPSED_MS, `gatewayReplyText took ${elapsed}ms`);
});
