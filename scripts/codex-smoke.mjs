// Codex integration test (CI, every platform): the real Codex CLI, in a real Shoal server, talking to a fake model on
// this computer (no account, nothing sent out). Run with: npm run test:codex
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const PORT = Number(process.env.SMOKE_PORT) || 4798, MODEL_PORT = PORT - 1, ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shoal-codex-")));
const DATA = path.join(ROOT, "data"), HOME = path.join(ROOT, "codex"), WORK = path.join(ROOT, "it's a project"), CLAUDE = path.join(ROOT, "claude");
for (const d of [DATA, HOME, WORK, CLAUDE, path.join(WORK, ".codex")]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(WORK, ".codex", "config.toml"), 'model_verbosity = "low"\n'); // folder settings: makes Codex ask for trust
fs.writeFileSync(path.join(HOME, "config.toml"), `model_provider = "fake"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
[model_providers.fake]
name = "fake"
base_url = "http://127.0.0.1:${MODEL_PORT}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[windows]
sandbox = "unelevated"
`);
fs.writeFileSync(path.join(DATA, "settings.json"), JSON.stringify({ provider: "codex", trustFolders: true, defaultCwd: WORK, tags: [{ id: "abcd1234", name: "Testing", color: "blue" }] }));

// ---------- fake model (Responses API)
let n = 0; const light = [];
const model = http.createServer((q, r) => {
  let b = ""; q.on("data", (d) => (b += d)); q.on("end", async () => {
    if (!q.url.includes("/responses")) return r.writeHead(200, { "content-type": "application/json" }).end('{"data":[],"models":[]}');
    const j = JSON.parse(b), input = j.input || [], id = `r${++n}`, user = JSON.stringify(input.filter((x) => x.role === "user").pop() || "");
    const pending = !input.slice(input.findLastIndex((x) => x.role === "user")).some((x) => String(x.type).endsWith("_output")); // tool not run yet
    const say = (text) => ({ type: "message", id: `m${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
    const js = (input) => ({ type: "custom_tool_call", id: `c${n}`, call_id: `call${n}`, name: "exec", input, status: "completed" });
    const cell = (JSON.stringify(input.at(-1) || "").match(/Script running with cell ID (\w+)/) || [])[1];
    let item = say("All done.");
    if (user.includes("You label a work conversation")) { light.push([j.model, b.length]); item = say("🐠|Fish counter|Testing"); }
    else if (user.includes("You keep track of the weekly TASKS")) { light.push([j.model, b.length]); item = say('{"tache_id":null,"nouvelle_tache":{"titre":"Fish app","emoji":"🐠"},"livrable":"fish counter","terminee":false,"elements":[{"type":"dev","quoi":"fish counter","nb":1,"taille":"M","nouveau":true}],"statut":"Counter ready to test"}'); }
    else if (cell) item = { type: "function_call", id: `f${n}`, call_id: `call${n}`, name: "wait", arguments: JSON.stringify({ cell_id: cell }) }; // slow first sandbox start: wait, like a real model
    else if (user.includes("SLOW")) await wait(4000);
    else if (user.includes("PATCH") && pending) item = js('text(await tools.apply_patch("*** Begin Patch\\n*** Add File: fish.js\\n+const a = 1;\\n+const b = 2;\\n*** End Patch\\n"))');
    else if (user.includes("ASK") && pending) item = js('text(JSON.stringify(await tools.exec_command({cmd:"echo fish", sandbox_permissions:"require_escalated", justification:"test"})))');
    const at = Math.floor(Date.now() / 1000);
    r.writeHead(200, { "content-type": "text/event-stream", "x-codex-primary-used-percent": "12", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(at + 9000),
      "x-codex-secondary-used-percent": "34", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": String(at + 300000) });
    const ev = (type, o) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    ev("response.created", { response: { id } }); ev("response.output_item.added", { output_index: 0, item }); ev("response.output_item.done", { output_index: 0, item });
    ev("response.completed", { response: { id, status: "completed", output: [item], usage: { input_tokens: 95000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 95050 } } });
    r.end();
  });
}).listen(MODEL_PORT, "127.0.0.1");

// ---------- Shoal
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let server, ws, state = {}, out = {}, created = [];
const fail = (msg) => {
  console.error("CODEX SMOKE FAIL:", msg, "\nsessions:", JSON.stringify(state.sessions), "\nenv:", JSON.stringify(state.env));
  for (const [id, t] of Object.entries(out)) console.error(`--- terminal ${id}\n` + t.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[?>=\d;]*[ -/]*[@-~]/g, " ").replace(/ {2,}/g, " ").slice(-1500));
  try { console.error(fs.readFileSync(path.join(HOME, "shoal-app.config.toml"), "utf8").slice(0, 1500)); } catch {}
  try { server.kill(); } catch {} process.exit(1);
};
setTimeout(() => fail("timeout"), 180000).unref();
async function until(what, f, ms = 12000) { for (const end = Date.now() + ms; Date.now() < end; await wait(100)) { const v = f(); if (v) { console.log("ok:", what); return v; } } fail(what); }
async function start() {
  state = {}; out = {}; created = [];
  server = spawn(process.execPath, ["src/server/server.mjs"], { env: { ...process.env, SHOAL_PORT: String(PORT), SHOAL_DATA: DATA, CODEX_HOME: HOME, CLAUDE_CONFIG_DIR: CLAUDE, SHOAL_JUDGE_IDLE_MS: "1000", SHOAL_NO_UPDATE_CHECK: "1" }, stdio: ["ignore", "inherit", "inherit"] });
  for (let i = 0; i < 75; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break; } catch {} await wait(200); }
  const token = fs.readFileSync(path.join(DATA, "token"), "utf8").trim();
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${token}`, { headers: { origin: `http://127.0.0.1:${PORT}` } });
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.t === "state") Object.assign(state, m);
    if (m.t === "created") created.push(m.id);
    if (m.t === "out" || m.t === "replay") {
      out[m.id] = (out[m.id] || "") + m.data;
      if (m.t === "out" && m.data.includes("\x1b[6n")) send({ t: "in", id: m.id, data: "\x1b[1;1R" }); // what xterm.js answers
      if (m.t === "out" && m.data.includes("\x1b[c")) send({ t: "in", id: m.id, data: "\x1b[?62;c" });
    }
  });
  await new Promise((r, j) => { ws.on("open", r); ws.on("error", j); });
  return token;
}
const send = (m) => ws.send(JSON.stringify(m));
const stop = async (token) => { const gone = new Promise((r) => server.on("exit", r)); await fetch(`http://127.0.0.1:${PORT}/quit`, { method: "POST", headers: { "x-shoal-token": token, "content-type": "application/json" }, body: "{}" }); await Promise.race([gone, wait(5000)]); ws.close(); };
const S = (id) => (state.sessions || []).find((s) => s.id === id);
const ready = (id) => until("Codex is up", () => { if (/Trust this folder/.test(out[id] || "")) fail("trust question shown"); return /for shortcuts|Ask Codex/.test(out[id] || ""); }, 30000);
const type = async (id, text) => { await wait(700); send({ t: "in", id, data: text }); await wait(500); send({ t: "in", id, data: "\r" }); };

let token = await start();
await until("Codex found, hooks approved", () => state.env?.codexHooks, 30000);
if (!state.env.light.codex || !state.env.codexModels.length) fail("no small model or model list");
const a = (await until("first conversation", () => state.sessions?.[0])).id;
if (S(a).provider !== "codex") fail("not a Codex conversation");
await ready(a);
await type(a, "PATCH add a fish counter");
await until("status: done", () => S(a).state === "done", 50000); // Codex sets up its sandbox the first time
if (/Trust this folder/.test(out[a])) fail("trust question shown");
await until("file written", () => fs.existsSync(path.join(WORK, "fish.js")), 60000); // a slow first sandbox start outlives the turn
await until("title, emoji and tag", () => S(a).title === "Fish counter" && S(a).emoji === "🐠" && S(a).tag === "abcd1234");
await until("model and context size", () => /^GPT/.test(S(a).model) && S(a).ctx > 0);
await until("limits", () => state.usage?.codex?.seven_day?.used_percentage === 34 && state.usage.codex.five_hour?.used_percentage === 12 && !state.usage.claude);
await until("hours saved and status line", () => state.weeks?.[0]?.tasks?.[0]?.title === "Fish app" && S(a).note === "Counter ready to test");
if (light.some(([m, size]) => !/luna|mini|nano/.test(m) || size > 40000)) fail("small model calls: " + JSON.stringify(light));

send({ t: "new" });
const b = await until("second conversation", () => created[0]);
await ready(b);
await type(b, "ASK run something");
await until("permission request with its command", () => S(b).waitKind === "permission" && S(b).permission.detail === "echo fish");
await wait(process.env.CI ? 3000 : 0); // slow machine
send({ t: "answer", id: b, allow: true });
await until("allowed from the list", () => S(b).state === "done");
await type(b, "SLOW question");
await until("status: working", () => S(b).state === "working");
await wait(1000); send({ t: "in", id: b, data: "\x1b" });
await until("interrupted with Escape", () => S(b).state === "idle");

// restart: the conversations come back in Codex, even when Claude is now the default
send({ t: "settings", patch: { provider: "claude" } }); await wait(300);
await stop(token); token = await start();
await until("both conversations resumed with Codex", () => state.sessions?.length === 2 && state.sessions.every((s) => s.provider === "codex"), 30000);
const c = state.sessions.find((s) => s.title === "Fish counter").id;
await until("previous messages shown", () => /All\s*done/.test((out[c] || "").replace(/\x1b\[[\d;]*[A-Za-z]/g, " ")), 30000);
await type(c, "one more thing");
await until("resumed conversation keeps its title", () => S(c).state === "done" && S(c).title === "Fish counter");
await stop(token); model.close();
console.log("CODEX SMOKE OK", JSON.stringify(light));
process.exit(0);
