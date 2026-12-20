/**
 * MiniMax H3 提示词转译引擎
 * 
 * 严格按照 H3 官方规范（Base 三字段 / Ref2VA 六字段）与打戏八要素标准：
 * 1. Base 三字段：
 *    - integrated_multimodal_description (包含起态、运镜、动作、对白标签 `<d>[Chinese] ...</d>`)
 *    - overall_soundscape (环境音与物理音)
 *    - non_diegetic_music (BGM 描述或 N/A)
 * 2. 动作戏五步闭环链（起态、接触、执行、反馈、末态）与打戏八要素约束
 * 3. 严格的多说话人编号 (S1, S2) 与原生语言保留
 */

import {
  CameraVocabulary,
  type CameraSpec,
  type ShotScale,
  type CameraMovementType,
  type LightingStyle,
  type CompositionStyle,
} from "./camera-vocabulary.js";

export type H3Mode = "T2VA" | "I2VA" | "FL2VA" | "L2VA" | "Ref2VA";

export interface ActionCombatElements {
  /** 1. 空间与站位 (初始朝向、距离、环境锚点) */
  spatialAnchor?: string;
  /** 2. 攻守起态 (准备动作、架势、重心) */
  initialStance?: string;
  /** 3. 接触点与武器交互 (出招轨迹、受力部位) */
  contactImpact?: string;
  /** 4. 动作执行与对抗 (招式过程、闪避、格挡) */
  executionPhase?: string;
  /** 5. 受力反馈与身体位移 (踉跄、后退、道具碎裂) */
  forceFeedback?: string;
  /** 6. 末态落点 (定格姿势、胜负落位、呼吸状态) */
  finalLanding?: string;
}

export interface DialogueItem {
  speakerId: string; // e.g. "S1", "S2"
  speakerName?: string;
  language?: string; // e.g. "Chinese", "English", default "Chinese"
  content: string; // 对白原文
  toneOrAction?: string; // 对白伴随的表情/语气
  isOffScreen?: boolean;
}

export interface ShotTranslateSpec {
  shotNumber?: number;
  durationSeconds?: number;
  mode?: H3Mode;
  /** 视频主风格 (如 "Cinematic live-action", "3D CG", "Vintage film") */
  visualStyle?: string;
  /** 首帧/尾帧对齐信息（I2VA/FL2VA/L2VA 模式必需） */
  keyframeAlignment?: {
    firstPictureId?: number;
    lastPictureId?: number;
    cutTimestampSec?: number;
  };
  /** 摄影机镜头规范 */
  camera?: CameraSpec;
  /** 场景环境与主体人物基准 */
  sceneAndSubject: string;
  /** 核心动作发展，若为打戏可细化传入 combat 字段 */
  actionPlot: string;
  /** 动作打戏八要素细化 (可选) */
  combat?: ActionCombatElements;
  /** 对白列表 */
  dialogues?: DialogueItem[];
  /** 环境与物理动作音效 */
  ambientSounds?: string[];
  /** 背景音乐或 N/A */
  bgmDescription?: string;
  /** Ref2VA 模式专用扩展字段 */
  refAssets?: {
    subjects?: Array<{ id: number; description: string; role?: string }>;
    pictures?: Array<{ id: number; description: string; role?: string }>;
    videos?: Array<{ id: number; description: string; role?: string }>;
    audios?: Array<{ id: number; description: string; role?: string }>;
    summaryTaskType?: string;
    retentionNotes?: string[];
  };
}

export interface H3PromptBundle {
  mode: H3Mode;
  alignmentInstruction?: string;
  integratedMultimodalDescription: string;
  overallSoundscape: string;
  nonDiegeticMusic: string;
  /** Ref2VA 模式独有字段 */
  subjectDefinitions?: string;
  summary?: string;
  retentionAnalysis?: string;
  /** 拼接完成的供 ComfyUI / H3 直接消费的最终单行或多段字符串 */
  fullPromptText: string;
}

const DIALOGUE_OPEN_QUOTES = new Set(["“", "\"", "「"]);
const DIALOGUE_CLOSE_QUOTES = new Set(["”", "\"", "」"]);
const DIALOGUE_WHITESPACE = /\s/;

type ParsedDialogue = { speaker?: string; content: string };

