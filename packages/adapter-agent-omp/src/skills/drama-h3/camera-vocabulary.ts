/**
 * MiniMax H3 视频镜头语言参考库与类型定义
 * 
 * 严格按照 h3-camera-guide.md 与官方 Base 规范设计：
 * - 缩写为摄影术语，向模型提交时展开为自然语言
 * - 运镜三维度：运动类型 (Motion Type) + 幅度 (Amplitude) + 速度 (Speed)
 * - 景别系统：身体边界与空间尺度 (ECU ~ EWS)
 * - 光影与构图修饰词
 */

export type CameraMovementType =
  | "static"
  | "push_in"
  | "pull_out"
  | "pan_left"
  | "pan_right"
  | "tilt_up"
  | "tilt_down"
  | "truck_left"
  | "truck_right"
  | "pedestal_up"
  | "pedestal_down"
  | "orbit_arc"
  | "tracking"
  | "zoom_in"
  | "zoom_out"
  | "roll_cw"
  | "roll_ccw"
  | "dolly_zoom";

export type MovementAmplitude = "small" | "medium" | "large";
export type MovementSpeed = "slow" | "normal" | "fast";

export type ShotScale =
  | "extreme_close_up" // ECU / XCU
  | "close_up"         // CU
  | "medium_close_up"  // MCU
  | "medium_shot"      // MS
  | "medium_full_shot" // MFS
  | "full_shot"        // FS
  | "wide_shot"        // WS / LS
  | "extreme_wide_shot"// EWS / ELS
  | "over_the_shoulder"// OTS
  | "point_of_view";   // POV

export type CameraAngle =
  | "eye_level"
  | "low_angle"
  | "high_angle"
  | "dutch_angle"
  | "overhead_birds_eye"
  | "ground_level";

export type LightingStyle =
  | "natural_soft"
  | "dramatic_chiaroscuro"
  | "cinematic_rim"
  | "neon_cyberpunk"
  | "warm_golden_hour"
  | "cold_moonlight"
  | "harsh_overhead"
  | "noir_high_contrast";

export type CompositionStyle =
  | "rule_of_thirds"
  | "center_framed"
  | "leading_lines"
  | "symmetry"
  | "depth_layered"
  | "foreground_framing"
  | "negative_space";

export interface CameraSpec {
  movement: CameraMovementType;
  amplitude?: MovementAmplitude;
  speed?: MovementSpeed;
  scale?: ShotScale;
  angle?: CameraAngle;
  lighting?: LightingStyle;
  composition?: CompositionStyle;
  focusTarget?: string;
  notes?: string;
}

export interface ShotScaleDefinition {
  code: string;
  cn: string;
  enExpanded: string;
  description: string;
}

export const SHOT_SCALE_DEFINITIONS: Record<ShotScale, ShotScaleDefinition> = {
  extreme_close_up: {
    code: "ECU",
    cn: "大特写",
    enExpanded: "extreme close-up of the eyes and micro-expressions",
    description: "聚焦眼部、嘴唇、伤口或微小物体细节",
  },
  close_up: {
    code: "CU",
    cn: "特写",
    enExpanded: "close-up of the face",
    description: "面部特写，清晰展现情绪",
  },
  medium_close_up: {
    code: "MCU",
    cn: "中近景",
    enExpanded: "medium close-up, framed from the chest upward",
    description: "胸部以上构图，兼顾表情与上半身动作",
  },
  medium_shot: {
    code: "MS",
    cn: "中景",
    enExpanded: "medium shot, framed from the waist upward",
    description: "腰部以上构图，经典对话与互动景别",
  },
  medium_full_shot: {
    code: "MFS",
    cn: "中全景",
    enExpanded: "medium full shot, framed from the knees upward",
    description: "膝盖以上构图（美式镜头），展示肢体动作与武器握持",
  },
  full_shot: {
    code: "FS",
    cn: "全景/全身",
    enExpanded: "full-body shot, head and feet clearly visible",
    description: "全身入镜，头顶与脚底完整保留，展示人物与地面站位",
  },
  wide_shot: {
    code: "WS",
    cn: "远景",
    enExpanded: "wide shot showing the characters and surrounding environment",
    description: "人物置于宽阔环境中，交代空间关系与整体局势",
  },
  extreme_wide_shot: {
    code: "EWS",
    cn: "大远景",
    enExpanded: "extreme wide shot, the figures small within the expansive landscape",
    description: "宏大远景，人物渺小，强调环境体量与宏大气魄",
  },
  over_the_shoulder: {
    code: "OTS",
    cn: "越肩镜头",
    enExpanded: "over-the-shoulder view from behind the near character",
    description: "越过前景人物肩膀拍摄对话对象，建立纵深对话关系",
  },
  point_of_view: {
    code: "POV",
    cn: "主观视点",
    enExpanded: "first-person point-of-view shot",
    description: "第一人称视角，代入感强",
  },
};

