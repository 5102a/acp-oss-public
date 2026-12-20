import { agentBindingsApi } from './features/system/agent-bindings-api.ts';
import { UiIcon } from "./UiIcon.tsx";
import type { PreviewItem } from "./ImagePreview.tsx";
import type { AssetFilterKey } from './features/assets/AssetsLibrary.tsx';
import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { LazySuspense } from "./lazy-recovery.tsx";
const ImagePreview = React.lazy(() => import('./ImagePreview.tsx').then(module => ({ default: module.ImagePreview })));
import type { Project, SubjectView, AgentBindingView, UnifiedMaterialItem } from './api.ts';
import { formatApiError, materialDownloadUrl, materialPosterUrl } from './runtime-api.ts';
import { listProjects } from './project-list-api.ts';
const loadApi = () => import('./api.ts').then(module => module.api);
import { type SkillDef } from "./features/chat/chat-types.ts";
import type { CreativeSkill } from "@acp/contract/agent";
import type { ProjectPurgePlan } from "@acp/contract/projects";
import { ProjectDeleteDialog } from "./features/projects/ProjectDeleteDialog.tsx";
const CapabilityCatalogPanel = React.lazy(() => import('./features/system/CapabilityCatalogPanel.tsx').then(module => ({ default: module.CapabilityCatalogPanel })));
import type { RoutingCatalog } from "./capability-routing.ts";
const ExecutionBindingEvidencePanel = React.lazy(() => import('./features/system/ExecutionBindingEvidencePanel.tsx').then(module => ({ default: module.ExecutionBindingEvidencePanel })));
const MusicWorkspace = React.lazy(() => import('./features/music/index.ts').then(module => ({ default: module.MusicWorkspace })));
const AttentionReports = React.lazy(() => import('./features/distribution/AttentionReports.tsx').then(module => ({ default: module.AttentionReports })));
const LlmSettingsPanel = React.lazy(() => import('./features/system/LlmSettingsPanel.tsx').then(module => ({ default: module.LlmSettingsPanel })));
import './features/system/llm-settings.css';
const ImageWorkspace = React.lazy(() => import('./features/image/index.ts').then(module => ({ default: module.ImageWorkspace })));
const VideoWorkspace = React.lazy(() => import('./features/video/index.ts').then(module => ({ default: module.VideoWorkspace })));
const ScreenwritingWorkspace = React.lazy(() => import('./features/screenwriting/ScreenwritingWorkspace.tsx').then(module => ({ default: module.ScreenwritingWorkspace })));
const PromptGenerator = React.lazy(() => import('./features/prompts/PromptGenerator.tsx').then(module => ({ default: module.PromptGenerator })));
const WorkbenchTasksPanel = React.lazy(() => import('./features/tasks/WorkbenchTasksPanel.tsx').then(module => ({ default: module.WorkbenchTasksPanel })));
const DesignGallery = React.lazy(() => import('./features/design-gallery/DesignGallery.tsx').then(module => ({ default: module.DesignGallery })));
import type { HomeSection } from "./app-route.ts";
import { WorkbenchSearch } from './features/navigation/WorkbenchSearch.tsx';
import { WorkbenchNavigation } from './features/navigation/WorkbenchNavigation.tsx';
const PlanningWorkspace = React.lazy(() => import('./features/planning/PlanningWorkspace.tsx').then(module => ({ default: module.PlanningWorkspace })));
const ProductionsWorkspace = React.lazy(() => import('./features/sop-wizard/index.ts').then(module => ({ default: module.ProductionsWorkspace })));
import './features/planning/production-plan-review.css';
import './features/planning/planning-workspace.css';
const SingersPage = React.lazy(() => import('./features/singers/index.ts').then(module => ({ default: module.SingersPage })));
const AssetsLibrary = React.lazy(() => import('./features/assets/AssetsLibrary.tsx').then(module => ({ default: module.AssetsLibrary })));
const AssetCatalog = React.lazy(() => import('./features/assets/AssetCatalog.tsx').then(module => ({ default: module.AssetCatalog })));
import type { AssetCatalogItem } from "@acp/contract/assets";
import { WorkBoard } from "./features/board/WorkBoard.tsx";
import "./features/board/work-board.css";
import { BalancePill } from "./features/system/BalancePill.tsx";
import { ExecutionStatusBar } from './features/tasks/ExecutionStatusBar.tsx';
import { CardGrid, Inline, CardFooter, Stack, SkinMenu } from './design-system/index.ts';
import { ListDisplayMenu } from './design-system/ListPreferences.tsx';
import { ProjectLifecyclePanel } from "./features/projects/ProjectLifecyclePanel.tsx";
const SkillsPanel = React.lazy(() => import('./features/skills/SkillsPanel.tsx').then(module => ({ default: module.SkillsPanel })));
import {
  Alert, Button, Card, Dialog, DrawerSection, EmptyState, Field, IconButton, Input, Loading, MediaFrame, Page, PageHeader,
  Section, StatusChip, Table, Tabs, Td, Textarea, Th, useConfirm, useToast,
  Pagination, usePagedItems,
} from "./design-system/index.ts";
import "./features/projects/project-lifecycle.css";
import "./home-surface.css";
import "./home.css";
import "./home-theme.css";

