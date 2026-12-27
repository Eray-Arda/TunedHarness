import { validateTasks } from "./validate.mjs";
export function topologicalOrder(tasks) {
  let left = validateTasks(tasks);
  const done = new Set();
  while (left.length > 0) {
    const ready = left.filter((t) => t.deps.every((d) => done.has(d))).map((t) => t.id).sort();
    if (ready.length === 0) throw new RangeError("dependency cycle");
    done.add(ready[0]);
    left = left.filter((t) => t.id !== ready[0]);
  }
  return [...done];
}
