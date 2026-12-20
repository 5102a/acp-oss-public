import type { AutopilotKindModule, Executor } from "../types.ts";
import { createDramaFacts, type DramaKindContext } from "./facts.ts";
import { DRAMA_STEPS, type DramaKindFacts } from "./model.ts";
import { planDrama } from "./planner.ts";
import { DramaSetup } from "./setup.ts";
import { DramaA1Jobs, type DramaA1Services } from "./a1-jobs.ts";
import { DramaStoryboardJobs } from "./storyboard-jobs.ts";
import { DramaShotsJobs } from "./shots-jobs.ts";
import { dramaStageOfJobKey, DramaStageRunner, type DramaStageOptions } from "./stage-executor.ts";
import { again, haltedBy } from "./observations.ts";

export type { DramaKindContext } from "./facts.ts";
export { planDrama } from "./planner.ts";

/**
 * The drama kind of the autopilot (plan section 9): the eight wizard steps, the read-only fact collector, the pure planner, and the one `runtime` executor that runs the setup jobs, the
 * stage jobs (B0 to D1) and the plan jobs of the cloud stages (A1, S1, V1) in process. A step that is not automated yet stops the production (`blocked` / `environment`). `options.a1` replaces the Runtime's own workflow library and capability service (tests give fakes that never reach a site).
 */
export function createDramaKind(context: DramaKindContext, options: { stage?: DramaStageOptions; a1?: DramaA1Services } = {}): AutopilotKindModule {
  const facts = createDramaFacts(context), setup = new DramaSetup(context), stages = new DramaStageRunner(context, options.stage), a1 = new DramaA1Jobs(context, options.a1),
    storyboard = new DramaStoryboardJobs(context, options.a1), shots = new DramaShotsJobs(context, options.a1);
  const runtimeExecutor: Executor = {
    capability: "runtime",
    start: async (job, production, executorContext) => {
      if (DramaStageRunner.handles(job.job_key)) return stages.run(job, production, executorContext);
      if (DramaSetup.handles(job.job_key)) return setup.run(job, production, executorContext);
      if (DramaA1Jobs.handles(job.job_key)) return a1.run(job, production, executorContext);
      if (DramaStoryboardJobs.handles(job.job_key)) return storyboard.run(job, production, executorContext);
      if (DramaShotsJobs.handles(job.job_key)) return shots.run(job, production, executorContext);
      return haltedBy("DRAMA_UNKNOWN_JOB", `漫剧制作没有 ${job.job_key} 这个作业的执行器`);
    },
    observe: async (job, production, executorContext) => (DramaStageRunner.handles(job.job_key) ? stages.observe(job, production, executorContext) : again(executorContext.now_ms)),
  };
  const module: AutopilotKindModule<DramaKindFacts> = {
    kind: "drama", steps: DRAMA_STEPS, collectFacts: facts.collectFacts, plan: planDrama, runJobs: () => ({}), prepareCreate: facts.prepareCreate, refs: facts.refs, runtimeExecutor,
    // A stage row held for the raise whose stage the run no longer stands on (the page rolled it back meanwhile) would only fail after the raise: it is canceled and the planner plans.
    heldIsStale: (job, f) => { const stage = dramaStageOfJobKey(job.job_key), run = f.kind_facts.run; return Boolean(stage && run && run.current_stage !== stage); },
  };
  return module as unknown as AutopilotKindModule;
}
