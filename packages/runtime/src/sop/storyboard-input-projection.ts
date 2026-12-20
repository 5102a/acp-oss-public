import type { SopCloudPlan } from '@acp/contract';
import { GENERIC_TWO_HANDER, projectGenericTwoHanderStoryboard } from './generic-storyboard-projection.ts';
type StoryboardProjectionInput = Parameters<typeof projectGenericTwoHanderStoryboard>[1];
/** Only generic, source-verifiable storyboard projections ship in the public snapshot. */
export function projectStoryboardInput(task: SopCloudPlan['tasks'][number], context: StoryboardProjectionInput, raw: string) {
  if (task.storyboard_contract?.projection === GENERIC_TWO_HANDER) return projectGenericTwoHanderStoryboard(task, context, raw);
  throw Error('SOP_STORYBOARD_PROJECTION_UNSUPPORTED');
}