/**
 * Linear equivalent of /(?:([^\n:：]+?)\s*说[：:]\s*)?[“"「]([^”"」]+)[”"」]/g.
 * The optional speaker prefix can only end at the first colon (the speaker class
 * excludes both colons), so every candidate is decided with O(1) lookups after
 * one backward pass over the text.
 */
function matchDialogues(text: string): ParsedDialogue[] {
  const length = text.length;
  const nextColon = new Int32Array(length + 1).fill(length);
  const nextNewline = new Int32Array(length + 1).fill(length);
  const nextNonWhitespace = new Int32Array(length + 1).fill(length);
  const nextClose = new Int32Array(length + 1).fill(length);
  for (let index = length - 1; index >= 0; index--) {
    const ch = text[index]!;
    nextColon[index] = ch === ":" || ch === "：" ? index : nextColon[index + 1]!;
    nextNewline[index] = ch === "\n" ? index : nextNewline[index + 1]!;
    nextNonWhitespace[index] = DIALOGUE_WHITESPACE.test(ch) ? nextNonWhitespace[index + 1]! : index;
    nextClose[index] = DIALOGUE_CLOSE_QUOTES.has(ch) ? index : nextClose[index + 1]!;
  }

  const dialogues: ParsedDialogue[] = [];
  let start = 0;
  while (start < length) {
    let matchEnd = -1;
    let speaker: string | undefined;
    let content = "";
    const colon = nextColon[start]!;
    if (colon < length && colon >= start + 2 && text[colon - 1] === "说") {
      const quoteAt = colon - 1;
      const newline = nextNewline[start]!;
      let speakerValid = true;
      if (newline < quoteAt) {
        if (newline === start || nextNonWhitespace[newline + 1]! < quoteAt) speakerValid = false;
      }
      if (speakerValid) {
        const openAt = nextNonWhitespace[colon + 1]!;
        const openChar = openAt < length ? text[openAt] : undefined;
        if (openChar !== undefined && DIALOGUE_OPEN_QUOTES.has(openChar)) {
          const closeAt = nextClose[openAt + 1]!;
          if (closeAt < length && closeAt > openAt + 1) {
            let whitespaceStart = quoteAt;
            while (whitespaceStart > start && DIALOGUE_WHITESPACE.test(text[whitespaceStart - 1]!)) whitespaceStart--;
            const speakerEnd = Math.max(start + 1, whitespaceStart);
            speaker = text.slice(start, speakerEnd);
            content = text.slice(openAt + 1, closeAt);
            matchEnd = closeAt + 1;
          }
        }
      }
    }
    if (matchEnd < 0) {
      const openChar = text[start]!;
      if (DIALOGUE_OPEN_QUOTES.has(openChar)) {
        const closeAt = nextClose[start + 1]!;
        if (closeAt < length && closeAt > start + 1) {
          content = text.slice(start + 1, closeAt);
          matchEnd = closeAt + 1;
        }
      }
    }
    if (matchEnd < 0) {
      start++;
      continue;
    }
    dialogues.push(speaker === undefined ? { content } : { speaker, content });
    start = matchEnd;
  }
  return dialogues;
}

