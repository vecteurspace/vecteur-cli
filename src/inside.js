import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { VecteurClient, configuration } from "./client.js";
import { linkedProject } from "./door.js";
import { shellQuote } from "./format.js";
import { observeOff, prune } from "./observe.js";
import { projectName, readStatus, writeStatus } from "./statusline.js";
import { DEFAULT_THEME, besideMark, style } from "./tui/view.js";
import { VENDORS } from "./vendors.js";

/**
 * Vecteur inside the user's own agent (owner, 5 Dec: "how lean and simple could it be"): no new interaction model. The
 * session bare `vecteur` (or a `vecteur tabs` tab) opens gets, for that session only and through the agent's own flags,
 * a plugin folder named vecteur with /vecteur:ask, /vecteur:choices and /vecteur:link (`--plugin-dir`; Claude Code
 * 2.1.337 shows a plugin's commands under its name) and Vecteur's status line (`--settings`).
 * No settings file of the user is ever written; a statusLine the user already set is kept and Vecteur adds none.
 * Codex 0.174 has neither a per-session command folder nor a status-line command and does not list MCP prompts as
 * commands, so in Codex Vecteur is its MCP tools alone (asked in words).
 */
export const PLUGIN_DIR = fileURLToPath(new URL("../plugin", import.meta.url));
const STATUS_ENTRY = fileURLToPath(new URL("./statusline.js", import.meta.url));
const OBSERVE_ENTRY = fileURLToPath(new URL("./observe.js", import.meta.url));
/** Claude Code versions with --plugin-dir, --settings and statusLine.refreshInterval (2.1.337 is the one probed). */
const CAPABLE = /^2\.(?:[1-9]|\d{2,})\.\d+/;
/** Claude Code versions whose session hooks were seen to merge with the user's own: 2.1.337, in print mode (the observer's
 * design, OBSERVER-TERMINAL/hook-merge-evidence/) and in three interactive sessions, `-c` and a `vecteur tabs` tab among
 * them (runtime/v8/V81/B-OBS/recording/). */
const OBSERVED = /^2\.1\.\d+/;

/** Said once on this computer, after the first observed session, on the terminal the agent hands back (door.js, tabs.js):
 * a full-screen agent hides whatever is printed before it starts, so doors.json `seen.observe` is set only when this is
 * printed where it stays. Nothing is sent in this version, so it promises no send. */
export const OBSERVE_NOTICE = "Vecteur noted which session this was and in which folder. It keeps such notes 30 days and copies nothing. "
  + "vecteur observe lists them; vecteur observe off stops this.";

/** What Vecteur adds to the session, in one line (the banner's last row). /vecteur:choices is not advertised: the choices
 * card is off in v8.0 and the account carries no signal that a server makes it (ACC80 T2); the command answers so. */
export const FIRST_CONTACT = {
  claude: "/vecteur:ask asks the cloud agent · vecteur tabs for several agents",
  codex: "ask Codex to use Vecteur: its MCP tools reach the cloud agent · vecteur tabs for several agents",
};

/** The folder's Project as the status line last read it, else its id, else "no project" (no network at a start). */
function projectLabel(cwd, env) {
  const linked = linkedProject(cwd, env), cached = readStatus(cwd, env);
  if (!linked) return "no project";
  const name = cached?.projectId === linked.projectId ? projectName(cached.project) : "";
  return `Project ${name || projectName(linked.projectId)}`;
}

/**
 * The first rows when vecteur opens the user's own agent (owner, 5 Dec: "Vecteur logo | Claude/Codex agent integrated
 * logo"): Vecteur's mark, the cloud terminal's own (view.js), beside `Vecteur × <agent> v<version>`, the folder's Project
 * and what Vecteur adds. The agent then draws its own banner under it. Claude Code 2.1.337 draws inline, so the two stack;
 * Codex 0.174 draws on the alternate screen, so there it is covered while Codex runs (vecteur tabs keeps
 * `Vecteur × Codex` in its header).
 */
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export function banner(agent, { cwd, env = process.env, version = VERSION, columns = 80, color = true, why = "" }) {
  const theme = color ? DEFAULT_THEME : null, width = Math.max(40, columns) - 12;
  const quiet = text => style(text, theme?.secondary, theme);
  const fold = text => text.split(" · ").reduce((rows, part) => {
    if (rows.length && rows.at(-1).length + 3 + part.length <= width) rows[rows.length - 1] += ` · ${part}`;
    else rows.push(part);
    return rows;
  }, []);
  return besideMark([`${style("Vecteur", theme?.strong, theme)} × ${VENDORS[agent]}${version ? quiet(` v${version}`) : ""}`,
    quiet([projectLabel(cwd, env), why].filter(Boolean).join(" · ")), ...fold(FIRST_CONTACT[agent]).map(quiet)], color ? theme : false)
    .join("\n");
}