export interface HomeShellProps {
  onEnterProject: (projectId: string) => void;
  onProjectsChanged?: (deletedProjectId?: string) => void;
  skills?: (SkillDef | CreativeSkill)[];
  onSkillsChanged?: () => void;
  onPlaceSubject?: (subject: SubjectView) => void;
  initialSection?: HomeSection;
  onNavigateSection?: (section: HomeSection) => void;
}

type TabKey = Exclude<HomeSection, 'trash'>;


const PROJECT_STATUS_LABEL: Record<string, string> = { trashed: "回收站", archived: "已归档" };

export function HomeShell({ onEnterProject, onProjectsChanged, skills, onSkillsChanged, onPlaceSubject, initialSection = "projects", onNavigateSection }: HomeShellProps): JSX.Element {
  // Navigation
  const [localSection, setLocalSection] = useState<HomeSection>(initialSection);
  const section = onNavigateSection ? initialSection : localSection;
  const activeTab: TabKey = section === "trash" ? "canvases" : ["subjects", "singers"].includes(section) ? "library" : section;
  const showTrash = section === "trash";
  const [showBindingEvidence, setShowBindingEvidence] = useState(false);
  const navigateSection = (section: HomeSection) => {
    setLocalSection(section);
    onNavigateSection?.(section);
  };
  const [searchTerm, setSearchTerm] = useState("");

  // Feedback: toasts (bottom centre) and confirmation dialogs come from the design system
  const toast = useToast();
  const confirm = useConfirm();
  const showToast = useCallback((text: string, type: "ok" | "warn" | "danger" = "ok") => {
    if (type === "danger") toast.error(text);
    else if (type === "warn") toast.warn(text);
    else toast.ok(text);
  }, [toast]);

  // ---------------------------------------------------------------------------
  // Tab 1: Projects Data & State
  // ---------------------------------------------------------------------------
  const [projects, setProjects] = useState<Project[]>([]);
  const [isLoadingProjects, setIsLoadingProjects] = useState(false);
  const [isCreateProjectModalOpen, setIsCreateProjectModalOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [isSubmittingProject, setIsSubmittingProject] = useState(false);
  const [createProjectError, setCreateProjectError] = useState('');
  const openCreateProjectDialog = () => { setCreateProjectError(''); setIsCreateProjectModalOpen(true); };
  const [showPurgePlans, setShowPurgePlans] = useState(false);
  // The recycle bin reads every card's purge plan in one request (one reference sweep on the Runtime), never one request per card.
  const [purgePlans, setPurgePlans] = useState<{ plans: Record<string, ProjectPurgePlan>; error: string } | null>(null);
  const purgePlanRequest = useRef(0);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [projectDeleteBusy, setProjectDeleteBusy] = useState(false);

  const loadProjects = useCallback(async () => {
    setIsLoadingProjects(true);
    try {
      const list = await listProjects();
      setProjects(list);
    } catch (err) {
      showToast(`加载项目失败: ${formatApiError(err)}`, "danger");
    } finally {
      setIsLoadingProjects(false);
    }
  }, [showToast]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newProjectName.trim();
    if (!name || isSubmittingProject) return;

    setIsSubmittingProject(true);
    setCreateProjectError('');
    try {
      const api = await loadApi();
      const created = await api.createProject({ name });
      showToast(`项目 "${created.name}" 创建成功`, "ok");
      setIsCreateProjectModalOpen(false);
      setNewProjectName("");
      await loadProjects();
      onEnterProject(created.project_id);
    } catch (err) {
      setCreateProjectError(`创建项目失败：${formatApiError(err)}`);
    } finally {
      setIsSubmittingProject(false);
    }
  };

  const handleDeleteProject = async (project: Project) => {
    setProjectDeleteBusy(true);
    try {
      const api = await loadApi();
      await api.projects.trashProject(project.project_id);
      setProjectToDelete(null);
      await loadProjects();
      onProjectsChanged?.(project.project_id);
      showToast(`「${project.name}」已移入回收站`);
    } catch (err) {
      showToast(`删除项目失败：${formatApiError(err)}`, "danger");
    } finally {
      setProjectDeleteBusy(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Tab 2: Assets Data & State
  // ---------------------------------------------------------------------------
  const [materials, setMaterials] = useState<UnifiedMaterialItem[]>([]);
  const [isLoadingMaterials, setIsLoadingMaterials] = useState(false);
  const [assetFilter, setAssetFilter] = useState<AssetFilterKey>("all");

  const loadMaterials = useCallback(async () => {
    setIsLoadingMaterials(true);
    try {
      const api = await loadApi();
      const list = await api.listGlobalMaterials();
      setMaterials(list);
    } catch (err) {
      showToast(`加载资产失败: ${formatApiError(err)}`, "danger");
    } finally {
      setIsLoadingMaterials(false);
    }
  }, [showToast]);

  // ---------------------------------------------------------------------------
  // Tab 3: Subjects Data & State
  // ---------------------------------------------------------------------------
  const [assetRevision, setAssetRevision] = useState(0);
  const [singerAsset, setSingerAsset] = useState<{ id: string | null } | null>(null);
  const assetCategory = section === 'singers' ? 'person' : section === 'subjects' ? 'person' : (new URLSearchParams(window.location.search).get('category') === 'singer' ? 'person' : new URLSearchParams(window.location.search).get('category') ?? undefined);
  const loadSubjects = useCallback(async () => { setAssetRevision(value => value + 1); }, []);

  // Subject Drawer
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [editingSubject, setEditingSubject] = useState<SubjectView | null>(null);
  const [assetPreview, setAssetPreview] = useState<{ items: PreviewItem[]; index: number } | null>(null);
  const [formName, setFormName] = useState("");
  const [formKind, setFormKind] = useState<"person" | "animal" | "object">("person");
  const [formDesc, setFormDesc] = useState("");
  const [formTraits, setFormTraits] = useState<string[]>([]);
  const [traitInput, setTraitInput] = useState("");
  const [formCoverMaterialId, setFormCoverMaterialId] = useState<string | null>(null);
  const [formMaterialIds, setFormMaterialIds] = useState<string[]>([]);
  const [isSavingSubject, setIsSavingSubject] = useState(false);

  // Material Picker modal for Subjects
  const [isPickerOpen, setIsPickerOpen] = useState(false);

  const openCreateSubjectDrawer = (kind: "person" | "animal" | "object" = "person") => {
    void loadMaterials();
    setEditingSubject(null);
    setFormName("");
    setFormKind(kind);
    setFormDesc("");
    setFormTraits([]);
    setTraitInput("");
    setFormCoverMaterialId(null);
    setFormMaterialIds([]);
    setIsDrawerOpen(true);
  };

  const openEditSubjectDrawer = (sub: SubjectView) => {
    void loadMaterials();
    setEditingSubject(sub);
    setFormName(sub.name);
    setFormKind(sub.kind);
    setFormDesc(sub.description || "");
    setFormTraits([...(sub.traits || [])]);
    setTraitInput("");
    setFormCoverMaterialId(sub.cover_material_id || null);
    setFormMaterialIds([...(sub.material_ids || [])]);
    setIsDrawerOpen(true);
  };

  const openAssetProfile = (item: AssetCatalogItem) => {
    if (item.category === 'person') setSingerAsset({ id: item.profile_id! });
    else void loadApi().then(api => api.assets.getSubject(item.profile_id!)).then(openEditSubjectDrawer).catch(error => showToast(formatApiError(error), 'danger'));
  };

  const handleAddTrait = () => {
    const trimmed = traitInput.trim();
    if (!trimmed) return;
    if (!formTraits.includes(trimmed)) {
      setFormTraits([...formTraits, trimmed]);
    }
    setTraitInput("");
  };

  const handleRemoveTrait = (t: string) => {
    setFormTraits(formTraits.filter((item) => item !== t));
  };

  const handleSaveSubject = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = formName.trim();
    if (!name || isSavingSubject) return;

    setIsSavingSubject(true);
    try {
      const api = await loadApi();
      if (editingSubject) {
        // Update
        const updated = await api.assets.updateSubject(editingSubject.subject_id, {
          name,
          kind: formKind,
          description: formDesc.trim(),
          cover_material_id: formCoverMaterialId,
          material_ids: formMaterialIds,
          traits: formTraits,
        });
        showToast(`资产档案 "${updated.name}" 已更新`, "ok");
      } else {
        // Create
        const created = await api.assets.createSubject({
          name,
          kind: formKind,
          description: formDesc.trim(),
          cover_material_id: formCoverMaterialId,
          material_ids: formMaterialIds,
          traits: formTraits,
        });
        showToast(`资产档案 "${created.name}" 已创建`, "ok");
      }
      setIsDrawerOpen(false);
      await loadSubjects();
    } catch (err) {
      showToast(`保存资产档案失败: ${formatApiError(err)}`, "danger");
    } finally {
      setIsSavingSubject(false);
    }
  };

  const handleDeleteSubject = async () => {
    if (!editingSubject || isSavingSubject) return;
    setIsSavingSubject(true);
    try {
      const api = await loadApi();
      await api.assets.deleteSubject(editingSubject.subject_id);
      showToast(`资产档案 "${editingSubject.name}" 已删除`, "ok");
      setIsDrawerOpen(false);
      await loadSubjects();
    } catch (err) {
      showToast(`删除资产档案失败: ${formatApiError(err)}`, "danger");
    } finally {
      setIsSavingSubject(false);
    }
  };

  /** Deleting a subject asks first, in a dialog that says what is lost. */
  const confirmDeleteSubject = async () => {
    if (!editingSubject || isSavingSubject) return;
    if (await confirm({ title: "确认删除此资产档案？", message: `「${editingSubject.name}」将被删除。`, confirmLabel: "确认删除", tone: "danger" })) await handleDeleteSubject();
  };

  // ---------------------------------------------------------------------------
  // Tab 4: Skills & Agents Data & State
  // ---------------------------------------------------------------------------
  const [bindings, setBindings] = useState<AgentBindingView[]>([]);
  const [isLoadingBindings, setIsLoadingBindings] = useState(true);
  const [bindingsError, setBindingsError] = useState<string | null>(null);
  const [isSavingBindingRole, setIsSavingBindingRole] = useState<string | null>(null);

  const [routingCatalog, setRoutingCatalog] = useState<RoutingCatalog>();
  const [routingCatalogError, setRoutingCatalogError] = useState<string | null>(null);
  useEffect(() => {
    if (activeTab !== 'workflows') return;
    void import('./capabilities-api.ts').then(({ getCapabilities }) => getCapabilities()).then((catalog) => { setRoutingCatalog(catalog); setRoutingCatalogError(null); })
      .catch((error) => setRoutingCatalogError(`能力目录加载失败：${formatApiError(error)}`));
  }, [activeTab]);

  const loadBindings = useCallback(async () => {
    setIsLoadingBindings(true);
    setBindingsError(null);
    try {
      const res = await agentBindingsApi.getAgentBindings();
      setBindings(res.bindings);
    } catch (err) {
      setBindingsError(formatApiError(err));
    } finally {
      setIsLoadingBindings(false);
    }
  }, []);

  const handleUpdateBindingOmp = (role: string, nextOmp: string) => {
    setBindings((prev) =>
      prev.map((b) => (b.role === role ? { ...b, omp_agent: nextOmp } : b))
    );
  };

  const handleSaveBinding = async (role: string) => {
    if (isLoadingBindings || bindingsError || isSavingBindingRole) return;
    setIsSavingBindingRole(role);
    try {
      const res = await agentBindingsApi.updateAgentBindings(bindings);
      if (res && Array.isArray(res.bindings)) {
        setBindings(res.bindings);
      }
      showToast(`Agent 绑定 [${role}] 已更新`, "ok");
    } catch (err) {
      showToast(`更新 Agent 绑定失败: ${formatApiError(err)}`, "danger");
    } finally {
      setIsSavingBindingRole(null);
    }
  };

  // ---------------------------------------------------------------------------
  // Read only the current page's data; opening a video must not fetch every project graph.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (activeTab === 'canvases') void loadProjects();
    if (activeTab === 'settings') void loadBindings();
  }, [activeTab, loadProjects, loadMaterials, loadSubjects, loadBindings]);

  // ---------------------------------------------------------------------------
  // Filtered Datasets
  // ---------------------------------------------------------------------------
  const searchLower = searchTerm.trim().toLowerCase();

  useEffect(() => {
    const request = ++purgePlanRequest.current;
    setPurgePlans(null);
    if (!showTrash || !showPurgePlans || !projects.some((project) => project.status === "trashed")) return;
    void loadApi().then(api => api.projects.listPurgePlans()).then((list) => {
      if (purgePlanRequest.current === request) setPurgePlans({ plans: Object.fromEntries(list.plans.map((plan) => [plan.project_id, plan])), error: "" });
    }).catch((cause) => {
      if (purgePlanRequest.current === request) setPurgePlans({ plans: {}, error: formatApiError(cause) });
    });
  }, [showTrash, showPurgePlans, projects]);

  const filteredProjects = useMemo(() => {
    return projects.filter((p) => {
      if (showTrash ? p.status !== "trashed" : p.status === "trashed") return false;
      if (!searchLower) return true;
      return (
        p.name.toLowerCase().includes(searchLower) ||
        p.project_id.toLowerCase().includes(searchLower)
      );
    });
  }, [projects, searchLower, showTrash]);

  // Eligible reference materials for picker (prefer images/references)
  const pickerMaterials = useMemo(() => {
    return materials.filter((m) => m.kind === "image" || m.kind === "reference" || m.kind === "other");
  }, [materials]);

  const trashedCount = projects.filter((project) => project.status === "trashed").length;

  const projectPage = usePagedItems(filteredProjects, `${showTrash}:${searchLower}`);
  const pickerPage = usePagedItems(pickerMaterials, String(isPickerOpen));

  const projectList = activeTab === 'canvases' && (
    <>
      <CardGrid className="home-project-grid">
        {/* 项目列表卡片 */}
        {projectPage.items.map((p) => {
          const nodeCount = p.node_count;
          const updatedDate = p.updated_at
            ? new Date(p.updated_at).toLocaleDateString("zh-CN", {
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
              })
            : "刚刚";

          return (
            <Card
              key={p.project_id}
              variant="sleeve"
              className={`home-project-card${p.status === "trashed" ? "" : " is-open"}`}
              onClick={() => { if (p.status !== "trashed") onEnterProject(p.project_id); }}
            >
              <div>
                <div className="home-project-card-top">
                  <h3 className="ds-section-title is-h4 home-project-title" title={p.name}>{p.name}</h3>
                  <StatusChip>{PROJECT_STATUS_LABEL[p.status] ?? "活跃"}</StatusChip>
                </div>

                <Inline className="home-project-meta-row" justify="between">
                  <span className="home-project-node-badge">
                    <UiIcon name="crosshair" size={14} />
                    {nodeCount === undefined ? '节点数未读取' : `${nodeCount} 个节点`}
                  </span>
                  <span className="ds-num">{updatedDate}</span>
                </Inline>
              </div>

              <CardFooter className="home-project-footer">
                <ProjectLifecyclePanel project={p} onOpen={onEnterProject} onChanged={async (id, message) => { await loadProjects(); onProjectsChanged?.(id); showToast(message); }}
                  planVisible={showPurgePlans}
                  listedPlan={p.status === "trashed" && purgePlans ? purgePlans.plans[p.project_id] ?? (purgePlans.error ? undefined : null) : undefined} listError={purgePlans?.error || undefined} />
                {p.status !== 'trashed' && <Button size="sm" variant="danger" onClick={event => { event.stopPropagation(); setProjectToDelete(p); }}>删除</Button>}
              </CardFooter>
            </Card>
          );
        })}
      </CardGrid>
      <Pagination {...projectPage} label="项目分页" />

      {isLoadingProjects && filteredProjects.length === 0 && <Loading block label="正在读取项目…" />}
      {filteredProjects.length === 0 && !isLoadingProjects && (
        <EmptyState title={showTrash && !searchLower ? "回收站为空" : "未找到相关项目"} hint={showTrash && !searchLower ? "移入回收站的项目会显示在这里，保留期内可以恢复。" : "尝试更换搜索关键词，或立即创建一个新项目"} />
      )}
    </>
  );

  return (
    <div className="home-shell">
      {/* Overview stays first in the navigation. */}
      <WorkbenchNavigation className="home-rail" section={showTrash ? 'trash' : activeTab} onNavigate={navigateSection} brand={
        <div className="home-brand">
          <span className="home-brand-icon"><UiIcon name="sparkles" size={22} /></span>
          <span className="home-brand-title">ACP 创作平台</span>
        </div>
      } />

      <div className="home-stage">
        {/* Top bar: search and balance */}
        <header className="home-topbar">
          <div className="home-topbar-inner">
            <ExecutionStatusBar />
            <WorkbenchSearch music={activeTab === "music"} onSearch={setSearchTerm} />
            <BalancePill />
            <ListDisplayMenu />
            <SkinMenu />
          </div>
        </header>

        <main className="home-main">
        <LazySuspense key={section} resetKey={activeTab} fallback={<Loading block label="正在打开工作区…" />}>
        {/* ------------------------------------------------------------------
            Tab 1: 项目
            ------------------------------------------------------------------ */}
        {activeTab === "projects" && <Page><WorkBoard search={searchTerm} /></Page>}
        {activeTab === "canvases" && (
          <Page>
            {/* 两个分支都给出页面级标题。
                回收站分支原本用 PageHeader（渲染 h1），而项目分支只用了
                Section（默认 h2），同一个页面在两种状态下标题层级不一致，
                项目视图因此没有一级标题，屏幕阅读器无法定位到页面主题。 */}
            {showTrash
              ? <PageHeader title="回收站" subtitle={`共 ${filteredProjects.length} 个项目`} actions={<Button onClick={() => navigateSection("canvases")}>返回我的项目</Button>} />
              : <PageHeader title="项目与画布" subtitle={`共 ${filteredProjects.length} 个项目`} />}
            {showTrash
              ? <Stack><Alert>删除的项目默认保留 30 天；到期自动清理。已发行作品受保护，不会自动清理。</Alert><Inline><Button size="sm" aria-expanded={showPurgePlans} onClick={() => setShowPurgePlans(value => !value)}>{showPurgePlans ? '收起清理计划' : '查看清理计划与彻底删除选项'}</Button></Inline>{projectList}</Stack>
              : <Section title="全部项目" description={`共 ${filteredProjects.length} 个项目`} actions={<>
                <Button onClick={() => navigateSection("trash")}>{`回收站 (${trashedCount})`}</Button>
                <Button variant="primary" icon="plus" onClick={openCreateProjectDialog}>新建项目</Button>
              </>}>{projectList}</Section>}
          </Page>
        )}

        {/* ------------------------------------------------------------------
            Tab 2: 资产
            ------------------------------------------------------------------ */}
        {activeTab === "assets" && <AssetsLibrary search={searchTerm} assetFilter={assetFilter} setAssetFilter={setAssetFilter} />}
        {activeTab === 'library' && <AssetCatalog search={searchTerm} assetFilter={assetFilter} setAssetFilter={setAssetFilter} initialCategory={assetCategory} revision={assetRevision}
          onEditProfile={openAssetProfile}
          onPlaceProfile={onPlaceSubject ? id => { void loadApi().then(api => api.assets.getSubject(id)).then(subject => onPlaceSubject(subject)).catch(error => showToast(formatApiError(error), 'danger')); } : undefined} />}
        {singerAsset && <LazySuspense fallback={<Loading label="正在打开资产档案…" />}><SingersPage key={singerAsset.id ?? 'new'} assetId={singerAsset.id} onAssetClose={() => setSingerAsset(null)} onAssetChanged={() => void loadSubjects()} onEditProfile={id => { void loadApi().then(api => api.assets.getSubject(id)).then(subject => { setSingerAsset(null); openEditSubjectDrawer(subject); }).catch(error => showToast(formatApiError(error), "danger")); }} /></LazySuspense>}

        {/* ------------------------------------------------------------------
            Tab 3: 资产档案
            ------------------------------------------------------------------ */}


        {/*
          这些分区组件都是 React.lazy 懒加载的。没有 Suspense 边界时，首次进入某个分区
          会抛出一个悬挂的 Promise，React 只能把最近的边界往上找——找不到就整棵子树
          一起挂起，表现为"点进去白屏/卡住不动"。真实浏览器巡检里 /screenwriting 与
          /videos 就是这么卡到 domcontentloaded 超时的。
          统一用 LazySuspense 包住，加载期间显示明确的占位，而不是让整页停摆。
        */}
        {activeTab === "music" && <LazySuspense resetKey={activeTab} fallback={<Loading block label="正在读取音乐工作台…" />}><MusicWorkspace searchTerm={searchTerm} /></LazySuspense>}
        {activeTab === 'evaluations' && <AttentionReports searchTerm={searchTerm} />}
        {activeTab === 'images' && <LazySuspense resetKey={activeTab} fallback={<Loading block label="正在读取图片工作台…" />}><ImageWorkspace /></LazySuspense>}
        {activeTab === 'videos' && <LazySuspense resetKey={activeTab} fallback={<Loading block label="正在读取视频工作台…" />}><VideoWorkspace /></LazySuspense>}
        {activeTab === 'prompts' && <LazySuspense resetKey={activeTab} fallback={<Loading block label="正在读取提示词生成器…" />}><PromptGenerator /></LazySuspense>}
        {activeTab === 'screenwriting' && <LazySuspense resetKey={activeTab} fallback={<Loading block label="正在读取编剧工作台…" />}><ScreenwritingWorkspace /></LazySuspense>}
        {activeTab === 'planning' && <LazySuspense resetKey={activeTab} fallback={<Loading block label="正在读取规划工作台…" />}><PlanningWorkspace /></LazySuspense>}
        {activeTab === 'productions' && <LazySuspense resetKey={activeTab} fallback={<Loading block label="正在读取制作流程…" />}><ProductionsWorkspace /></LazySuspense>}
        {activeTab === 'design' && <Page><LazySuspense fallback={<Loading label="正在读取组件库…" />}><DesignGallery /></LazySuspense></Page>}
        {activeTab === 'tasks' && <LazySuspense fallback={<Loading block label="正在读取任务…" />}><WorkbenchTasksPanel projectId={new URLSearchParams(window.location.search).get('project_id') ?? undefined} /></LazySuspense>}
        {activeTab === 'workflows' && <Page><PageHeader title="工作流与能力" /><CapabilityCatalogPanel catalog={routingCatalog} error={routingCatalogError} />
          <details className="ws-disclosure" onToggle={event => setShowBindingEvidence(event.currentTarget.open)}><summary>执行绑定与核验记录</summary>{showBindingEvidence && <ExecutionBindingEvidencePanel />}</details>
        </Page>}

        {/* ------------------------------------------------------------------
            Tab 4: 技能·Agent
            ------------------------------------------------------------------ */}
        {activeTab === "skills" && <Page><SkillsPanel onSkillsChanged={onSkillsChanged} /></Page>}
        {activeTab === 'settings' && (
          <Page>
            <PageHeader title="Agent 设置" />
            <LazySuspense fallback={<Loading label="正在读取 LLM 设置…" />}><LlmSettingsPanel /></LazySuspense>
            <Section title="Agent 角色映射" description="与本机 ~/.omp/agent/ 独立配置映射绑定">
              {isLoadingBindings && <Loading label="正在读取当前角色映射…" />}
              {bindingsError && <Alert tone="danger">角色映射读取失败：{bindingsError} <Button size="sm" onClick={loadBindings}>重新读取</Button></Alert>}
              {!isLoadingBindings && !bindingsError && bindings.length === 0 && <EmptyState title="尚无角色映射。" />}
              {bindings.length > 0 && <Table>
                <thead>
                  <tr>
                    <Th>角色与中文名</Th>
                    <Th>角色标识</Th>
                    <Th>职责与边界说明</Th>
                    <Th numeric>操作</Th>
                  </tr>
                </thead>
                <tbody>
                  {bindings.map((b) => {
                    const isSaving = isSavingBindingRole === b.role;
                    return (
                      <tr key={b.role}>
                        <Td>
                          <div className="home-agent-role-cell">
                            <strong>{b.label}</strong>
                            <span className="ds-hint ds-mono">role: {b.role}</span>
                          </div>
                        </Td>
                        <Td>
                          <Input
                            type="text"
                            className="home-agent-input ds-mono"
                            aria-label={`${b.label}的 Agent 标识`}
                            disabled={isLoadingBindings || Boolean(bindingsError) || isSavingBindingRole !== null}
                            value={b.omp_agent}
                            onChange={(e) => handleUpdateBindingOmp(b.role, e.target.value)}
                            placeholder="e.g. acp-director"
                          />
                        </Td>
                        <Td>
                          <div className="home-agent-blurb">{b.blurb}</div>
                        </Td>
                        <Td className="home-agent-actions">
                          <Button
                            size="sm"
                            busy={isSaving}
                            disabled={isLoadingBindings || Boolean(bindingsError) || isSavingBindingRole !== null}
                            onClick={() => handleSaveBinding(b.role)}
                          >
                            {isSaving ? "保存中" : "保存"}
                          </Button>
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>}
            </Section>
          </Page>
        )}
        </LazySuspense>
        </main>
      </div>

      {/* ====================================================================
          Dialog: Create Project
          ==================================================================== */}
      <Dialog
        open={isCreateProjectModalOpen}
        onClose={() => { if (!isSubmittingProject) setIsCreateProjectModalOpen(false); }}
        title="新建项目"
        aria-busy={isSubmittingProject}
        footer={<>
          <Button disabled={isSubmittingProject} onClick={() => setIsCreateProjectModalOpen(false)}>取消</Button>
          <Button type="submit" form="create-project-form" variant="primary" busy={isSubmittingProject} disabled={!newProjectName.trim() || isSubmittingProject}>
            {isSubmittingProject ? "创建中..." : "确认创建"}
          </Button>
        </>}
      >
        <form id="create-project-form" className="home-dialog-form" onSubmit={handleCreateProject}>
          {createProjectError && <Alert tone="danger">{createProjectError}</Alert>}
          <Field label="项目名称" controlId="create-project-name">
            <Input
              type="text"
              placeholder="例如：秋日歌曲与影像"
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
              required
              disabled={isSubmittingProject}
            />
          </Field>
        </form>
      </Dialog>

      {assetPreview && <LazySuspense fallback={<Loading label="正在加载媒体预览…" />}><ImagePreview items={assetPreview.items} index={assetPreview.index} onClose={() => setAssetPreview(null)} /></LazySuspense>}
      {/* ====================================================================
          Dialog: Create / Edit Subject
          ==================================================================== */}
      <Dialog size="wide"
        open={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        title={editingSubject ? `编辑资产档案 - ${editingSubject.name}` : "新建资产档案"}
        footer={
          <Inline  justify="end">
            {editingSubject && <Button variant="danger" icon="trash" disabled={isSavingSubject} onClick={() => void confirmDeleteSubject()}>删除资产档案</Button>}
            <span className="subject-drawer-spacer" />
            <Button onClick={() => setIsDrawerOpen(false)}>取消</Button>
            <Button type="submit" form="subject-form" variant="primary" busy={isSavingSubject} disabled={!formName.trim() || isSavingSubject}>
              {isSavingSubject ? "保存中..." : "保存资产档案"}
            </Button>
          </Inline>
        }
      >
        <form id="subject-form" onSubmit={handleSaveSubject}>
          <DrawerSection title="基本信息">
            <Stack className="subject-form-stack">
              <Field label="资产名称" required>
                <Input
                  type="text"
                  placeholder="输入资产名称，如「赛博少年阿凯」"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  required
                />
              </Field>
              <div className="ds-field">
                <span className="ds-label">档案类型</span>
                <Tabs aria-label="档案类型" value={formKind} onChange={(value) => setFormKind(value as "person" | "animal" | "object")} items={[
                  { value: "person", label: <><UiIcon name="user" size={14} />人物 (Person)</> },
                  { value: "animal", label: <><UiIcon name="pawPrint" size={14} />动物 (Animal)</> },
                  { value: "object", label: <><UiIcon name="box" size={14} />物品 (Object)</> },
                ]} />
              </div>
              <Field label="外貌 / 风格描述">
                <Textarea
                  placeholder="详细描述资产档案的特征、服饰、材质、配色或画风设定，方便 Agent 引用生成"
                  value={formDesc}
                  onChange={(e) => setFormDesc(e.target.value)}
                />
              </Field>
            </Stack>
          </DrawerSection>

          <DrawerSection title="特质标签" aside="回车或点击添加">
            <div className="home-traits-edit">
              {formTraits.map((t) => (
                <StatusChip key={t}>
                  #{t}
                  <IconButton variant="quiet" size="sm" icon="x" aria-label={`移除标签 ${t}`} onClick={() => handleRemoveTrait(t)} />
                </StatusChip>
              ))}
              <Input
                type="text"
                className="home-trait-input"
                aria-label="特质标签"
                placeholder="输入标签并回车..."
                value={traitInput}
                onChange={(e) => setTraitInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddTrait();
                  }
                }}
              />
              {traitInput.trim() && <Button size="sm" onClick={handleAddTrait}>添加</Button>}
            </div>
          </DrawerSection>

          <DrawerSection title="参考素材与封面">
            <div className="home-ref-bar">
              <Button size="sm" icon="plus" onClick={() => setIsPickerOpen(true)}>从资产库选择</Button>
            </div>
            {formMaterialIds.length === 0 ? (
              <EmptyState title="暂未绑定参考图片。" hint="点击上方按钮从全局资产库中添加。" />
            ) : (
              <CardGrid className="home-ref-mats-grid">
                {formMaterialIds.map((matId) => {
                  const isCover = formCoverMaterialId === matId;
                  return (
                    <div key={matId} className="home-ref-mat">
                      <Button variant="quiet" className="is-media" aria-label={`预览资产参考 ${matId}`} onClick={() => setAssetPreview({ items: formMaterialIds.map(id => ({ url: materialDownloadUrl(id), kind: "image", caption: formName || "资产参考" })), index: formMaterialIds.indexOf(matId) })}><MediaFrame variant="print" caption={isCover ? "封面" : undefined}>
                        <img src={materialPosterUrl(matId)} alt={matId} loading="lazy" decoding="async" />
                      </MediaFrame></Button>
                      <Inline className="home-ref-mat-actions">
                        {!isCover && <Button size="sm" variant="quiet" title="设为封面" onClick={() => setFormCoverMaterialId(matId)}>设封面</Button>}
                        <IconButton variant="quiet" size="sm" icon="x" aria-label={`移除 ${matId}`} title="移除" onClick={() => {
                          setFormMaterialIds(formMaterialIds.filter((id) => id !== matId));
                          if (formCoverMaterialId === matId) {
                            setFormCoverMaterialId(null);
                          }
                        }} />
                      </Inline>
                    </div>
                  );
                })}
              </CardGrid>
            )}
          </DrawerSection>
        </form>
      </Dialog>

      {/* ====================================================================
          Dialog: Material Picker for Subject
          ==================================================================== */}
      <Dialog
        open={isPickerOpen}
        onClose={() => setIsPickerOpen(false)}
        closeOnOverlay
        size="wide"
        title="从资产库添加参考图"
        footer={<>
          <span className="ds-hint home-picker-count">已选 {formMaterialIds.length} 张素材</span>
          <Button variant="primary" onClick={() => setIsPickerOpen(false)}>完成选择</Button>
        </>}
      >
        {pickerMaterials.length === 0 ? <EmptyState title="全局资产库中暂无可用参考图片" /> : (
          <><CardGrid className="home-picker-grid">
            {pickerPage.items.map((m) => {
              const isSelected = formMaterialIds.includes(m.material_id);
              return (
                <Card
                  key={m.material_id}
                  as="button"
                  variant="block"
                  className="home-picker-item"
                  selected={isSelected}
                  aria-label={m.label}
                  onClick={() => {
                    if (isSelected) {
                      setFormMaterialIds(formMaterialIds.filter((id) => id !== m.material_id));
                      if (formCoverMaterialId === m.material_id) {
                        setFormCoverMaterialId(null);
                      }
                    } else {
                      const next = [...formMaterialIds, m.material_id];
                      setFormMaterialIds(next);
                      if (!formCoverMaterialId) {
                        setFormCoverMaterialId(m.material_id);
                      }
                    }
                  }}
                >
                  <img
                    src={materialPosterUrl(m.material_id)}
                    alt={m.label}
                    loading="lazy" decoding="async"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.display = "none";
                    }}
                  />
                  {isSelected && <span className="home-picker-check"><UiIcon name="check" size={14} /></span>}
                </Card>
              );
            })}
          </CardGrid><Pagination {...pickerPage} label="参考素材分页" /></>
        )}
      </Dialog>
      <ProjectDeleteDialog project={projectToDelete} busy={projectDeleteBusy} onCancel={() => setProjectToDelete(null)} onConfirm={(project) => void handleDeleteProject(project)} />
    </div>
  );
}

export default HomeShell;
