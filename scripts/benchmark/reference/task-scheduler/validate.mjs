const isId = (v) => typeof v === "string" && v !== "" && v.trim() === v;
const fail = (m) => { throw new RangeError(m); };
export function validateTasks(tasks) {
  if (!Array.isArray(tasks)) throw new TypeError("tasks must be an array");
  const ids = new Set();
  const out = Array.from(tasks, (task) => {
    if (task === null || typeof task !== "object" || Array.isArray(task)) fail("task must be an object");
    const { id, deps = [], run, retries = 0 } = task;
    if (!isId(id)) fail("invalid id");
    if (ids.has(id)) fail("duplicate id");
    ids.add(id);
    if (!Array.isArray(deps) || !Array.from(deps).every(isId)) fail("invalid deps");
    if (deps.includes(id)) fail("task depends on itself");
    if (typeof run !== "function") fail("run must be a function");
    if (!Number.isInteger(retries) || retries < 0) fail("invalid retries");
    return { id, deps: [...new Set(deps)], run, retries };
  });
  for (const t of out) for (const d of t.deps) if (!ids.has(d)) fail(`unknown dependency ${d}`);
  return out;
}
