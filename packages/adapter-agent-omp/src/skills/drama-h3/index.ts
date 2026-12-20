/**
 * Drama & MiniMax H3 工业化运镜与分镜转译引擎
 * 
 * 提供统一对外接口：
 * - translateShot(spec): H3PromptBundle
 * - planShots(storyline): ShotPlanResult
 */

import {
  CameraVocabulary,
  type CameraSpec,
  type CameraMovementType,
  type ShotScale,
  type CameraAngle,
  type LightingStyle,
  type CompositionStyle,
} from "./camera-vocabulary.ts";

import {
  PromptTranslator,
  type H3Mode,
  type ShotTranslateSpec,
  type H3PromptBundle,
  type DialogueItem,
  type ActionCombatElements,
} from "./prompt-translator.ts";

export {
  CameraVocabulary,
  PromptTranslator,
  type CameraSpec,
  type CameraMovementType,
  type ShotScale,
  type CameraAngle,
  type LightingStyle,
  type CompositionStyle,
  type H3Mode,
  type ShotTranslateSpec,
  type H3PromptBundle,
  type DialogueItem,
  type ActionCombatElements,
};

export interface StorylinePlanSpec {
  storylineTitle?: string;
  themeStyle?: string;
  summary: string;
  shotBeats?: Array<{
    beatIndex: number;
    description: string;
    intendedMovement?: CameraMovementType;
    intendedScale?: ShotScale;
    dialogue?: { speaker: string; text: string };
    isCombat?: boolean;
    durationSec?: number;
  }>;
}

export interface PlannedShot {
  shotNumber: number;
  durationSeconds: number;
  visualSummary: string;
  camera: CameraSpec;
  h3PromptBundle: H3PromptBundle;
}

export interface ShotPlanResult {
  title: string;
  totalDurationSeconds: number;
  shots: PlannedShot[];
  directorNotes: string[];
}

const TOPIC_BREAK_CHARS = new Set(["，", ",", "。", "！", "？", "\n"]);

/** Linear split equivalent to split(/(?:\n+|[；;]|\d+[\.、])/). */
function splitStorylineLines(storyline: string): string[] {
  const lines: string[] = [];
  const length = storyline.length;
  let segmentStart = 0;
  let index = 0;
  while (index < length) {
    const ch = storyline[index]!;
    if (ch === "\n") {
      let end = index + 1;
      while (end < length && storyline[end] === "\n") end++;
      lines.push(storyline.slice(segmentStart, index));
      segmentStart = end;
      index = end;
      continue;
    }
    if (ch === "；" || ch === ";") {
      lines.push(storyline.slice(segmentStart, index));
      segmentStart = index + 1;
      index++;
      continue;
    }
    const code = storyline.charCodeAt(index);
    if (code >= 48 && code <= 57) {
      let end = index + 1;
      while (end < length) {
        const next = storyline.charCodeAt(end);
        if (next < 48 || next > 57) break;
        end++;
      }
      const next = storyline[end];
      if (next === "." || next === "、") {
        lines.push(storyline.slice(segmentStart, index));
        segmentStart = end + 1;
        index = end + 1;
        continue;
      }
      index = end;
      continue;
    }
    index++;
  }
  lines.push(storyline.slice(segmentStart));
  return lines;
}

export class DramaH3Engine {
  /**
   * 将单个镜头规格转译为 MiniMax H3 提示词规范包
   */
  static translateShot(spec: ShotTranslateSpec): H3PromptBundle {
    return PromptTranslator.translateShot(spec);
  }

  /**
   * 实例方法代理
   */
  translateShot(spec: ShotTranslateSpec): H3PromptBundle {
    return DramaH3Engine.translateShot(spec);
  }

  /**
   * 根据自然语言故事线或分镜节拍，规划完整的多镜头剧目分镜与 H3 执行提示词
   */
  static planShots(storyline: StorylinePlanSpec | string): ShotPlanResult {
    let spec: StorylinePlanSpec;
    if (typeof storyline === "string") {
      // 自动按标点/行切分分镜节拍
      const lines = splitStorylineLines(storyline)
        .map(s => s.trim())
        .filter(s => s.length > 5);

      spec = {
        storylineTitle: "Planned Storyline",
        summary: storyline,
        shotBeats: lines.map((line, idx) => ({
          beatIndex: idx + 1,
          description: line,
          durationSec: 5,
        })),
      };
    } else {
      spec = storyline;
    }

    const title = spec.storylineTitle || "Cinematic Episode";
    const beats = spec.shotBeats && spec.shotBeats.length > 0
      ? spec.shotBeats
      : [{ beatIndex: 1, description: spec.summary, durationSec: 5 }];

    let currentTime = 0;
    const plannedShots: PlannedShot[] = [];
    const directorNotes: string[] = [
      `Shot planning auto-generated using Drama & H3 Camera Engine conforming to MiniMax Base 3-field standard.`,
    ];

    beats.forEach((beat, index) => {
      const shotNumber = index + 1;
      const duration = beat.durationSec || 5;
      
      // 解析或应用镜头规格
      const parsed = PromptTranslator.parseNaturalLanguageShot(beat.description);
      const movement: CameraMovementType = beat.intendedMovement || parsed.camera?.movement || (index === 0 ? "push_in" : "pan_right");
      const scale: ShotScale = beat.intendedScale || parsed.camera?.scale || (index === 0 ? "medium_shot" : "close_up");

      const camera: CameraSpec = {
        movement,
        scale,
        speed: "normal",
        amplitude: "medium",
        lighting: "cinematic_rim",
        composition: "rule_of_thirds",
        ...parsed.camera,
      };

      const shotSpec: ShotTranslateSpec = {
        shotNumber,
        durationSeconds: duration,
        mode: shotNumber === 1 ? "T2VA" : "T2VA",
        visualStyle: spec.themeStyle || "Live-action, cinematic, high production value",
        keyframeAlignment: {
          cutTimestampSec: currentTime,
        },
        camera,
        sceneAndSubject: parsed.sceneAndSubject || beat.description,
        actionPlot: parsed.actionPlot || beat.description,
        combat: beat.isCombat ? parsed.combat : undefined,
        dialogues: beat.dialogue
          ? [
              {
                speakerId: "S1",
                speakerName: beat.dialogue.speaker,
                content: beat.dialogue.text,
                language: /[\u4e00-\u9fa5]/.test(beat.dialogue.text) ? "Chinese" : "English",
              },
            ]
          : parsed.dialogues,
        bgmDescription: index === 0 ? "A subtle low orchestral hum with ambient strings build-up" : "N/A",
      };

      const h3Bundle = PromptTranslator.translateShot(shotSpec);

      plannedShots.push({
        shotNumber,
        durationSeconds: duration,
        visualSummary: beat.description,
        camera,
        h3PromptBundle: h3Bundle,
      });

      currentTime += duration;
    });

    directorNotes.push(`Total sequence duration: ${currentTime}s across ${plannedShots.length} shots.`);

    return {
      title,
      totalDurationSeconds: currentTime,
      shots: plannedShots,
      directorNotes,
    };
  }

  /**
   * 实例方法代理
   */
  planShots(storyline: StorylinePlanSpec | string): ShotPlanResult {
    return DramaH3Engine.planShots(storyline);
  }
}
