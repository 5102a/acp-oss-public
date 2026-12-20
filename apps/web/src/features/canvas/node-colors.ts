/**
 * The colour tags a user can put on a node. The hex is the value stored in the graph (`ui_tag_color` on the node, and a text node's
 * `background_color`), so it is data, not styling: it stays as it was saved. "清除" (empty colour) removes the tag.
 */
export const NODE_TAG_COLORS: ReadonlyArray<{ color: string; label: string }> = [
  { color: "", label: "清除" },
  { color: "#36b6c8", label: "青色" },
  { color: "#6e80da", label: "蓝色" },
  { color: "#a360d5", label: "紫色" },
  { color: "#d18a4b", label: "橙色" },
  { color: "#c9b53d", label: "黄色" },
];

/** Background colours of a text node (`background_color`), stored as the hex. "默认" (empty) removes the colour. */
export const TEXT_BACKGROUND_COLORS: ReadonlyArray<{ color: string; label: string }> = [
  { color: "", label: "默认" },
  { color: "#222222", label: "深灰" },
  { color: "#202b3d", label: "深蓝" },
  { color: "#263a31", label: "深绿" },
  { color: "#3a2b3d", label: "深紫" },
  { color: "#3b3028", label: "暖棕" },
];
