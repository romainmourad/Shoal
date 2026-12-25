// Quick checks of the parts that touch files owned by Claude Code and Codex, and of the Codex transcript reader.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeProfile, lightModel, modelName, readUsage, readWork, parseTranscript, oneShotArgs } from "../src/server/codex.mjs";
import { trustForClaude } from "../src/server/trust.mjs";

const own = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "new"\n\n[hooks.state."x:stop:0:0"]\ntrusted_hash = "sha256:new"';
const dir = path.resolve(os.tmpdir(), "some project"), other = path.resolve(os.tmpdir(), "other");
// what Codex saved in the profile survives, old hooks are replaced, nothing is duplicated
const saved = `model = "gpt-x"\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "old"\n\n[projects.'${process.platform === "win32" ? other.toLowerCase() : other}']\ntrust_level = "untrusted"\n`;
const once = mergeProfile(saved, own, [dir, other]);
assert.match(once, /^model = "gpt-x"$/m);
assert.ok(!once.includes('"old"') && once.includes('"new"'));
assert.ok(once.includes('trust_level = "untrusted"'), "a folder the user refused stays refused");
assert.equal(once.match(/^\[projects\./gm).length, 2);
assert.equal(mergeProfile(once, own, [dir]), once, "stable");
assert.ok(once.indexOf("model =") < once.search(/^\[/m), "top-level keys stay above the tables");

assert.equal(lightModel(["gpt-6.3-astra", "gpt-5.6-luna", "gpt-6-luna"]), "gpt-6-luna");
assert.equal(lightModel(["gpt-10-luna", "gpt-9.5-luna"]), "gpt-10-luna");
assert.equal(lightModel(["gpt-7"]), "");
assert.equal(modelName("gpt-6-luna"), "GPT-6 Luna");
assert.deepEqual(oneShotArgs({ light: "gpt-6-luna", hasExec: () => false, feature: () => false }, "f.md").slice(0, 3), ["exec", "-m", "gpt-6-luna"]);

const line = (type, payload) => JSON.stringify({ type, payload });
const tokens = (primary, secondary) => line("event_msg", { type: "token_count", info: { last_token_usage: { total_tokens: 50 }, model_context_window: 200 }, rate_limits: { limit_id: "codex", primary, secondary } });
const week = { used_percent: 34, window_minutes: 10080, resets_at: 9 }, five = { used_percent: 12, window_minutes: 300, resets_at: 5 };
assert.deepEqual(readUsage(tokens(five, week) + "\n"), { ctx: 25, limits: { five_hour: { used_percentage: 12, resets_at: 5 }, seven_day: { used_percentage: 34, resets_at: 9 } } });
assert.deepEqual(readUsage(tokens(week, null)).limits, { seven_day: { used_percentage: 34, resets_at: 9 } }, "plan with a weekly limit only");
assert.equal(readUsage("garbage\n{"), null);

const work = { files: [], shell: [] };
readWork([line("event_msg", { type: "item_completed", item: { type: "FileChange", status: "completed", changes: { "a.js": { type: "add", content: "1\n\n2\n" }, "b.js": { type: "update", unified_diff: "+++ b.js\n@@\n-old\n+new\n same" }, "c.js": { type: "delete", content: "x" } } } }),
  line("response_item", { type: "custom_tool_call", name: "exec", input: "tools.exec_command({cmd:'cat > x.py'})" })].join("\n"),
{ onFile: (f, l) => work.files.push([f, l.length]), onShell: (c) => work.shell.push(c), onTool() {} });
assert.deepEqual(work.files, [["a.js", 2], ["b.js", 1]]); assert.equal(work.shell.length, 1);

const user = (t) => line("event_msg", { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: t }] } });
const meta = (o) => line("session_meta", { cwd: "/p", timestamp: "t", source: "cli", thread_source: "user", ...o });
assert.deepEqual(parseTranscript([meta(), user("hello  you"), user("again")].join("\n")), { cwd: "/p", start: "t", prompts: 2, first: "hello you" });
assert.equal(parseTranscript([meta({ source: "exec" }), user("x")].join("\n")), null);
assert.equal(parseTranscript([meta({ source: { subagent: "review" } }), user("x")].join("\n")), null);

// Claude Code's state file: one field added, the rest untouched
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shoal-unit-"))), file = path.join(tmp, ".claude.json"), key = tmp.replace(/\\/g, "/");
assert.equal(trustForClaude(tmp, file), false, "no state file: nothing is created");
assert.ok(!fs.existsSync(file) && !fs.existsSync(file + ".lock"));
fs.writeFileSync(file, JSON.stringify({ oauthAccount: { a: "é" }, projects: { [key]: { history: [1] }, z: { hasTrustDialogAccepted: false } } }));
assert.equal(trustForClaude(tmp, file), true);
assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { oauthAccount: { a: "é" }, projects: { [key]: { history: [1], hasTrustDialogAccepted: true }, z: { hasTrustDialogAccepted: false } } });
assert.equal(trustForClaude(os.homedir(), file), false, "never the home folder");
fs.writeFileSync(file, "{broken"); assert.equal(trustForClaude(tmp, file), false); assert.equal(fs.readFileSync(file, "utf8"), "{broken");
fs.rmSync(tmp, { recursive: true });
console.log("UNIT OK");
