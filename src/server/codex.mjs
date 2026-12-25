// OpenAI Codex CLI support: everything that differs from Claude Code lives here.
//
// - Hooks and folder trust go in a Shoal-only profile, $CODEX_HOME/shoal-app.config.toml, used with `codex -p shoal-app`.
//   The user's own config.toml is never modified, and a plain `codex` in a terminal does not see the profile.
// - Codex only runs hooks that were approved, by hash. Shoal asks Codex itself (app-server, hooks/list) for the hash of
//   its own hooks and approves exactly those: hooks coming from a project still need the user's review.
// - Context size and limits come from the transcript (token_count events): Codex has no status line command.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";

const WIN = process.platform === "win32";
export const PROFILE = "shoal-app";
const PROFILE_FILE = `${PROFILE}.config.toml`;
export const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

// ---------- starting the CLI without a shell
// npm installs a .cmd launcher on Windows, which Node cannot start directly: run the script it points to
export function launcher(bin) {
  if (!WIN || !/\.cmd$/i.test(bin)) return { file: bin, pre: [], env: {} };
  let js = "";
  try { js = (fs.readFileSync(bin, "utf8").match(/%(?:~dp0|dp0%)\\([^"%]+\.js)"/i) || [])[1] || ""; } catch {}
  const p = js && path.join(path.dirname(bin), js);
  if (p && fs.existsSync(p)) return { file: process.execPath, pre: [p], env: { ELECTRON_RUN_AS_NODE: "1" } };
  return { file: bin, pre: [], env: {} };
}
// a launcher starts the real program as a child: on Windows, stop the whole tree
export function killTree(p) {
  if (WIN && p.pid) execFile("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true }, () => {}); else p.kill();
}
function run(bin, args, env, timeout = 15000) {
  return new Promise((resolve) => {
    const l = launcher(bin);
    execFile(l.file, [...l.pre, ...args], { timeout, windowsHide: true, maxBuffer: 32e6, env: { ...env, ...l.env } }, (e, out = "", err = "") => resolve({ ok: !e, out: String(out), err: String(err) }));
  });
}

// ---------- what this version of Codex can do
export async function inspect(bin, env) {
  const [help, exec, feats, cat, login] = await Promise.all([run(bin, ["--help"], env), run(bin, ["exec", "--help"], env), run(bin, ["features", "list"], env),
    run(bin, ["debug", "models"], env), run(bin, ["login", "status"], env)]);
  let models = [];
  try { models = JSON.parse(cat.out).models.filter((m) => m.visibility === "list" && /^[a-z0-9.\-]+$/i.test(m.slug)).map((m) => m.slug); } catch {}
  return {
    profiles: help.out.includes("<name>.config.toml"), // older versions have another kind of --profile
    has: (flag) => help.out.includes(flag), hasExec: (flag) => exec.out.includes(flag),
    feature: (f) => new RegExp(`^${f}\\s`, "m").test(feats.out),
    models, light: lightModel(models), signedIn: login.ok,
  };
}
// the small, fast model used for titles and estimates (the counterpart of Haiku): the newest "luna", else "mini" / "nano"
export function lightModel(models) {
  const ver = (m) => (m.match(/\d+(?:\.\d+)?/) || ["0"])[0].split(".").map(Number);
  for (const re of [/-luna$/, /-mini$/, /-nano$/]) {
    const c = models.filter((m) => re.test(m)).sort((a, b) => { const [x, y = 0] = ver(a), [u, v = 0] = ver(b); return u - x || v - y; });
    if (c.length) return c[0];
  }
  return "";
}
export function modelName(slug) { // gpt-6-luna -> GPT-6 Luna
  return String(slug || "").replace(/^gpt-/i, "GPT-").replace(/-([a-z])/g, (_, c) => " " + c.toUpperCase());
}

// ---------- the Shoal profile
const EVENTS = { SessionStart: "start", UserPromptSubmit: "prompt", PermissionRequest: "permission", PostToolUse: "tool", Stop: "stop", Interrupt: "interrupt" };
const tstr = (s) => JSON.stringify(String(s)); // a JSON string is a valid TOML basic string
function hooksToml(python, pyArgs, script) {
  // Codex runs hooks with PowerShell on Windows, with the user's shell elsewhere
  const q = WIN ? (p) => `"${p.replace(/\\/g, "/").replace(/[`$]/g, "`$&")}"` : (p) => `'${p.replace(/'/g, "'\\''")}'`;
  const cmd = `${WIN ? "& " : ""}${q(python)}${pyArgs.map((a) => " " + a).join("")} -S ${q(script)}`;
  return Object.entries(EVENTS).map(([ev, name]) =>
    `[[hooks.${ev}]]\n[[hooks.${ev}.hooks]]\ntype = "command"\ncommand = ${tstr(`${cmd} ${name}`)}\ntimeout = ${ev === "Interrupt" ? 3 : 5}\n`).join("\n");
}
// asks Codex for the hash of these hooks, from a scratch home that only contains them
function hookHashes(bin, toml, scratch, env) {
  return new Promise((resolve) => {
    let p, buf = "", asked = false, over = false;
    const end = (v) => { if (over) return; over = true; clearTimeout(timer); try { p.stdin.end(); killTree(p); } catch {} resolve(v); };
    const timer = setTimeout(() => end([]), 20000);
    try {
      fs.mkdirSync(scratch, { recursive: true });
      fs.writeFileSync(path.join(scratch, "config.toml"), toml);
      const l = launcher(bin);
      p = spawn(l.file, [...l.pre, "app-server"], { cwd: scratch, env: { ...env, ...l.env, CODEX_HOME: scratch }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch { return end([]); }
    const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
    p.on("error", () => end([])); p.on("close", () => end([])); p.stdin.on("error", () => {});
    p.stdout.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n"); buf = lines.pop();
      for (const line of lines) {
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.id === 1 && !asked) { asked = true; send({ method: "initialized" }); send({ id: 2, method: "hooks/list", params: { cwds: [scratch] } }); }
        else if (j.id === 2) {
          const hooks = (j.result?.data || []).flatMap((x) => x.hooks || []).filter((h) => h.source === "user" && h.currentHash);
          return end(hooks.map((h) => ({ suffix: h.key.slice(h.sourcePath.length), hash: h.currentHash })));
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "shoal", version: "1" } } });
  });
}

const NOTE = "# Written by Shoal (hooks and folder trust of the conversations it starts). Safe to delete.";
let ownBlock = ""; // hooks + their approval, computed once per launch
export async function prepareProfile({ bin, python, pyArgs, script, scratch, env }) {
  let block = "";
  if (python) {
    const toml = hooksToml(python, pyArgs || [], script);
    const hashes = await hookHashes(bin, toml, scratch, env);
    if (hashes.length === Object.keys(EVENTS).length) {
      const home = codexHome(), files = new Set([path.join(home, PROFILE_FILE)]);
      try { fs.mkdirSync(home, { recursive: true }); files.add(path.join(fs.realpathSync.native(home), PROFILE_FILE)); } catch {} // native: also expands Windows short names (RUNNER~1)
      block = toml + "\n" + [...files].flatMap((f) => hashes.map((h) => `[hooks.state.${tstr(f + h.suffix)}]\ntrusted_hash = ${tstr(h.hash)}\n`)).join("\n");
    }
  }
  ownBlock = block; // only now: a conversation opened during a new check keeps the previous hooks
  writeProfile();
  return !!ownBlock;
}
// Codex saves its own choices in this file too (model picked with /model, folders the user trusted):
// only Shoal's hooks are replaced, the rest is kept.
export function writeProfile(trust = []) {
  const file = path.join(codexHome(), PROFILE_FILE);
  let old = ""; try { old = fs.readFileSync(file, "utf8"); } catch {}
  const real = trust.map((d) => { try { return fs.realpathSync.native(d); } catch { return d; } }); // Codex looks up the real path
  const next = mergeProfile(old, ownBlock, [...trust, ...real]);
  if (next === old) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, next, { mode: 0o600 }); fs.renameSync(tmp, file);
  } catch (e) { console.error("Shoal: cannot write the Codex profile:", e.message); }
}
const projectKey = (p) => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p)); // the form Codex uses itself
export function mergeProfile(old, own, trust = []) {
  const chunks = old.replace(/\r\n/g, "\n").split(/^(?=\s*\[)/m).filter((c) => !/^\s*\[\[?\s*hooks\b/.test(c));
  const kept = chunks.join("").split("\n").filter((l) => l !== NOTE).join("\n").trim();
  const has = (dir) => [tstr(projectKey(dir)), `'${projectKey(dir)}'`].some((k) => (WIN ? kept.toLowerCase() : kept).includes(`[projects.${k}]`));
  const dirs = [...new Set(trust.map(projectKey))].filter((d) => !has(d));
  return [NOTE, kept, dirs.map((d) => `[projects.${tstr(d)}]\ntrust_level = "trusted"`).join("\n\n"), own.trim()].filter(Boolean).join("\n\n") + "\n";
}

// ---------- command lines
export function sessionArgs(info, { model, resume }) {
  return [...(info?.profiles ? ["-p", PROFILE] : []),
    // without the shared background server, hooks run with the environment of their own conversation
    ...(info?.has("--no-daemon") ? ["--no-daemon"] : []),
    ...(model ? ["-m", model] : []), ...(resume ? ["resume", resume] : [])];
}
// one-shot call with no tools, no project files, nothing saved
export function oneShotArgs(info, instructions) {
  const flag = (f, ...v) => (info.hasExec(f) ? [f, ...v] : []);
  const off = ["shell_tool", "apps", "hooks", "plugins", "view_image", "image_generation"].filter(info.feature).flatMap((f) => ["--disable", f]);
  let custom = false; // a custom provider only exists in the user's config: keep reading it then
  try { custom = /^\s*(model_provider|openai_base_url|chatgpt_base_url|cli_auth_credentials_store)\s*=/m.test(fs.readFileSync(path.join(codexHome(), "config.toml"), "utf8")); } catch {}
  const conf = { model_instructions_file: instructions.replace(/\\/g, "/"), project_doc_max_bytes: 0, include_permissions_instructions: false, include_environment_context: false, "skills.include_instructions": false, web_search: "disabled",
    ...(info.hasExec("--effort") ? {} : { model_reasoning_effort: "low" }) };
  return ["exec", ...(info.light ? ["-m", info.light] : []), ...flag("--effort", "low"), ...flag("--ephemeral"), ...flag("--skip-git-repo-check"),
    ...flag("--sandbox", "read-only"), ...flag("--ignore-rules"), ...flag("--no-subagents"), ...(custom ? [] : flag("--ignore-user-config")), ...off,
    ...Object.entries(conf).flatMap(([k, v]) => ["-c", `${k}=${v}`]), "-"];
}

// ---------- transcripts ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-<date>-<id>.jsonl)
// last known context size and limits, in the shape Claude Code's status line uses
export function readUsage(text) {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    let p; try { p = JSON.parse(lines[i]).payload; } catch { continue; }
    if (p?.type !== "token_count") continue;
    const out = { ctx: null, limits: null }, size = p.info?.model_context_window, last = p.info?.last_token_usage?.total_tokens;
    if (size && last != null) out.ctx = Math.min(100, Math.round(last / size * 100));
    const rl = p.rate_limits;
    if (rl && (!rl.limit_id || rl.limit_id === "codex")) {
      for (const w of [rl.primary, rl.secondary]) {
        if (!w || w.used_percent == null) continue;
        // which window is "primary" depends on the plan: its length tells
        const v = { used_percentage: w.used_percent, resets_at: w.resets_at || 0 };
        if (w.window_minutes >= 5 * 1440 && w.window_minutes <= 8 * 1440) (out.limits ||= {}).seven_day = v;
        else if (w.window_minutes <= 720) (out.limits ||= {}).five_hour = v;
      }
    }
    return out;
  }
  return null;
}
// what was written during a turn: calls back with (file, added lines) and (shell or tool call)
export function readWork(text, { onFile, onShell, onTool }) {
  for (const l of text.split("\n")) {
    if (!/"FileChange"|"McpToolCall"|_call"/.test(l)) continue;
    let p; try { p = JSON.parse(l).payload; } catch { continue; }
    const it = p?.type === "item_completed" ? p.item : null;
    if (it?.type === "FileChange" && it.status !== "failed" && it.status !== "declined") {
      for (const [file, c] of Object.entries(it.changes || {})) {
        const lines = c.type === "add" ? String(c.content || "").split("\n")
          : String(c.unified_diff || "").split("\n").filter((x) => x.startsWith("+") && !x.startsWith("+++")).map((x) => x.slice(1));
        if (c.type !== "delete") onFile(file, lines.filter((x) => x.trim()));
      }
    } else if (it?.type === "McpToolCall") onTool(`${it.server || ""}__${it.tool || ""}`, it.arguments || {});
    else if (p?.type === "custom_tool_call" || p?.type === "function_call") {
      const input = String(p.input || p.arguments || "");
      if (!/apply_patch/.test(input) && p.name !== "apply_patch") onShell(input);
    }
  }
}

// conversations made with Codex outside Shoal (same shape as the Claude Code import)
export async function* listTranscripts(since, horizon) {
  const root = path.join(codexHome(), "sessions");
  const ls = async (d) => { try { return await fs.promises.readdir(d); } catch { return []; } };
  for (const y of await ls(root)) for (const m of await ls(path.join(root, y))) for (const d of await ls(path.join(root, y, m))) for (const f of await ls(path.join(root, y, m, d))) {
    const sid = (f.match(/^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/) || [])[1];
    if (!sid) continue;
    const p = path.join(root, y, m, d, f);
    try { const st = await fs.promises.stat(p); if (st.mtimeMs >= horizon && st.mtimeMs > since) yield { p, sid, st }; } catch {}
  }
}
export function threadNames() {
  const names = new Map();
  try { for (const l of fs.readFileSync(path.join(codexHome(), "session_index.jsonl"), "utf8").split("\n")) { try { const j = JSON.parse(l); if (j.id && j.thread_name) names.set(j.id, j.thread_name); } catch {} } } catch {}
  return names;
}
export function parseTranscript(text) {
  const a = [], b = []; let meta = null;
  for (const l of text.split("\n")) {
    if (!meta && l.includes('"session_meta"')) { try { meta = JSON.parse(l).payload; } catch {} continue; }
    if (!l.includes('"UserMessage"') && !l.includes('"user_message"')) continue;
    let p; try { p = JSON.parse(l).payload; } catch { continue; }
    if (p?.type === "item_completed" && p.item?.type === "UserMessage") a.push((p.item.content || []).map((c) => c.text || "").join(" "));
    else if (p?.type === "user_message") b.push(String(p.message || "")); // older versions
  }
  // only the user's own conversations: neither `codex exec` runs nor sub-agents
  if (!meta || !["cli", "vscode"].includes(meta.source) || (meta.thread_source && meta.thread_source !== "user")) return null;
  const msgs = (a.length ? a : b).map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean);
  return { cwd: meta.cwd || "", start: meta.timestamp || "", prompts: msgs.length, first: msgs[0] || "" };
}
