import { mvSampleShotForProgress, pipelineJobCounts, pipelineStageStateFromJobs, type PipelineJob, type PipelineJobState } from "@acp/contract";
import type { PipelineViewStage } from "../../design-system/PipelineView.tsx";
import { orderedStages, relativeTime, stageLabel, stageNotes, type MvAspectView, type MvStageView } from "./mv-model.ts";

const stateOf = (stage: MvStageView): PipelineJobState => ({ done: "passed", pending: "queued", running: stage.waiting_agent ? "queued" : "running", waiting_user: "waiting_user", blocked: "blocked", skipped: "skipped" })[stage.state] as PipelineJobState;
const short = (text: string) => text.slice(0, 1000);

function job(stage: MvStageView, id: string, label: string, state: PipelineJobState, detail: string, extra: Partial<PipelineJob> = {}): PipelineJob {
  return { id, label, state, detail: short(detail), owner: state === "waiting_user" ? "user" : stage.owner,
    started_at: null, finished_at: null,
    attempt: null, retryable: false, recoverable: false, action: null, evidence: [], ...extra };
}

function decisionJob(stage: MvStageView, label = stageLabel(stage)): PipelineJob {
  return job(stage, "decision", label, stateOf(stage), stage.detail || `等待${label}`, {
    owner: "user", finished_at: stage.state === "done" ? stage.updated_at : null,
    action: stage.state === "waiting_user" ? { kind: "user_button", label: "查看待审内容", where: stage.key } : null,
  });
}

function agentJob(aspect: MvAspectView, stage: MvStageView, label: string): PipelineJob {
  const resumable = stage.state === "blocked" && Boolean(aspect.resume_command);
  return job(stage, "agent", label, stateOf(stage), stage.detail || `等待 Agent ${label}`, {
    owner: stage.owner, finished_at: stage.state === "done" ? stage.updated_at : null, recoverable: resumable,
    action: aspect.resume_command && !["done", "skipped"].includes(stage.state)
      ? { kind: resumable ? "resume" : "agent_command", label: resumable ? "按原运行继续" : "复制继续口令", command: aspect.resume_command } : null,
    ...(stage.state === "blocked" ? { log: stage.detail } : {}),
  });
}

function sampleJobs(aspect: MvAspectView, stage: MvStageView): PipelineJob[] {
  const storyboard = aspect.storyboard;
  const sample = aspect.sample;
  const jobs = (storyboard?.shots ?? []).map((shot, index) => {
    const output = mvSampleShotForProgress(sample, storyboard?.plan_digest, shot.id);
    const usage = aspect.usage?.shots.find(item => item.shot_id === shot.id);
    const state: PipelineJobState = output ? "passed" : usage?.in_flight ? "running" : "queued";
    return job(stage, `shot.${index + 1}`, `镜头 ${shot.id}`, state,
      output ? `已登记第 ${output.version} 个版本，原任务 ${output.job_id}`
        : usage?.in_flight ? `有 ${usage.in_flight} 个原任务仍在执行`
        : usage?.used ? `已有 ${usage.used} 次成功渲染，等待本轮样片登记；不能据此视为镜头已采用` : `等待${stage.owner === 'system' ? '系统' : ' Agent '}登记本轮采用的镜头结果`, {
        owner: stage.owner, attempt: { n: usage?.used ?? output?.version ?? 0, max: usage?.cap ?? null },
        evidence: output ? [{ material_id: output.sample_material_id, sha256: output.sample_sha256, label: `镜头 ${shot.id} 的样片` }] : [],
      });
  });
  jobs.push(agentJob(aspect, stage, "样片拼接登记"));
  if (sample?.current && sample.qc_notes.length) jobs[jobs.length - 1]!.detail = short(sample.qc_notes.join("；"));
  for (const [index, shot] of (storyboard?.shots ?? []).entries()) {
    jobs.push(job(stage, `syncnet.${index + 1}`, `镜头 ${shot.id} 口型校时`, shot.lip_sync ? "queued" : "skipped",
      shot.lip_sync ? "当前进度快照未提供逐镜头校时回执，等待 Agent 同步，不能推断通过" : "场景镜头不做口型校时", { owner: "system" }));
  }
  return jobs;
}

function draftJobs(aspect: MvAspectView, stage: MvStageView): PipelineJob[] {
  const set = aspect.clip_set?.current ? aspect.clip_set : null;
  const proposal = aspect.proposal;
  const items = set?.selection ? ["mv", ...set.selection.selected.map(id => `clip:${id}`)] : [];
  if (!items.length) return [agentJob(aspect, stage, "保存平台草稿")];
  const platform = aspect.aspect === "9:16" ? "douyin" : "bilibili";
  return items.map((item, index) => {
    const clip = set?.clips.find(value => `clip:${value.clip_id}` === item);
    const expected = item === "mv" ? proposal?.mv_sha256 : clip?.sha256;
    const record = aspect.drafts.filter(value => value.platform === platform && value.item === item
      && value.mv_sha256 === proposal?.mv_sha256 && value.material_sha256 === expected).sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1);
    const state: PipelineJobState = !record ? "queued" : ["draft_saved", "published"].includes(record.state) ? "passed" : record.state === "skipped" ? "skipped" : record.state === "failed" ? "failed" : "blocked";
    const canResume = (state === "failed" || state === "blocked") && Boolean(aspect.resume_command);
    return job(stage, `draft.${index + 1}`, `${platform === "douyin" ? "抖音" : "B 站"} · ${item === "mv" ? "完整 MV" : clip?.label ?? item}`, state,
      record ? record.state === "published" ? "已发布" : record.state === "draft_saved" ? `已存草稿${record.platform_draft_id ? ` ${record.platform_draft_id}` : ""}，等你在平台发布` : record.reason || `草稿状态：${record.state}` : "尚未登记这份素材的草稿回执", {
        owner: stage.owner, finished_at: record?.created_at ?? null, recoverable: canResume,
        action: canResume ? { kind: "resume", label: "按原运行继续存草稿", command: aspect.resume_command! } : null,
        ...(record && ["failed", "blocked", "not_logged_in"].includes(record.state) ? { log: record.reason } : {}),
      });
  });
}