export interface CameraMovementTemplate {
  cnName: string;
  h3StandardTerm: string;
  defaultSentence: (subject?: string, target?: string) => string;
}

export const CAMERA_MOVEMENT_TEMPLATES: Record<CameraMovementType, CameraMovementTemplate> = {
  static: {
    cnName: "固定镜头",
    h3StandardTerm: "Static Shot",
    defaultSentence: (subj = "the scene") => `The camera holds a static shot focused on ${subj}.`,
  },
  push_in: {
    cnName: "推镜头 (前进)",
    h3StandardTerm: "Push In",
    defaultSentence: (subj = "the subject") => `The camera pushes in smoothly toward ${subj}.`,
  },
  pull_out: {
    cnName: "拉镜头 (后退)",
    h3StandardTerm: "Pull Out",
    defaultSentence: (subj = "the subject") => `The camera pulls out gradually, widening the view around ${subj}.`,
  },
  pan_left: {
    cnName: "左摇 (原地横摆)",
    h3StandardTerm: "Pan Left",
    defaultSentence: (_subj, target = "frame left") => `From a fixed position, the camera pans left toward ${target}.`,
  },
  pan_right: {
    cnName: "右摇 (原地横摆)",
    h3StandardTerm: "Pan Right",
    defaultSentence: (_subj, target = "frame right") => `From a fixed position, the camera pans right toward ${target}.`,
  },
  tilt_up: {
    cnName: "上摇 (原地仰摆)",
    h3StandardTerm: "Tilt Up",
    defaultSentence: (subj = "the subject") => `From a fixed position, the camera tilts upward across ${subj}.`,
  },
  tilt_down: {
    cnName: "下摇 (原地俯摆)",
    h3StandardTerm: "Tilt Down",
    defaultSentence: (subj = "the subject") => `The camera tilts down along ${subj} toward the ground.`,
  },
  truck_left: {
    cnName: "左移 (横移跟随)",
    h3StandardTerm: "Truck Left",
    defaultSentence: (subj = "the subject") => `The camera trucks left horizontally along the lateral line with ${subj}.`,
  },
  truck_right: {
    cnName: "右移 (横移跟随)",
    h3StandardTerm: "Truck Right",
    defaultSentence: (subj = "the subject") => `The camera trucks right horizontally, creating foreground parallax beside ${subj}.`,
  },
  pedestal_up: {
    cnName: "升降机上升",
    h3StandardTerm: "Pedestal Up",
    defaultSentence: (subj = "the subject") => `The entire camera pedestals upward above ${subj}, gaining elevation.`,
  },
  pedestal_down: {
    cnName: "升降机下降",
    h3StandardTerm: "Pedestal Down",
    defaultSentence: (subj = "the subject") => `The camera lowers down toward knee height beside ${subj}.`,
  },
  orbit_arc: {
    cnName: "环绕弧线",
    h3StandardTerm: "Arc Shot",
    defaultSentence: (subj = "the subject") => `The camera travels along a smooth arc around ${subj}, shifting the perspective.`,
  },
  tracking: {
    cnName: "跟拍",
    h3StandardTerm: "Tracking Shot",
    defaultSentence: (subj = "the moving subject") => `The camera tracks steadily alongside ${subj}, maintaining framing speed.`,
  },
  zoom_in: {
    cnName: "变焦拉近 (原地变焦)",
    h3StandardTerm: "Zoom In",
    defaultSentence: (subj = "the subject") => `The camera stays in place as the lens zooms in, tightening framing on ${subj}.`,
  },
  zoom_out: {
    cnName: "变焦拉远 (原地变焦)",
    h3StandardTerm: "Zoom Out",
    defaultSentence: (subj = "the subject") => `The camera stays in place as the lens zooms out, expanding the field of view around ${subj}.`,
  },
  roll_cw: {
    cnName: "顺时针滚转",
    h3StandardTerm: "Roll Clockwise",
    defaultSentence: () => `The camera rolls slowly clockwise around the lens axis, tilting the horizon.`,
  },
  roll_ccw: {
    cnName: "逆时针滚转",
    h3StandardTerm: "Roll Counterclockwise",
    defaultSentence: () => `The camera rolls slowly counterclockwise around the lens axis, canting the perspective.`,
  },
  dolly_zoom: {
    cnName: "滑动变焦 (希区柯克变焦)",
    h3StandardTerm: "Dolly Zoom",
    defaultSentence: (subj = "the subject") =>
      `The camera pulls back while zooming in on ${subj}, keeping the head size constant as the background perspective warps and compresses.`,
  },
};

