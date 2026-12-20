/** The component library remains available at /design for existing links. */
export type HomeSection = "projects" | "evaluations" | "canvases" | "assets" | "library" | "subjects" | "singers" | "skills" | "planning" | "productions" | "music" | "images" | "videos" | "prompts" | "screenwriting" | "tasks" | "trash" | "workflows" | "settings" | "design";

export type AppRoute =
  | { kind: "home"; section: HomeSection }
  | { kind: "canvas"; projectId: string; workflowNodeId?: string };

export function parseAppRoute(pathname: string): AppRoute {
  const path = pathname.replace(/\/+$/, "") || "/";
  const homeSections: Record<string, HomeSection> = {
    "/": "projects",
    "/canvases": "canvases",
    "/assets": "assets",
    "/library": "library",
    "/subjects": "subjects",
    "/singers": "singers",
    "/skills": "skills",
    "/planning": "planning",
    "/productions": "productions",
    "/music": "music",
    "/evaluations": "evaluations",
    "/images": "images",
    "/prompts": "prompts",
    "/screenwriting": "screenwriting",
    "/videos": "videos",
    "/tasks": "tasks",
    "/trash": "trash",
    "/workflows": "workflows",
    "/settings": "settings",
    "/design": "design",
  };
  if (homeSections[path]) return { kind: "home", section: homeSections[path] };
  const match = /^\/projects\/([^/]+)\/canvas(?:\/workflows\/([^/]+))?$/.exec(path);
  if (match) {
    try {
      return {
        kind: "canvas",
        projectId: decodeURIComponent(match[1]!),
        workflowNodeId: match[2] ? decodeURIComponent(match[2]) : undefined,
      };
    } catch { /* malformed URL falls back to home */ }
  }
  return { kind: "home", section: "projects" };
}

export function homePath(section: HomeSection): string {
  return section === "projects" ? "/" : `/${section}`;
}

export function canvasPath(projectId: string, workflowNodeId?: string): string {
  const base = `/projects/${encodeURIComponent(projectId)}/canvas`;
  return workflowNodeId ? `${base}/workflows/${encodeURIComponent(workflowNodeId)}` : base;
}
