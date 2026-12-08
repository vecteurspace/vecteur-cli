import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

import { CliError, VecteurClient, configuration } from "./client.js";
import { MODEL_CHOICES } from "./contract.js";
import { credentialsPath } from "./credentials.js";
import { FolderRegistry } from "./folders.js";
import { canonicalJson, human, progress } from "./format.js";
import { resolveRunProject } from "./projects.js";
import { readStore, withStoreLock, writeStore } from "./store.js";
import { LOCAL_DOOR } from "./grammar.js";
import { readPulled } from "./study.js";
import { VENDORS, executingServer, runVendor, shellLine, vendorArgv } from "./vendors.js";
import { OBSERVE_NOTICE, banner, claudeInside, refreshStatus } from "./inside.js";
import { notedSince } from "./observe.js";

/**
 * Where bare `vecteur` starts work (A5 §2.4, rulings 1 and F9a), in this order:
 *   1. an explicit --agent claude|codex, --cloud or --offline;
 *   2. this folder's last door; a folder linked to a cloud Project (pulled, or /link) resumes the cloud;
 *   3. the first `vecteur` on this computer opens the Vecteur cloud agent (they came for Vecteur), saying how their own
 *      agent opens from then on; it is remembered as no folder's door (owner, 5 Dec);
 *   4. the engineer's own Claude Code or Codex with the Vecteur MCP (found without it: the setup is offered in place, one
 *      key, then work continues), under Vecteur's banner and with Vecteur inside it (inside.js);
 *   5. the Vecteur cloud agent, with the browser sign-in when nobody is logged in.
 * Before the person's own agent opens in a folder no cloud Project is linked to, the folder's System is built here, on
 * this computer, for that agent to read (localstate.js, v8.4.1 row 4h), unless --no-state or VECTEUR_NO_STATE=1; only a
 * copy that carries the local door does so (grammar.js LOCAL_DOOR: the test build, not the published package, R12).
 * The engine's page beside the agent, the ve plugin's install and the engine's identity left in v8.2 (row 2e): the engine
 * is the agent's to run. `engineCommand` stays one release, for the sentence a moved engine verb answers.
 * On Windows only the cloud door opens, and --agent says so.
 */
const LOCAL_PLATFORMS = new Set(["linux", "darwin"]);
const note = text => process.stderr.write(`${text}\n`);
const dim = (text, env) => process.stderr.isTTY && env.NO_COLOR === undefined ? `\x1b[2m${text}\x1b[22m` : text;

export function onPath(name, env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try { const file = join(dir, name); accessSync(file, constants.X_OK); if (statSync(file).isFile()) return file; } catch { /* next */ }
  }
  return null;
}

function quiet(argv, { cwd, env }) {
  return new Promise(resolve => execFile(argv[0], argv.slice(1), { cwd, env, timeout: 10_000 },
    (error, stdout) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 127) : 0, stdout })));
}

function spawnWait(argv, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), options);
    child.once("error", error => reject(new CliError("engine_unavailable", `${argv[0]} could not start: ${error.code ?? "spawn failed"}`)));
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** The enabled ve@vecteur plugin's folder, read from the agent's own plugin list. */
function pluginFolder(agent, list, env) {
  if (agent === "claude") {
    const path = list.find(row => row.id === "ve@vecteur" && row.enabled)?.installPath;
    return typeof path === "string" && isAbsolute(path) ? path : null;
  }
  const row = list.installed.find(plugin => plugin.pluginId === "ve@vecteur" && plugin.installed && plugin.enabled);
  if (row?.version && basename(row.version) === row.version && !row.version.startsWith(".")) {
    return join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "plugins/cache/vecteur/ve", row.version);
  }
  return null;
}

async function pluginOf(agent, cwd, env) {
  const { code, stdout } = await quiet([agent, "plugin", "list", "--json"], { cwd, env });
  try { return code === 0 ? pluginFolder(agent, JSON.parse(stdout), env) : null; } catch { return null; }
}

export async function agentState(agent, cwd, env) {
  if (!onPath(agent, env)) return { agent, found: false, mcp: false, version: null };
  const [mcp, version] = await Promise.all([quiet([agent, "mcp", "get", "vecteur"], { cwd, env }), quiet([agent, "--version"], { cwd, env })]);
  return { agent, found: true, mcp: mcp.code === 0, version: (String(version.stdout).match(/\d+\.\d+\.\d+/) ?? [null])[0] };
}

/** The agent's argv for an interactive session, Vecteur inside it (inside.js): Claude Code gets the plugin folder and, unless
 * the user has their own, Vecteur's status line, both for this session only. */