export const LIGHTING_DESCRIPTIONS: Record<LightingStyle, string> = {
  natural_soft: "Soft diffused daylight falling evenly, creating gentle falloff and natural shadows.",
  dramatic_chiaroscuro: "High-contrast dramatic chiaroscuro with deep, sharp shadows and stark highlights.",
  cinematic_rim: "Crisp cinematic backlight creating a luminous edge outline separating the subject from the background.",
  neon_cyberpunk: "Vibrant dual-tone neon ambient glow in magenta and cyan, casting vivid reflective highlights.",
  warm_golden_hour: "Low-angled warm golden-hour sunlight creating long shadows and amber atmospheric glow.",
  cold_moonlight: "Cool desaturated moonlight with blue-silver rim lighting against dark ambient shadow.",
  harsh_overhead: "Harsh top-down overhead fluorescent lighting casting direct downward shadows under brows and chin.",
  noir_high_contrast: "Moody film-noir contrast with dramatic venetian-blind slat shadows slicing through the frame.",
};

export const COMPOSITION_DESCRIPTIONS: Record<CompositionStyle, string> = {
  rule_of_thirds: "Composed along classic rule-of-thirds intersections with balanced negative space.",
  center_framed: "Strict center-weighted framing emphasizing symmetry and focused confrontation.",
  leading_lines: "Strong architectural leading lines drawing the eye inward toward the central subject.",
  symmetry: "Formal symmetrical composition with equal visual weight on both sides of the frame.",
  depth_layered: "Layered composition with prominent blurred foreground elements, focused midground, and deep background.",
  foreground_framing: "Framed naturally through foreground silhouettes, enhancing voyeuristic depth.",
  negative_space: "Asymmetrical framing with expansive negative space evoking isolation or anticipation.",
};

export class CameraVocabulary {
  /**
   * 生成符合 H3 官方规范的自然语言运镜与构图描述语句
   */
  static buildCameraSentence(spec: CameraSpec, subject = "the character"): string {
    const parts: string[] = [];

    // 1. 景别与构图开头
    if (spec.scale) {
      const scaleDef = SHOT_SCALE_DEFINITIONS[spec.scale];
      parts.push(`An ${scaleDef.enExpanded} establishes ${subject}`);
    }

    // 2. 角度修饰
    if (spec.angle && spec.angle !== "eye_level") {
      const angleMap: Record<CameraAngle, string> = {
        eye_level: "at eye level",
        low_angle: "from a dramatic low angle looking upward",
        high_angle: "from an elevated high angle looking down",
        dutch_angle: "with a tension-filled canted Dutch angle",
        overhead_birds_eye: "from directly overhead in a bird's-eye perspective",
        ground_level: "placed near ground level looking up",
      };
      parts.push(angleMap[spec.angle]);
    }

    // 3. 运镜动作 (含幅度与速度)
    const tmpl = CAMERA_MOVEMENT_TEMPLATES[spec.movement];
    if (spec.movement === "static") {
      parts.push("The camera holds a static shot with steady framing.");
    } else {
      let motionPhrase = tmpl.h3StandardTerm;
      const ampStr = spec.amplitude === "small" ? "with small amplitude" : spec.amplitude === "large" ? "with large amplitude" : "";
      const spdStr = spec.speed === "slow" ? "at slow speed" : spec.speed === "fast" ? "at fast speed" : "";
      
      const modifiers = [ampStr, spdStr].filter(Boolean).join(" ");
      const verbAction = spec.movement.startsWith("pan")
        ? `pans ${spec.movement.endsWith("left") ? "left" : "right"}`
        : spec.movement.startsWith("tilt")
        ? `tilts ${spec.movement.endsWith("up") ? "upward" : "downward"}`
        : spec.movement.startsWith("truck")
        ? `trucks ${spec.movement.endsWith("left") ? "left" : "right"}`
        : spec.movement.startsWith("pedestal")
        ? `pedestals ${spec.movement.endsWith("up") ? "upward" : "downward"}`
        : spec.movement === "push_in"
        ? "pushes in"
        : spec.movement === "pull_out"
        ? "pulls out"
        : spec.movement === "orbit_arc"
        ? "travels along an arc"
        : spec.movement === "tracking"
        ? "tracks alongside"
        : spec.movement === "zoom_in"
        ? "zooms in"
        : spec.movement === "zoom_out"
        ? "zooms out"
        : "moves";

      parts.push(`The camera ${verbAction} ${modifiers ? modifiers + " " : ""}toward ${subject}.`.replace(/\s+/g, " "));
    }

    // 4. 对焦行为
    if (spec.focusTarget) {
      parts.push(`Focus remains sharply anchored on ${spec.focusTarget} while surrounding elements retain natural optical falloff.`);
    }

    return parts.join(". ").replace(/\.\./g, ".").trim();
  }

