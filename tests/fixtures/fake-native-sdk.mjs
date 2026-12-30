import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.DSH_HOME;
const statePath = join(home, "fake-session.json");
let state = { sessionId: "", seq: 0, turn: 0 };
let timer;
let running = false;
let idleFirst = false;
let interruptFails = false;
let workspace = "";
// The real runtime loads `.env` from the folder it is started in, so tests can see which folder that is.
if (process.env.FAKE_SDK_CWD_FILE) writeFileSync(process.env.FAKE_SDK_CWD_FILE, process.cwd());
const send = (method, params) => console.log(JSON.stringify({ jsonrpc: "2.0", method, params }));
const response = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
const event = (type, data) => {
  state.seq++;
  writeFileSync(statePath, JSON.stringify(state));
  send("session.event", { sessionId: state.sessionId, event: { type, seq: state.seq, time: Date.now(), data } });
};
const status = status => send("session.status", { sessionId: state.sessionId, status });
function finish(reason, text) {
  clearTimeout(timer);
  if (!running) return;
  running = false;
  if (text) event("assistant/message", { turn: state.turn, step: 1, message: { content: [{ type: "text", text }] }, usage: { inputTokens: 11, outputTokens: 4, cacheReadTokens: 2 } });
  if (idleFirst) {
    // Simulate the runtime reporting idle before the settled turn/end event.
    status("idle");
    setTimeout(() => event("turn/end", { turn: state.turn, reason: { kind: reason } }), 15);
    return;
  }
  event("turn/end", { turn: state.turn, reason: { kind: reason } });
  status("idle");
}
process.on("message", frame => {
  if (frame.method === "ready") {
    const tools = ["read_file", "bash", "write_file", "edit_file"].map(name => "mcp__tuned_workspace__" + name);
    process.send({ type: "tuned-control-result", id: frame.id, ok: true, tools });
  } else if (frame.method === "interrupt" && interruptFails) {
    process.send({ type: "tuned-control-result", id: frame.id, ok: false, error: "interrupt rejected for test" });
  } else {
    if (frame.method === "interrupt") finish("aborted", "");
    process.send({ type: "tuned-control-result", id: frame.id, ok: true });
  }
});
createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line);
  const p = frame.params;
  if (frame.method === "initialize") {
    workspace = p.cwd;
    response(frame.id, { serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.0.1" } });
  }
  else if (frame.method === "session/resume") {
    state = JSON.parse(readFileSync(statePath, "utf8"));
    if (p.sessionId !== state.sessionId) throw Error("wrong session");
    response(frame.id, {});
  } else if (frame.method === "session/prompt") {
    state.sessionId = p.sessionId; state.turn++;
    const text = p.contentBlocks[0].text;
    idleFirst = text.includes("idle-first");
    interruptFails = text.includes("interrupt-error");
    const id = "message-" + state.turn;
    running = true;
    status("running");
    event("turn/start", { turn: state.turn });
    event("agent/inbox/spliced", { inserted: [{ id }], target: "next-turn" });
    response(frame.id, { messageId: id });
    event("user/message", { id, source: { kind: "user" }, content: p.contentBlocks });
    event("step/start", { turn: state.turn, step: 1 });
    if (text.includes("write-test")) writeFileSync(join(workspace, "native.txt"), "native\n");
    const delay = text.includes("slow-test") ? 120000 : interruptFails ? 500 : 25;
    timer = setTimeout(() => finish("completed", "native answer: " + text), delay);
  } else if (frame.method === "shutdown") {
    finish("aborted", "");
    response(frame.id, {});
    setImmediate(() => process.exit(0));
  }
});
