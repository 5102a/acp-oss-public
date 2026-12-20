import { ActionBar, CardGrid, Alert, Button, Card, Dialog, EmptyState, Loading, Pagination, Section, usePagedItems } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Project } from "@acp/contract";
import type { MusicWorkbenchCandidates, PreparedMusicCandidate } from "@acp/contract/music";
import { api, formatApiError } from "../../api.ts";
import { ProjectTasks } from '../tasks/ProjectTasks.tsx';

import { subscribeRuntimeRefresh } from "../workbench/runtime-event-refresh.ts";
import { FreezeView, type SongFreeze } from "./FreezeView.tsx";
import { MusicPipelineClient, musicPipelineErrorMessage } from "./music-pipeline-client.ts";
import { candidatesOf, planText, projectTasksHref, renderJobId, songDetailHref } from "./music-create-request.ts";

const message = formatApiError;
const defaultClient = new MusicPipelineClient();
export type FreezeReader = (songId: string) => Promise<SongFreeze | null>;
const readFreeze: FreezeReader = async (songId) => (await defaultClient.getProduction(songId))?.freeze ?? null;

/** 只读：Agent 准备的方案。选一个项目，看 Agent 已准备的歌曲、它们的制作计划和冻结的歌词；准备、渲染、付费和定稿都不在这里发生。 */
export function MusicCreatePanel({ loadFreeze = readFreeze }: { loadFreeze?: FreezeReader } = {}): JSX.Element {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [projectId, setProjectId] = useState(() => typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("music_project") ?? "");
  const [list, setList] = useState<MusicWorkbenchCandidates | null>(null);
  const [listError, setListError] = useState("");
  const projectRef = useRef(projectId), listSeq = useRef(0);
  projectRef.current = projectId;

  useEffect(() => {
    let alive = true;
    void api.listProjects().then((all) => {
      if (alive) setProjects(all.filter((project) => project.status === "active"));
    }, (error: unknown) => { if (alive) setLoadError(message(error)); });
    return () => { alive = false; };
  }, []);

  // Only the newest read of the project still selected may land; a slower read of the previous project is dropped.
  const loadCandidates = useCallback(async (target: string) => {
    const request = ++listSeq.current;
    try {
      const value = await api.music.candidates(target);
      if (request === listSeq.current && projectRef.current === target) { setList(value); setListError(""); }
    } catch (error) { if (request === listSeq.current && projectRef.current === target) setListError(message(error)); }
  }, []);
  useEffect(() => {
    setList(null); setListError("");
    if (!projectId) return;
    const dispose = subscribeRuntimeRefresh(() => loadCandidates(projectId), { projectId, initialRead: true, focusTarget: window });
    return () => { listSeq.current++; dispose(); };
  }, [projectId, loadCandidates]);

  const chooseProject = (next: string) => {
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("music_project", next); else url.searchParams.delete("music_project");
    window.history.replaceState(null, "", url);
    setProjectId(next);
  };
  const project = projects?.find((item) => item.project_id === projectId) ?? null;
  const paged = usePagedItems(projects ?? [], 'music-plans');

  return (
    <div className="mp-page mc-page">
      <Section title="Agent 准备的方案" description="方案由 Agent 准备，这里只读；渲染、付费和定稿都不在这里发生">
        {loadError && <Alert tone="danger" role="alert">{loadError}</Alert>}
        <p className="ds-hint">选择项目卡片查看候选。歌曲、渲染节点和制作计划由 Agent 建立；需要新歌或修改方案时，请对 Agent 说「做歌」。</p>
        {!projects && !loadError && <Loading label="正在读取项目…" />}
        {projects?.length === 0 && <EmptyState title="还没有活动项目" />}
        <CardGrid className="mc-projects">{paged.items.map(item => <Card as="button" variant="block" key={item.project_id} onClick={() => chooseProject(item.project_id)}><strong className="ds-section-title is-h4">{item.name}</strong><span className="ds-hint">查看 Agent 准备的方案</span></Card>)}</CardGrid>
        <Pagination {...paged} label="音乐方案项目分页" />
        {projectId && <Dialog open closeOnOverlay size="wide" title={project ? `${project.name} · 创作方案` : '项目创作方案'} onClose={() => chooseProject('')}>
          <ProjectTasks key={projectId} projectId={projectId} />
          <Card as="section" variant="sleeve" className="mc-preview" aria-labelledby="mc-candidates-title">
            <h3 id="mc-candidates-title" className="ds-section-title is-h4">已准备的候选</h3>
            <>
              {listError && <Alert tone="danger" role="alert">{listError}</Alert>}
              {list ? <CandidateList candidates={candidatesOf(list, projectId)} projectId={projectId} loadFreeze={loadFreeze} /> : !listError && <Loading label="正在读取候选…" />}
              <ActionBar className="mp-actions"><Button icon="rotateCw" onClick={() => void loadCandidates(projectId)}>刷新</Button></ActionBar>
            </>
          </Card>
        </Dialog>}
      </Section>
    </div>
  );
}