export function insideArgv(agent, command, state, cwd, env) {
  const argv = agentArgv(agent, command, state.mcp ? null : executingServer());
  if (agent !== "claude") return argv;
  const { argv: plugin, settings } = claudeInside(cwd, env, state.version);
  if (settings.statusLine) void refreshStatus(cwd, env).catch(() => {});      // the first paint names the Project
  return [...argv, ...plugin, ...(Object.keys(settings).length ? ["--settings", JSON.stringify(settings)] : [])];
}

const agentOrder = env => env.CODEX_THREAD_ID ? ["codex", "claude"] : ["claude", "codex"];

/** `ve` on PATH, else the engine inside an enabled plugin (run with sh), else null: what a moved engine verb names (one
 * release, v8.2 row 2e). */
export async function engineCommand(cwd, env) {
  const ve = onPath("ve", env);
  if (ve) return [ve];
  for (const row of await Promise.all(agentOrder(env).map(async agent => ({ plugin: onPath(agent, env) && await pluginOf(agent, cwd, env) })))) {
    if (row.plugin && existsSync(join(row.plugin, "bin/ve"))) return ["sh", join(row.plugin, "bin/ve")];
  }
  return null;
}

function currentLogin(env, origin) {
  try { const config = configuration(env, undefined, origin); return { origin: config.origin, token: config.token }; }
  catch { return null; }
}

/** A folder made by `vecteur sync <project>` (its `.vecteur/pulled.json`, here or above), or one bound with /link. */
export function linkedProject(cwd, env) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".vecteur", "pulled.json"))) {
      try { const pulled = readPulled(dir); return { origin: pulled.origin, projectId: pulled.project_id, head: pulled.head }; } catch { /* not a marker */ }
    }
    if (dirname(dir) === dir) break;
  }
  const login = currentLogin(env);
  try {
    const bound = login && FolderRegistry.forCredential({ ...login, env, cwd })?.binding();
    if (bound?.state === "bound") return { origin: login.origin, projectId: bound.projectId };
  } catch { /* an unreadable registry is the session's to report */ }
  return null;
}

// This machine's memory of each folder's last door and of each login's account email, beside the credentials.
const doorsFile = env => join(dirname(credentialsPath(env)), "doors.json");
function doors(env) {
  try {
    const value = readStore(doorsFile(env));
    if (value?.version === 1 && value.folders && value.accounts) return value;
  } catch { /* start over */ }
  return { version: 1, folders: {}, accounts: {} };
}
function remember(env, change) {
  try { withStoreLock(doorsFile(env), () => { const value = doors(env); change(value); writeStore(doorsFile(env), value); }); }
  catch (error) { note(`(not remembered: ${error.message})`); }
}
/** True the first time on this machine that `name` asks (the first `vecteur tabs`), and remembered; false if unsure. */
export function firstTime(env, name) {
  let first = false;
  try {
    withStoreLock(doorsFile(env), () => {
      const value = doors(env);
      if (value.seen?.[name]) return;
      value.seen = { ...value.seen, [name]: Math.floor(Date.now() / 1000) }; writeStore(doorsFile(env), value); first = true;
    });
  } catch { /* an unwritable store: no hint rather than one every time */ }
  return first;
}
export function chooseDoor({ agent, cloud, offline }, { last, linked, agents, first = false }) {
  if (agent) return { door: agent, why: `--agent ${agent}` };
  if (cloud || offline) return { door: "cloud", why: offline ? "--offline" : "--cloud" };
  if (last === "cloud" || agents.some(row => row.agent === last && row.found)) return { door: last, why: "this folder's last door" };
  if (linked) return { door: "cloud", why: `this folder is linked to Project ${linked.projectId}` };
  if (first) return { door: "cloud", why: "your first vecteur on this computer", first: true };
  const own = agents.find(row => row.found && row.mcp) ?? agents.find(row => row.found);
  if (own) return { door: own.agent, why: `your ${VENDORS[own.agent]}` };
  return { door: "cloud", why: "no Claude Code or Codex found" };
}

/** Has this person never opened a door on this machine? No door remembered and no folder's door (an install from before
 * the rule that has used vecteur is not a first run). */
const firstRun = env => { const value = doors(env); return !value.seen?.door && !Object.keys(value.folders).length; };

async function context(command, cwd, env, { first = false } = {}) {
  const local = LOCAL_PLATFORMS.has(process.platform);
  if (command.agent && !local) {
    throw new CliError("door_unavailable", `On ${process.platform} vecteur opens the Vecteur cloud agent; your own agent with the local engine runs on Linux and macOS.`);
  }
  const names = command.agent ? [command.agent] : local && !command.cloud && !command.offline ? agentOrder(env) : [];
  const agents = await Promise.all(names.map(agent => agentState(agent, cwd, env)));
  const linked = linkedProject(cwd, env);
  return { agents, linked, choice: chooseDoor(command, { last: doors(env).folders[cwd], linked, agents, first: first && firstRun(env) }) };
}

