import type { AutopilotWaiting } from "@acp/contract/autopilot";

/**
 * The contract's limits of a card (`AutopilotWaiting`: label 200, href 300, command 500). A card over them is a response the Runtime itself refuses to send (the route's response contract turns it
 * into a 500, review2 finding 1), so every card is fitted on the way in (the planners' `waiting()`) and on the way out (the view).
 */
export const WAITING_LABEL_MAX = 200;
export const WAITING_HREF_MAX = 300;
export const WAITING_COMMAND_MAX = 500;

/** A text cut to `max` characters, with an ellipsis when it was longer. */
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The card with its texts inside the contract's limits. A link that is too long is dropped (a cut link would point somewhere else). */
export function fitWaiting(waiting: AutopilotWaiting): AutopilotWaiting {
  const label = clip(waiting.label, WAITING_LABEL_MAX), command = waiting.command === null ? null : clip(waiting.command, WAITING_COMMAND_MAX);
  const href = waiting.href !== null && waiting.href.length > WAITING_HREF_MAX ? null : waiting.href;
  return label === waiting.label && command === waiting.command && href === waiting.href ? waiting : { ...waiting, label, command, href };
}