/** The first settings file that already sets a statusLine (Claude Code's own sources), else null. */
export function ownStatusLine(cwd, env = process.env) {
  const files = [join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "settings.json"),
    join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json"),
    process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json" : "/etc/claude-code/managed-settings.json"];
  for (const file of files) {
    try { if (JSON.parse(readFileSync(file, "utf8"))?.statusLine) return file; } catch { /* absent or not JSON: not a statusLine */ }
  }
  return null;
}

/** The statusLine setting Vecteur passes, or null when the user has their own. */
export function statusSetting(cwd, env = process.env) {
  if (ownStatusLine(cwd, env)) return null;
  return { type: "command", command: `${shellQuote(process.execPath)} ${shellQuote(realpathSync(STATUS_ENTRY))}`, padding: 0, refreshInterval: 30 };
}

/** The observer's two session hooks (observe.js), or null when observation is off or the version untested. Claude Code
 * merges them with the user's own hooks; nothing runs per turn or per tool call. */
export function observeHooks(env, version) {
  if (!OBSERVED.test(version ?? "") || observeOff(env)) return null;
  const hook = [{ hooks: [{ type: "command", command: `${shellQuote(process.execPath)} ${shellQuote(realpathSync(OBSERVE_ENTRY))}`, timeout: 5 }] }];
  return { SessionStart: hook, SessionEnd: hook };
}

/** What Vecteur adds to a Claude Code session: the plugin folder, the status line unless the user has one, and the
 * observer's hooks. Older or unknown versions get nothing (an unknown flag would stop the agent from starting). The
 * `settings` go in the session's one --settings (bare vecteur passes them as JSON, vecteur tabs in its own file). */
export function claudeInside(cwd, env, version) {
  // Every Claude Code start prunes the observer's notes (30 days, or a transcript gone), whether it observes or not: the
  // hook only appends, and no daemon runs. A failure leaves the notes to the next start or to `vecteur observe`.
  try { prune(env); } catch { /* kept until the next start */ }
  if (!CAPABLE.test(version ?? "")) return { argv: [], settings: {} };
  const statusLine = statusSetting(cwd, env), hooks = observeHooks(env, version);
  return { argv: ["--plugin-dir", PLUGIN_DIR], settings: { ...(statusLine ? { statusLine } : {}), ...(hooks ? { hooks } : {}) } };
}

/** `vecteur statusline --refresh`: the folder's state, read once in the background (statusline.js shows it). */
export async function refreshStatus(cwd = process.cwd(), env = process.env) {
  const prior = readStatus(cwd, env), linked = linkedProject(cwd, env);
  let cloud = "signin", project = null, config = null;
  try { config = configuration(env); } catch { /* not signed in */ }
  if (config) {
    const client = new VecteurClient({ ...config, timeout: Math.min(config.timeout, 4_000) });
    try { await client.accountMe(); cloud = "ready"; }
    catch (error) { cloud = /^(pat_|token_|login_)/.test(error.code ?? "") ? "signin" : "offline"; }
    if (cloud === "ready" && linked && linked.origin === config.origin) {
      try { project = projectName((await client.projectGet(linked.projectId)).name) || null; } catch { /* named below */ }
    }
  }
  if (linked && !project) project = prior?.projectId === linked.projectId && prior?.project ? prior.project : linked.projectId;
  writeStatus(cwd, { at: Date.now(), cloud, project, projectId: linked?.projectId ?? null }, env);
}
