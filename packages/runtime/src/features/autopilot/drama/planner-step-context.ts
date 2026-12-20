import type { DramaBrief } from "@acp/contract";

/** What every step planner after the setup gets besides the facts: the project and run the setup made, and the user's brief. */
export interface DramaStepContext { project_id: string; run_id: string; brief: DramaBrief }