export class PromptTranslator {
  /**
   * 将分镜结构化规范转译为 MiniMax H3 工业级标准提示词包
   */
  static translateShot(spec: ShotTranslateSpec): H3PromptBundle {
    const mode = spec.mode || "T2VA";
    const shotNum = spec.shotNumber || 1;
    const style = spec.visualStyle || "Live-action, cinematic";

    // 1. 首尾帧对齐指令 (I2VA / FL2VA / L2VA)
    let alignmentInstruction: string | undefined = undefined;
    if (mode === "I2VA") {
      alignmentInstruction = `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.`;
    } else if (mode === "FL2VA") {
      const dur = (spec.durationSeconds || 5.0).toFixed(2);
      alignmentInstruction = `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot ${shotNum}) aligns with the ${dur}-second mark of the target video.`;
    } else if (mode === "L2VA") {
      const dur = (spec.durationSeconds || 5.0).toFixed(2);
      alignmentInstruction = `How the reference pictures align with the target video — <Picture 1> (from [Shot ${shotNum}]) aligns with the ${dur}-second mark of the target video.`;
    }

    // 2. 构造 integrated_multimodal_description
    const descParts: string[] = [];
    
    // 镜头标题与风格起首
    if (shotNum === 1) {
      descParts.push(`[Shot 1] ${style},`);
    } else {
      const timestamp = spec.keyframeAlignment?.cutTimestampSec ?? 0;
      const mm = String(Math.floor(timestamp / 60)).padStart(2, "0");
      const ss = String(Math.floor(timestamp % 60)).padStart(2, "0");
      const mmm = String(Math.floor((timestamp % 1) * 1000)).padStart(3, "0");
      descParts.push(`[Shot ${shotNum}] At ${mm}:${ss}.${mmm}, the camera cuts to: ${style},`);
    }

    // 场景与主体建立
    descParts.push(`${spec.sceneAndSubject}.`);

    // 运镜与光影构图
    if (spec.camera) {
      const camSentence = CameraVocabulary.buildCameraSentence(spec.camera, "the character");
      const lightSentence = CameraVocabulary.buildLightingSentence(spec.camera.lighting, spec.camera.composition);
      if (camSentence) descParts.push(camSentence);
      if (lightSentence) descParts.push(lightSentence);
    }

    // 动作与打戏要素整合（按起态 -> 接触 -> 执行 -> 反馈 -> 末态 5步链）
    if (spec.combat) {
      const c = spec.combat;
      const combatChain: string[] = [];
      if (c.spatialAnchor) combatChain.push(`In space, ${c.spatialAnchor}.`);
      if (c.initialStance) combatChain.push(`As an opening stance, ${c.initialStance}.`);
      if (c.contactImpact) combatChain.push(`Upon explosive impact, ${c.contactImpact}.`);
      if (c.executionPhase) combatChain.push(`In continuous execution, ${c.executionPhase}.`);
      if (c.forceFeedback) combatChain.push(`With physical force feedback, ${c.forceFeedback}.`);
      if (c.finalLanding) combatChain.push(`Settling into the final pose, ${c.finalLanding}.`);
      descParts.push(combatChain.join(" "));
    } else if (spec.actionPlot) {
      descParts.push(spec.actionPlot);
    }

    // 对白生成 (含编号与原生对白标签 `<d>[Language] ...</d>`)
    if (spec.dialogues && spec.dialogues.length > 0) {
      for (const d of spec.dialogues) {
        const lang = d.language || "Chinese";
        const speakerTag = `(${d.speakerId})`;
        const tonePart = d.toneOrAction ? ` with ${d.toneOrAction}` : "";
        const namePart = d.speakerName ? `${d.speakerName} ` : "The speaker ";
        if (d.isOffScreen) {
          descParts.push(
            `${namePart}${speakerTag} says in an off-screen voiceover${tonePart}: <d>[${lang}] ${d.content}</d> while their lips remain completely closed.`
          );
        } else {
          descParts.push(
            `${namePart}${speakerTag}${tonePart} says: <d>[${lang}] ${d.content}</d>`
          );
        }
      }
    }

    const integratedDesc = descParts.join(" ").replace(/\s+/g, " ").trim();

    // 3. 构造 overall_soundscape
    let soundscape = "Natural room tone and ambient spatial presence.";
    if (spec.ambientSounds && spec.ambientSounds.length > 0) {
      soundscape = spec.ambientSounds.join(" ") + (spec.ambientSounds.some(s => s.endsWith(".")) ? "" : ".");
    } else if (spec.combat) {
      soundscape = "Sharp weapon clashes, heavy physical impact thuds, rapid footwork scuffs, and labored breathing over the scene atmosphere.";
    }

    // 4. 构造 non_diegetic_music
    const music = spec.bgmDescription?.trim() ? spec.bgmDescription.trim() : "N/A";

    // 5. Ref2VA 扩展字段处理
    let subjectDefinitions: string | undefined = undefined;
    let summary: string | undefined = undefined;
    let retentionAnalysis: string | undefined = undefined;

    if (mode === "Ref2VA") {
      const ref = spec.refAssets;
      const subLines: string[] = [];
      if (ref?.subjects && ref.subjects.length > 0) {
        ref.subjects.forEach(s => subLines.push(`<Subject ${s.id}> is ${s.description}.`));
      } else {
        subLines.push(`<Subject 1> is the primary subject in <Picture 1>.`);
      }
      if (ref?.pictures) {
        ref.pictures.forEach(p => subLines.push(`<Picture ${p.id}> is ${p.description}.`));
      }
      if (ref?.videos) {
        ref.videos.forEach(v => subLines.push(`<Video ${v.id}> is ${v.description}.`));
      }
      if (ref?.audios) {
        ref.audios.forEach(a => subLines.push(`<Audio ${a.id}> is ${a.description}.`));
      }
      subjectDefinitions = subLines.join("\n");

      const taskType = ref?.summaryTaskType || "reference generation";
      summary = `[${taskType}] The target video features the characters in dramatic narrative progression matching referenced assets.`;

      const retLines: string[] = [];
      if (ref?.retentionNotes && ref.retentionNotes.length > 0) {
        retLines.push(...ref.retentionNotes);
      } else {
        retLines.push(`<Subject 1> (appears in [Shot ${shotNum}]): fully_preserved - key character visual features and wardrobe are strictly retained.`);
      }
      retentionAnalysis = retLines.join("\n");
    }

    // 6. 构造最终组合字符串
    const promptSections: string[] = [];
    if (alignmentInstruction) {
      promptSections.push(alignmentInstruction);
    }

    if (mode === "Ref2VA") {
      promptSections.push(`subject_definitions:\n${subjectDefinitions}`);
      promptSections.push(`summary:\n${summary}`);
      promptSections.push(`retention_analysis:\n${retentionAnalysis}`);
      promptSections.push(`detailed_description:\n${integratedDesc}`);
      promptSections.push(`overall_soundscape:\n${soundscape}`);
      promptSections.push(`non_diegetic_music:\n${music}`);
    } else {
      promptSections.push(`integrated_multimodal_description: ${integratedDesc}`);
      promptSections.push(`overall_soundscape: ${soundscape}`);
      promptSections.push(`non_diegetic_music: ${music}`);
    }

    const fullPromptText = promptSections.join("\n\n");

    return {
      mode,
      alignmentInstruction,
      integratedMultimodalDescription: integratedDesc,
      overallSoundscape: soundscape,
      nonDiegeticMusic: music,
      subjectDefinitions,
      summary,
      retentionAnalysis,
      fullPromptText,
    };
  }

