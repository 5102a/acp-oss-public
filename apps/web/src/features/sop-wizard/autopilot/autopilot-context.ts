import { createContext } from "react";

/**
 * True below a run page that an autopilot production drives (docs/plans/production-autopilot-20261111.md section 12): the page does the work itself, so the copy-to-Agent commands of the
 * step bodies are not shown there. The autopilot's own cards still show their one command (`always` on CommandDisclosure).
 */
export const AutopilotOwnsRun = createContext(false);