/** One prepared song's frozen plan, read when the user opens it (one read per song, never in the background). */
function CandidatePlan({ songId, loadFreeze }: { songId: string; loadFreeze: FreezeReader }): JSX.Element {
  const [state, setState] = useState<{ status: "idle" | "loading" | "ready" | "error"; freeze: SongFreeze | null; error: string }>({ status: "idle", freeze: null, error: "" });
  const open = (event: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (!event.currentTarget.open || state.status === "loading" || state.status === "ready") return;
    setState({ status: "loading", freeze: null, error: "" });
    void loadFreeze(songId).then(
      (freeze) => setState({ status: "ready", freeze, error: "" }),
      (error: unknown) => setState({ status: "error", freeze: null, error: musicPipelineErrorMessage(error) }),
    );
  };
  return <details className="mp-fold mp-row-fold" onToggle={open}>
    <summary>查看 Agent 准备的方案</summary>
    {state.status === "loading" && <Loading label="正在读取方案…" />}
    {state.status === "error" && <Alert tone="danger" role="alert">{state.error}</Alert>}
    {state.status === "ready" && <FreezeView freeze={state.freeze} />}
  </details>;
}

/** This project's prepared candidates with their real plan stages, the frozen plan (opened on demand) and links to the song and the original records. */
export function CandidateList({ candidates, projectId, loadFreeze }: { candidates: PreparedMusicCandidate[]; projectId: string; loadFreeze?: FreezeReader }): JSX.Element {
  const paged = usePagedItems(candidates, projectId);
  return (
    <>
      {candidates.length === 0 ? <p className="ds-hint">这个项目里 Agent 还没有准备歌曲</p> : (
        <ul className="mp-rows" aria-label="已准备的候选">
          {paged.items.map((candidate) => {
            const job = renderJobId(candidate.plan), brief = candidate.song.brief;
            return (
              <Card as="li" variant="row" className="mp-row" key={candidate.node_id}>
                <strong className="ds-kai">{brief.title}</strong>
                <span className="ds-hint">{planText(candidate.plan)}</span>
                <span className="ds-hint">{[brief.theme, brief.style].filter(Boolean).join(" · ")}</span>
                <a href={songDetailHref(candidate.song.song_id)}>歌曲详情</a>
                <a href={`/api/production-plans/${encodeURIComponent(candidate.plan.plan_id)}`} target="_blank" rel="noreferrer">计划原始记录 ↗</a>
                {job && <a href={`/api/graph/jobs/${encodeURIComponent(job)}`} target="_blank" rel="noreferrer">原任务 ↗</a>}
                {loadFreeze && <CandidatePlan songId={candidate.song.song_id} loadFreeze={loadFreeze} />}
              </Card>
            );
          })}
        </ul>
      )}
      <Pagination {...paged} label="歌曲方案候选分页" />
      <p><a href={projectTasksHref(projectId)}>查看这个项目的执行任务 ↗</a></p>
    </>
  );
}