  /**
   * 生成光影与环境氛围描述
   */
  static buildLightingSentence(lighting?: LightingStyle, composition?: CompositionStyle): string {
    const clauses: string[] = [];
    if (lighting) {
      clauses.push(LIGHTING_DESCRIPTIONS[lighting]);
    }
    if (composition) {
      clauses.push(COMPOSITION_DESCRIPTIONS[composition]);
    }
    return clauses.join(" ");
  }

  /**
   * 解析自然语言中的镜头缩写或中文词，映射为规范 CameraSpec
   */
  static parseCameraQuery(text: string): Partial<CameraSpec> {
    const lower = text.toLowerCase();
    const result: Partial<CameraSpec> = {};

    // 景别探测
    if (/ecu|xcu|大特写|特大特写/i.test(lower)) result.scale = "extreme_close_up";
    else if (/\bcu\b|特写/i.test(lower)) result.scale = "close_up";
    else if (/mcu|中近景/i.test(lower)) result.scale = "medium_close_up";
    else if (/\bms\b|中景/i.test(lower)) result.scale = "medium_shot";
    else if (/mfs|中全景/i.test(lower)) result.scale = "medium_full_shot";
    else if (/\bfs\b|全景|全身/i.test(lower)) result.scale = "full_shot";
    else if (/ews|els|大远景/i.test(lower)) result.scale = "extreme_wide_shot";
    else if (/\bws\b|ls|远景/i.test(lower)) result.scale = "wide_shot";
    else if (/ots|越肩/i.test(lower)) result.scale = "over_the_shoulder";
    else if (/pov|主观/i.test(lower)) result.scale = "point_of_view";

    // 运镜探测
    if (/推镜头|推进|push\s*in|dolly\s*in/i.test(lower)) result.movement = "push_in";
    else if (/拉镜头|后退|pull\s*out|dolly\s*out/i.test(lower)) result.movement = "pull_out";
    else if (/左摇|摇向左|pan\s*left/i.test(lower)) result.movement = "pan_left";
    else if (/右摇|摇向右|pan\s*right/i.test(lower)) result.movement = "pan_right";
    else if (/上摇|仰摇|tilt\s*up/i.test(lower)) result.movement = "tilt_up";
    else if (/下摇|俯摇|tilt\s*down/i.test(lower)) result.movement = "tilt_down";
    else if (/左移|横移左|truck\s*left/i.test(lower)) result.movement = "truck_left";
    else if (/右移|横移右|truck\s*right/i.test(lower)) result.movement = "truck_right";
    else if (/升镜头|升机|pedestal\s*up|crane\s*up/i.test(lower)) result.movement = "pedestal_up";
    else if (/降镜头|降机|pedestal\s*down|crane\s*down/i.test(lower)) result.movement = "pedestal_down";
    else if (/环绕|弧线|arc\s*shot|orbit/i.test(lower)) result.movement = "orbit_arc";
    else if (/跟拍|跟镜头|tracking/i.test(lower)) result.movement = "tracking";
    else if (/滑动变焦|希区柯克|dolly\s*zoom|vertigo/i.test(lower)) result.movement = "dolly_zoom";
    else if (/变焦拉近|放大|zoom\s*in/i.test(lower)) result.movement = "zoom_in";
    else if (/变焦拉远|缩小|zoom\s*out/i.test(lower)) result.movement = "zoom_out";
    else if (/静止|固定|机位不动|static/i.test(lower)) result.movement = "static";

    // 速度探测
    if (/缓慢|慢慢|slow/i.test(lower)) result.speed = "slow";
    else if (/迅速|快速|急速|fast/i.test(lower)) result.speed = "fast";

    // 幅度探测
    if (/微幅|小幅|轻微|small/i.test(lower)) result.amplitude = "small";
    else if (/大幅|大幅度|large/i.test(lower)) result.amplitude = "large";

    // 角度探测
    if (/仰角|仰拍|低角度|低机位|low angle/i.test(lower)) result.angle = "low_angle";
    else if (/俯角|俯拍|高角度|高机位|high angle/i.test(lower)) result.angle = "high_angle";
    else if (/荷兰角|倾斜角度|dutch angle/i.test(lower)) result.angle = "dutch_angle";
    else if (/俯视|鸟瞰|顶拍|overhead|bird/i.test(lower)) result.angle = "overhead_birds_eye";
    else if (/地平面|贴地|ground level/i.test(lower)) result.angle = "ground_level";

    return result;
  }
}