/** The agent's own argv: prompt, print, session, model; the Vecteur MCP attached for this run when setup did not add it. */
export function agentArgv(agent, o, server) {
  const attach = server ? vendorArgv(agent, "handoff", server).slice(1) : [];
  const model = o.model ? [agent === "claude" ? "--model" : "-m", o.model] : [];
  if (agent === "claude") {
    return ["claude", ...(o.print ? ["-p", o.prompt, "--output-format", o.format, ...(o.format === "stream-json" ? ["--verbose"] : [])]
      : o.prompt ? [o.prompt] : []), ...(o.continue ? ["-c"] : []), ...(o.resume ? ["-r", ...(o.resume === true ? [] : [o.resume])] : []),
      ...model, ...attach];
  }
  if (o.print && (o.continue || o.resume)) throw new CliError("usage_invalid", "Codex answers once without -c or -r; drop them, or use --agent claude");
  const sub = o.print ? ["exec", ...(o.format === "text" ? [] : ["--json"])]
    : o.continue ? ["resume", "--last"] : o.resume ? ["resume", ...(o.resume === true ? [] : [o.resume])] : [];
  return ["codex", ...sub, ...attach, ...model, ...(o.prompt ? [o.prompt] : [])];
}

/** A [Y/n] question: yes is y, Y or Enter alone; any other key, Ctrl+D or the end of input is no. */
async function confirm(question) {
  const { stdin } = process;
  process.stderr.write(question);
  stdin.setRawMode(true); stdin.resume();
  try {
    const key = await new Promise(resolve => {
      const read = chunk => { stdin.off("data", read); stdin.off("end", read); resolve(chunk?.toString("utf8")[0]); };
      stdin.on("data", read); stdin.on("end", read);
    });
    if (key === "\u0003") throw new CliError("cancelled", "Cancelled; nothing was changed");
    return ["y", "Y", "\r", "\n"].includes(key);
  } finally { stdin.setRawMode(false); stdin.pause(); process.stderr.write("\n"); }
}

/** `vecteur setup claude|codex`: the Vecteur MCP, with the agent's own command, only if missing. */
export async function setup(vendor, { cwd = process.cwd(), env = process.env, state } = {}) {
  if (!Object.hasOwn(VENDORS, vendor)) throw new CliError("usage_invalid", "Choose claude or codex");
  state ??= await agentState(vendor, cwd, env);
  if (!state.found) {
    throw new CliError("vendor_unavailable", `${vendor} is not installed or not on PATH. Install ${VENDORS[vendor]}, sign in with it, then run vecteur setup ${vendor}.`);
  }
  // Said at every setup (B-DOORS fix round 2): the vendor's bypass mode can answer Vecteur's questions for the person.
  const bypass = `Vecteur asks you in ${VENDORS[vendor]} before it creates a project, uploads a file or starts spending from your plan; with ${VENDORS[vendor]}'s permissions bypassed, those questions are only as strong as that mode.`;
  if (state.mcp) { note(`${VENDORS[vendor]} already has the Vecteur MCP.\n${bypass}`); return 0; }
  const argv = vendorArgv(vendor, "setup");
  note(`Adding the Vecteur MCP to ${VENDORS[vendor]} with its own command:\n  ${shellLine(argv)}`);
  const code = await runVendor(argv, env, { cwd });
  if (code !== 0) throw new CliError("setup_failed", `${shellLine(argv)} exited ${code}.`);
  note(`${VENDORS[vendor]} has the Vecteur MCP now. In any folder, vecteur starts it with Vecteur inside.\n${bypass}`);
  return 0;
}

