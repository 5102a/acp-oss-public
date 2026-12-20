/**
 * In-app navigation to the 漫剧与 MV list. The page's URL is its state (`?drama=` / `?mv=` open one production), so going back to the list means a history entry on the bare
 * path plus a popstate for the workspace to re-read the address; a plain link would reload the whole app.
 */
export const PRODUCTIONS_PATH = "/productions";

/** True when the address still names one production (a query on the list path). */
export const showsOneProduction = (location: Pick<Location, "pathname" | "search">): boolean => location.pathname.replace(/\/+$/, "") === PRODUCTIONS_PATH && location.search.length > 1;

export function goToProductionList(): void {
  if (window.location.pathname === PRODUCTIONS_PATH && !window.location.search) return;
  window.history.pushState({}, "", PRODUCTIONS_PATH);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** A click on a link that should navigate in the app (a click with a modifier key, or a middle click, keeps the browser's own new-tab behaviour). */
export const isPlainClick = (event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented">): boolean =>
  !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
