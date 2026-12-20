import assert from "node:assert/strict";
import test from "node:test";
import * as MusicSettings from "../src/features/music/music-settings.ts";
import { musicSummary, musicTask } from "../src/features/music/music-settings.ts";
import { portsForNodeConfig } from "@acp/contract";

// YuE2 generation and MuLaCover remix are deleted routes (MuLaCover with the other old music routes, 2026-11-07): a music-mode audio node is
// historical, summarized read-only, and the page has no settings builder left that could write one.
test("music-mode audio nodes are historical: summarized read-only, with no settings builder", () => {
  assert.deepEqual(Object.keys(MusicSettings).sort(), ["musicSummary", "musicTask"]);
  assert.equal(musicSummary({ mode: "music", music_model: "yue2", duration_seconds: 45 }), "历史 YuE2 歌曲 · 只读");
  assert.equal(musicSummary({ mode: "music", music_task: "remix", music_model: "mulacover" }), "历史 MuLaCover 重新编曲 · 只读");
  assert.equal(musicTask({}), "generate");
  assert.equal(musicTask({ music_model: "mulacover" }), "remix");
  assert.equal(musicTask({ music_task: "generate", music_model: "mulacover" }), "generate");
});

test("a historical MuLaCover node keeps its reference_audio port, so its saved edges stay valid", () => {
  const bound = portsForNodeConfig("material.audio", { mode: "music", music_task: "remix", music_model: "mulacover", reference_audio_material_id: "source-audio" });
  assert.equal(bound.find((port) => port.name === "reference_audio")?.kind, "material.audio");
  assert.equal(bound.find((port) => port.name === "reference_audio")?.required, false, "bound material satisfies the reference requirement");
  const linked = portsForNodeConfig("material.audio", { mode: "music", music_task: "remix", music_model: "mulacover" });
  assert.equal(linked.find((port) => port.name === "reference_audio")?.required, true);
});