/** Bare `vecteur` on a terminal. */
export async function door(command, { cwd = process.cwd(), env = process.env } = {}) {
  const { agents, linked, choice } = await context(command, cwd, env, { first: !env.VECTEUR_TABS });
  const local = choice.door !== "cloud";
  let state = agents.find(row => row.agent === choice.door);
  // The user's own agent opens under Vecteur's mark (inside.js banner); the cloud says why it opened.
  if (local) note(`${banner(choice.door, { cwd, env, columns: process.stderr.columns || 80, color: !!process.stderr.isTTY && env.NO_COLOR === undefined,
    why: choice.why })}\n`);
  else note(`Vecteur cloud agent · ${choice.why}`);
  // A first run opens Vecteur and says, dim, how the person's own agent opens from now on; it is no folder's door.
  const own = choice.first && (agents.find(row => row.found && row.mcp) ?? agents.find(row => row.found));
  if (own) note(dim(`From now on vecteur opens your ${VENDORS[own.agent]} with Vecteur inside (now: vecteur --agent ${own.agent}) · vecteur tabs shows all of them`, env));
  // The local door (row 4h): this folder's System, built here, for the person's own agent to read. A folder linked to a
  // cloud Project gets its Project's System from `vecteur sync`; a tab of `vecteur tabs` leaves it to the start before it;
  // --no-state (VECTEUR_NO_STATE=1) skips it; the published package carries no local door (LOCAL_DOOR, ruling R12).
  if (LOCAL_DOOR && local && !linked && !env.VECTEUR_TABS && [undefined, "", "0"].includes(env.VECTEUR_NO_STATE)) {
    const { buildHere, builtLine } = await import("./localstate.js");
    note(dim(builtLine(await buildHere(cwd, env)), env));
  }
  if (local && state.found && !state.mcp && await confirm(`${VENDORS[choice.door]} is here without the Vecteur MCP. Add it now? [Y/n] `)) {
    await setup(choice.door, { cwd, env, state });
    state = await agentState(choice.door, cwd, env);
  }
  // A tab of `vecteur tabs` is not a choice of door, nor is the first run's Vecteur.
  if (!env.VECTEUR_TABS) remember(env, value => { if (!choice.first) value.folders[cwd] = choice.door; value.seen = { ...value.seen, door: value.seen?.door ?? Math.floor(Date.now() / 1000) }; });
  if (!local) return cloud(command, env, cwd);
  const argv = insideArgv(choice.door, command, state, cwd, env), since = Math.floor(Date.now() / 1000);
  const code = await runVendor(argv, env, { cwd });
  // The observer's notice, once on this computer, on the screen the agent hands back (Claude Code draws on the alternate
  // screen, so a line printed before it starts is hidden for the whole session), and only when a session of this folder
  // was noted: an agent that did not start (an untrusted folder) noted nothing (inside.js OBSERVE_NOTICE).
  if (notedSince(env, since, cwd) && firstTime(env, "observe")) note(`\n${OBSERVE_NOTICE}`);
  return code;
}

/** `-m` on the cloud door: an offered route id or label, else refused with the list; undefined when not given. */
function cloudModel(command) {
  const model = command.model && MODEL_CHOICES.find(row => !row.hidden && [row.route_id, row.label.toLowerCase()].includes(command.model.toLowerCase()));
  if (command.model && !model) {
    throw new CliError("usage_invalid", `The Vecteur cloud agent's models: ${MODEL_CHOICES.filter(row => !row.hidden).map(row => row.route_id).join(", ")}`);
  }
  return model?.route_id;
}

async function cloud(command, env, cwd) {
  const model = cloudModel(command);
  if (command.resume) throw new CliError("usage_invalid", "-r resumes a Claude Code or Codex session; the Vecteur session continues this folder's Project, and /history lists its Runs");
  const { startTerminal } = await import("./terminal.js");
  await startTerminal({ origin: command.origin, noBrowser: command.noBrowser, plain: command.plain, noColor: command.noColor,
    offline: command.offline, model, prompt: command.prompt, cwd, launch: command.launch,
    signIn: !command.offline && !currentLogin(env, command.origin) });
  return 0;
}

/**
 * `vecteur -p "<prompt>"`: the same door, answered once. The local agent prints; the cloud submits one Run on the `-m`
 * model and waits for its terminal event however long the turn takes (the stream's heartbeat keeps it watched), unless
 * `--timeout <seconds>` bounds the wait.
 */
export async function print(command, { cwd = process.cwd(), env = process.env } = {}) {
  const { agents, linked, choice } = await context(command, cwd, env);
  if (choice.door !== "cloud") {
    if (command.timeout !== undefined) throw new CliError("usage_invalid", "--timeout bounds the Vecteur cloud agent's turn; your own agent keeps its own");
    const state = agents.find(row => row.agent === choice.door);
    return runVendor(agentArgv(choice.door, command, state.mcp ? null : executingServer()), env, { cwd });
  }
  const modelChoice = cloudModel(command);
  const config = configuration(env, undefined, command.origin);
  const client = new VecteurClient({ ...config, streamTimeout: command.timeout === undefined ? null : command.timeout * 1000 });
  const projectId = command.project ?? (linked && linked.origin === config.origin ? linked.projectId : await resolveRunProject(client));
  const onEvent = command.format === "stream-json" ? event => process.stdout.write(`${JSON.stringify(event)}\n`)
    : command.format === "text" ? event => process.stderr.write(progress(event)) : null;
  const run = await client.runSubmit(projectId, command.prompt, onEvent, undefined, undefined, undefined, { modelChoice });
  process.stdout.write(command.format === "text" ? human(run, { projectId, origin: config.origin })
    : command.format === "json" ? canonicalJson(run) : `${JSON.stringify({ type: "result", run })}\n`);
  return 0;
}
