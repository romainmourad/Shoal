// Folder trust for Claude Code: the answer to "Do you trust this folder?" is kept in ~/.claude.json
// (projects[<folder>].hasTrustDialogAccepted). Shoal writes that single field, only for its own workspace and,
// if the user turned the option on, for the folders opened from Shoal.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const claudeStateFile = () => path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");
export function trustForClaude(dir, file = claudeStateFile()) {
  // never the home folder: trusting it would extend to everything inside
  const real = (() => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } })();
  const same = (a, b) => path.relative(a, b) === "";
  if (same(real, os.homedir()) || same(real, path.parse(real).root)) return false;
  const lock = file + ".lock"; let locked = false, tmp = "";
  try {
    const target = fs.realpathSync(file); // missing: Claude Code never ran, it will ask by itself
    const keys = [...new Set([path.resolve(dir), real])].map((p) => p.replace(/\\/g, "/"));
    const done = (j) => keys.every((k) => j.projects?.[k]?.hasTrustDialogAccepted === true);
    if (done(JSON.parse(fs.readFileSync(target, "utf8")))) return true;
    // same lock as Claude Code itself; busy: leave the file alone, the question is simply asked
    for (let i = 0; i < 20 && !locked; i++) {
      try { fs.mkdirSync(lock); locked = true; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
    }
    if (!locked) return false;
    const j = JSON.parse(fs.readFileSync(target, "utf8"));
    if (!j || typeof j !== "object" || Array.isArray(j)) return false;
    j.projects ||= {};
    for (const k of keys) j.projects[k] = { ...j.projects[k], hasTrustDialogAccepted: true };
    tmp = `${target}.shoal-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), { mode: fs.statSync(target).mode & 0o777 });
    fs.renameSync(tmp, target); tmp = "";
    return true;
  } catch { return false; }
  finally {
    if (tmp) try { fs.unlinkSync(tmp); } catch {}
    if (locked) try { fs.rmdirSync(lock); } catch {}
  }
}