/** Project only the records the Runtime actually returned; an old render or draft never proves the current bytes completed. */
export function mvPipelineStages(aspect: MvAspectView, now = Date.now()): PipelineViewStage[] {
  return orderedStages(aspect).map(stage => {
    let jobs: PipelineJob[];
    if (stage.state === "skipped") jobs = [job(stage, "not_applicable", stageLabel(stage), "skipped", stage.detail || "此历史流程不包含该步骤")];
    else switch (stage.key) {
      case "storyboard_confirm":
        jobs = [job(stage, "storyboard", "导演方案与分镜登记", aspect.storyboard ? "passed" : "queued", aspect.storyboard ? `已登记第 ${aspect.storyboard.plan_version} 版，${aspect.storyboard.shots.length} 个镜头` : "等待 Agent 提交导演方案和分镜", { owner: "agent" }),
          job(stage, "estimate", "费用估算", aspect.storyboard ? "passed" : "queued", aspect.storyboard ? aspect.storyboard.estimate.unavailable_reason ?? `预计 ${aspect.storyboard.estimate.total.expected_coins ?? "未知"} 币；确认页展示完整依据` : "等待分镜估算", { owner: "system" }), decisionJob(stage)];
        break;
      case "sample_generation": jobs = sampleJobs(aspect, stage); break;
      case "sample_confirm": case "mv_confirm": jobs = [stage.owner === 'system' ? agentJob(aspect, stage, '所选字幕合成') : decisionJob(stage)]; break;
      case "final_generation": {
        const approved = aspect.sample?.confirmation?.decision === "approve" && aspect.sample.current && aspect.stages.some(item => item.key === "sample_confirm" && item.state === "done");
        jobs = [job(stage, "adopt", "样片认可", approved ? "passed" : "queued", approved ? "样片已获认可，后续沿用该样片，不重新生成、不额外付费" : "等你认可当前样片", { owner: "user", finished_at: approved ? aspect.sample!.confirmation!.created_at : null }), agentJob(aspect, stage, "成片拼接与交付")];
        if (aspect.proposal && stage.state === "done") jobs[1]!.evidence = [{ material_id: aspect.proposal.mv_material_id, sha256: aspect.proposal.mv_sha256, label: "当前成片" }];
        if (aspect.proposal && stage.state === "done") {
          for (const [id, label, report] of [["qc", "成片技术检查", aspect.proposal.qc_summary], ["model_review", "模型审查", aspect.proposal.review_summary]] as const) {
            const verdict = report?.verdict.toLowerCase();
            const state: PipelineJobState = !report ? id === "model_review" ? "skipped" : "queued"
              : ["pass", "passed", "accepted", "ok"].includes(verdict!) ? "passed" : verdict === "skipped" || id === "model_review" && verdict === "not_reviewed" ? "skipped" : "failed";
            jobs.push(job(stage, id, label, state, report ? `原结论：${report.verdict}；${report.notes.join("；")}`
              : id === "model_review" ? "当前提议未附模型审查；该检查默认不做，不计为审查通过" : "当前提议没有技术检查回执，等待 Agent 同步", {
              owner: "system", ...(state === "failed" ? { log: short(report!.notes.join("\n")) } : {}),
            }));
          }
        }
        break;
      }
      case "clips_select":
        jobs = (aspect.clip_set?.current ? aspect.clip_set.clips : []).map((clip, index) => job(stage, `clip.${index + 1}`, clip.label, "passed", `${clip.duration_sec} 秒，字幕已写入`, {
          owner: "agent", evidence: [{ material_id: clip.material_id, sha256: clip.sha256, label: clip.label }],
        }));
        if (!jobs.length) jobs.push(job(stage, "cut", "剪辑短视频", "queued", "等 Agent 从认可的成片剪出短视频", { owner: "agent" }));
        jobs.push(decisionJob(stage));
        break;
      case "platform_drafts": jobs = draftJobs(aspect, stage); break;
    }
    const detail = [stage.detail, ...stageNotes(stage).map(note => note.text), stage.updated_at ? `最近进展 ${relativeTime(stage.updated_at, now)}` : ""].filter(Boolean).join("；");
    return { id: stage.key, label: stage.key === "final_generation" ? "成片定稿" : stageLabel(stage), state: pipelineStageStateFromJobs(jobs) ?? stage.state,
      stalled: stage.stalled, detail, jobs, counts: pipelineJobCounts(jobs) };
  });
}
