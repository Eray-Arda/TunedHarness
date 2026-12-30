import { topologicalOrder } from "./graph.mjs";
import { validateTasks } from "./validate.mjs";
export async function runTasks(tasks, options = {}) {
  const { concurrency = 4, failFast = false } = options ?? {};
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("invalid concurrency");
  if (typeof failFast !== "boolean") throw new RangeError("invalid failFast");
  const byId = new Map(validateTasks(tasks).map((t) => [t.id, t]));
  const order = topologicalOrder(tasks);
  const outcomes = new Map();
  const results = new Map();
  const running = new Map();
  let stopped = false;
  const attempt = async (task) => {
    let error;
    for (let attempts = 1; attempts <= task.retries + 1; attempts++) {
      try {
        const value = await task.run({ id: task.id, results });
        results.set(task.id, value);
        outcomes.set(task.id, { id: task.id, status: "done", attempts, value });
        return;
      } catch (e) { error = e instanceof Error ? e.message : String(e); }
    }
    outcomes.set(task.id, { id: task.id, status: "failed", attempts: task.retries + 1, error });
    if (failFast) stopped = true;
  };
  for (;;) {
    for (const id of order) {
      if (outcomes.has(id) || running.has(id)) continue;
      const task = byId.get(id);
      const states = task.deps.map((d) => outcomes.get(d)?.status);
      if (stopped || states.some((s) => s === "failed" || s === "skipped")) outcomes.set(id, { id, status: "skipped", attempts: 0 });
      else if (running.size < concurrency && states.every((s) => s === "done")) running.set(id, attempt(task).finally(() => running.delete(id)));
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  const list = order.map((id) => outcomes.get(id));
  return { ok: list.every((o) => o.status === "done"), outcomes: list, results };
}
