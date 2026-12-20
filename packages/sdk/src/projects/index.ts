import { Project, ProjectPurgePlan, ProjectPurgePlanList, ProjectPurgeResult } from '@acp/contract/projects';

type Request = <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown) => Promise<T>;
const ProjectList = Project.array();

export function listProjects(requestSchema: Request): Promise<Project[]> {
  return requestSchema(ProjectList, "GET", "/projects");
}

export function createProjectsApi(requestSchema: Request) {
  return {
    trashProject(projectId: string): Promise<Project> {
      return requestSchema(Project, "POST", `/projects/${encodeURIComponent(projectId)}/trash`, {});
    },
    /** Brings a project back from the recycle bin or from the archive. */
    restoreProject(projectId: string): Promise<Project> {
      return requestSchema(Project, "POST", `/projects/${encodeURIComponent(projectId)}/restore`, {});
    },
    /** One project: when the automatic removal runs, whether it holds a released work (protected), what would be removed and what stays. Read only. */
    getPurgePlan(projectId: string): Promise<ProjectPurgePlan> {
      return requestSchema(ProjectPurgePlan, "GET", `/projects/${encodeURIComponent(projectId)}/purge-plan`);
    },
    /** Every project in the recycle bin with its plan, and the state of the automatic removal. Read only. */
    listPurgePlans(): Promise<ProjectPurgePlanList> {
      return requestSchema(ProjectPurgePlanList, "GET", "/projects/purge-plan");
    },
    /** 彻底删除: the user's page button (403 HUMAN_ONLY unless the client carries the web credential); 409 for a project that holds a released work. */
    purgeProject(projectId: string): Promise<ProjectPurgeResult> {
      return requestSchema(ProjectPurgeResult, "POST", `/projects/${encodeURIComponent(projectId)}/purge`, {});
    },
  };
}

export type ProjectsApi = ReturnType<typeof createProjectsApi>;
