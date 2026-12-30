import { CODER_TASKS } from "./coder.mjs";
import { EXPLORER_TASKS } from "./explorer.mjs";
import { REVIEWER_TASKS } from "./reviewer.mjs";
import { DUTY_TASKS } from "./duties.mjs";
import { CONTEXT_TASKS } from "./stress.mjs";
import { ROLE_TASKS } from "./roles.mjs";

export const MAIN_TASKS = [...CODER_TASKS, ...EXPLORER_TASKS, ...REVIEWER_TASKS];
export { CONTEXT_TASKS, DUTY_TASKS, ROLE_TASKS };
export function taskById(id) {
  const task = [...MAIN_TASKS, ...DUTY_TASKS, ...CONTEXT_TASKS, ...ROLE_TASKS].find((t) => t.id === id);
  if (!task) throw new Error(`unknown task '${id}'`);
  return task;
}
