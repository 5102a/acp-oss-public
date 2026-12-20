import { useCallback, useEffect, useRef, useState } from "react";
import { homePath, parseAppRoute, type HomeSection } from "../../app-route.ts";

/** Browser route state and saved project choice; page contents remain owned by their features. */
export function useAppNavigation(onProjectChange: (id: string | null) => void, onHomeRoute: () => void) {
  const callbacks = useRef({ onProjectChange, onHomeRoute });
  callbacks.current = { onProjectChange, onHomeRoute };
  const [view, setView] = useState<"home" | "studio">(() => parseAppRoute(location.pathname).kind === "canvas" ? "studio" : "home");
  const [homeSection, setHomeSection] = useState<HomeSection>(() => {
    const route = parseAppRoute(location.pathname); return route.kind === "home" ? route.section : "projects";
  });
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(() => {
    const route = parseAppRoute(location.pathname); return route.kind === "canvas" ? route.projectId : localStorage.getItem("acp.currentProject");
  });
  const selectProject = useCallback((id: string | null) => {
    setCurrentProjectId(id);
    if (id) localStorage.setItem("acp.currentProject", id); else localStorage.removeItem("acp.currentProject");
    callbacks.current.onProjectChange(id);
  }, []);
  const goHome = useCallback((section: HomeSection = "projects") => {
    const path = homePath(section);
    if (location.pathname !== path) history.pushState({}, "", path);
    setHomeSection(section); setView("home");
  }, []);
  useEffect(() => {
    const onPopState = () => {
      const route = parseAppRoute(location.pathname);
      if (route.kind === "canvas") { selectProject(route.projectId); setView("studio"); }
      else { callbacks.current.onHomeRoute(); setHomeSection(route.section); setView("home"); }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [selectProject]);
  return { view, setView, homeSection, setHomeSection, currentProjectId, selectProject, goHome };
}