  /**
   * 将用户的非结构化自然语言镜头描述，智能解析并填充为 ShotTranslateSpec
   */
  static parseNaturalLanguageShot(text: string): Partial<ShotTranslateSpec> {
    const cameraSpec = CameraVocabulary.parseCameraQuery(text);

    // 提取台词: 匹配对白内容如 台词：“xxx” 或 "xxx"
    const dialogues: DialogueItem[] = [];
    let speakerCount = 1;
    for (const parsed of matchDialogues(text)) {
      const rawSpeaker = parsed.speaker;
      const rawContent = parsed.content;
      if (!rawContent) continue;
      const speakerName = rawSpeaker?.trim() || `Character ${speakerCount}`;
      const content = rawContent.trim();
      dialogues.push({
        speakerId: `S${speakerCount++}`,
        speakerName,
        language: /[\u4e00-\u9fa5]/.test(content) ? "Chinese" : "English",
        content,
      });
    }

    // 打戏检测
    let combat: ActionCombatElements | undefined = undefined;
    if (/拳|剑|刀|刺|劈|格挡|闪避|打戏|击退|交手|撞在|倒地/i.test(text)) {
      combat = {
        spatialAnchor: "both combatants stand at combat distance facing each other",
        initialStance: "low center of gravity with weapon drawn and ready",
        contactImpact: "high-energy physical clash with sparks and sharp kinetic impact",
        executionPhase: "rapid offensive strikes countered by calculated blocks and dodges",
        forceFeedback: "heavy backward stagger from kinetic momentum",
        finalLanding: "maintaining locked combat eye-contact with weapons poised",
      };
    }

    return {
      camera: Object.keys(cameraSpec).length > 0 ? (cameraSpec as CameraSpec) : undefined,
      sceneAndSubject: text.split(/[。！？\n]/)[0] || text,
      actionPlot: text,
      combat,
      dialogues: dialogues.length > 0 ? dialogues : undefined,
    };
  }
}
