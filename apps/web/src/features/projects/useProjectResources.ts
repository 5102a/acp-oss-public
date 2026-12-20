import { createReadCoordinator, type ReadCoordinator } from "../sop-wizard/read-coordinator.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Project, type ProjectBaseline, type MaterialBinding, type MaterialDescriptor } from "../../api.ts";
import type { SkillDef } from "../chat/chat-types.ts";
import type { HomeSection } from '../../app-route.ts';

/**
 * A project without a baseline answers 404 TASK_NOT_FOUND, which is the normal "none yet" state and not a failure. Only the baseline drawer shows it, so
 * it is read while that drawer is open (`wantBaseline`): the canvas page itself never polls an endpoint that answers 404 for most projects.
 */
async function readCurrentBaseline(projectId: string): Promise<ProjectBaseline | null> {
  try { return await api.getCurrentBaseline(projectId); } catch { return null; }
}

/** Own project resources, polling and late-response isolation independently of the page shell. */
export function useProjectResources(projectId: string | null, view: "home" | "studio", homeSection: HomeSection, wantBaseline = false, projectMenuOpen = false) {
  const owner = useRef({ id: projectId });
  if (owner.current.id !== projectId) owner.current = { id: projectId };
  const projectsReader = useRef<ReadCoordinator | null>(null);
  const resourcesReader = useRef<{ id: string; reader: ReadCoordinator } | null>(null);
  const skillsSequence = useRef(0);
  const [projects, setProjects] = useState<Project[]>([]);
  const [currentProject, setCurrentProject] = useState<Project | null>(null);
  const [baseline, setBaseline] = useState<ProjectBaseline | null>(null);
  // True once the baseline of the loaded project has been read while it was wanted: 'no baseline' is only a fact after that.
  const [baselineChecked, setBaselineChecked] = useState(false);
  const baselineWanted = useRef(wantBaseline);
  const baselineRevision = useRef(0);
  if (baselineWanted.current !== wantBaseline) baselineRevision.current++;
  baselineWanted.current = wantBaseline;
  const [bindings, setBindings] = useState<MaterialBinding[]>([]);
  const [materials, setMaterials] = useState<MaterialDescriptor[]>([]);
  const [queueCount, setQueueCount] = useState(0);
  const [runningCount, setRunningCount] = useState(0);
  const [skills, setSkills] = useState<SkillDef[]>([]);
  const loadedProject = useRef<string | null>(null);

  const refreshProjects = useCallback(() => projectsReader.current?.reload() ?? Promise.resolve(), []);
  const refreshProjectResources = useCallback((id: string) => {
    if (owner.current.id !== id) return Promise.resolve();
    const current = resourcesReader.current;
    return current?.id === id ? current.reader.reload() : Promise.resolve();
  }, []);
  useEffect(() => {
    const mine = createReadCoordinator({ read: () => api.listProjects(), onData: setProjects,
      onError: error => console.warn("Failed to load projects", error) });
    projectsReader.current = mine;
    return () => { mine.dispose(); if (projectsReader.current === mine) projectsReader.current = null; };
  }, []);
  const refreshSkills = useCallback(async () => {
    const sequence = ++skillsSequence.current;
    try { const result = await api.agent.getSkills(); if (sequence === skillsSequence.current) setSkills(result.skills); }
    catch (error) { console.warn("Failed to load skills", error); }
  }, []);
  const pollProjects = useCallback(() => { if (!document.hidden) void projectsReader.current?.run(); }, []);
  useEffect(() => {
    if (view !== 'studio') return;
    pollProjects();
    document.addEventListener('visibilitychange', pollProjects); window.addEventListener('focus', pollProjects);
    return () => { document.removeEventListener('visibilitychange', pollProjects); window.removeEventListener('focus', pollProjects); };
  }, [view, pollProjects]);
  useEffect(() => {
    if (view !== 'studio' || !projectMenuOpen) return;
    pollProjects();
    const timer = setInterval(pollProjects, 6000);
    return () => clearInterval(timer);
  }, [view, projectMenuOpen, pollProjects]);
  useEffect(() => {
    if (!projectId) { loadedProject.current = null; setCurrentProject(null); setBaseline(null); setBaselineChecked(false); setBindings([]); setMaterials([]); setQueueCount(0); setRunningCount(0); return; }
    if (view !== 'studio') return;
    const snapshot = owner.current;
    const mine = createReadCoordinator({
      read: async () => {
        const baseRevision = baselineRevision.current;
        const [project, base, bound, mats, scheduler] = await Promise.all([
          api.getProject(projectId).catch(() => null), baselineWanted.current ? readCurrentBaseline(projectId) : Promise.resolve(undefined),
          api.listBindings(projectId).catch(() => []), api.listMaterialsV2(projectId).catch(() => []),
          api.getSchedulerState().catch(() => null),
        ]);
        return { project, base, baseRevision, bound, mats, scheduler };
      },
      onData: ({ project, base, baseRevision, bound, mats, scheduler }) => {
        if (snapshot !== owner.current) return;
        loadedProject.current = projectId;
        setCurrentProject(project); if (base !== undefined && baselineWanted.current && baseRevision === baselineRevision.current) { setBaseline(base); setBaselineChecked(true); }
        setBindings(bound); setMaterials(mats);
        const stats = scheduler?.projects.find(entry => entry.project_id === projectId);
        setQueueCount(stats?.queued_runs ?? 0); setRunningCount(stats?.active_runs ?? 0);
      },
      onError: error => console.warn("Failed to load project resources", error),
    });
    resourcesReader.current = { id: projectId, reader: mine };
    const poll = () => { if (!document.hidden) void mine.run(); };
    poll(); const timer = setInterval(poll, 6000);
    document.addEventListener('visibilitychange', poll); window.addEventListener('focus', poll);
    return () => { mine.dispose(); if (resourcesReader.current?.reader === mine) resourcesReader.current = null; clearInterval(timer); document.removeEventListener('visibilitychange', poll); window.removeEventListener('focus', poll); };
  }, [projectId, view]);
  useEffect(() => { setBaseline(null); setBaselineChecked(false); }, [projectId]);
  const previousBaselineWanted = useRef(wantBaseline);
  useEffect(() => {
    const opened = wantBaseline && !previousBaselineWanted.current;
    previousBaselineWanted.current = wantBaseline;
    // Opening during a pending poll queues a fresh read; closing must not restore its late baseline.
    if (!wantBaseline) { setBaseline(null); setBaselineChecked(false); return; }
    if (opened && projectId && view === 'studio') void refreshProjectResources(projectId);
  }, [wantBaseline, projectId, view, refreshProjectResources]);
  useEffect(() => { if (view === 'studio' || homeSection === 'projects') void refreshSkills(); }, [view, homeSection, refreshSkills]);
  const visible = loadedProject.current === projectId;
  return { projects, currentProject: visible ? currentProject : null, baseline: visible ? baseline : null, baselineChecked: visible && baselineChecked,
    bindings: visible ? bindings : [], materials: visible ? materials : [],
    queueCount: visible ? queueCount : 0, runningCount: visible ? runningCount : 0, skills,
    refreshProjects, refreshProjectResources, refreshSkills };
}
