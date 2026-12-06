import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

import { openBrowser } from "./browser.js";
import { CliError, VecteurClient, configuration, shouldOpenBrowser } from "./client.js";
import { MODEL_CHOICES } from "./contract.js";
import { credentialsPath } from "./credentials.js";
import { FolderRegistry } from "./folders.js";
import { canonicalJson, human, progress } from "./format.js";
import { resolveRunProject } from "./projects.js";
import { readStore, withStoreLock, writeStore } from "./store.js";
import { readPulled } from "./study.js";
import { VENDORS, executingServer, runVendor, shellLine, vendorArgv } from "./vendors.js";
import { banner, claudeInside, refreshStatus } from "./inside.js";

/**
 * Where bare `vecteur` starts work (A5 §2.4, rulings 1 and F9a), in this order:
 *   1. an explicit --agent claude|codex, --cloud or --offline;
 *   2. this folder's last door; a folder linked to a cloud Project (pulled, or /link) resumes the cloud;
 *   3. the first `vecteur` on this computer opens the Vecteur cloud agent (they came for Vecteur), saying how their own
 *      agent opens from then on; it is remembered as no folder's door (owner, 5 Dec);
 *   4. the engineer's own Claude Code or Codex with the ve plugin and the Vecteur MCP (found without them: the setup is
 *      offered in place, one key, then work continues), under Vecteur's banner and with Vecteur inside it (inside.js);
 *   5. the Vecteur cloud agent, with the browser sign-in when nobody is logged in.
 * In a project the local door serves the page; nothing of the folder runs before the person checks it on purpose (ruling 25:
 * the engine's background pass reruns only what a check on this computer already ran).
 * The local door needs a POSIX `sh` for the plugin's `bin/ve`: proven on Linux, the same code on macOS (untested);
 * on Windows only the cloud door opens, and --agent says so.
 */
/** Ruling 22: the plugin comes from the engine installed here (`ve install --write`), never from a repository that is not
 * published; VECTEUR_PLUGIN_SOURCE overrides it. Without the engine, two lines say how to get it. */
export const GET_ENGINE = [
  "The ve engine is not installed on this computer, so its plugin cannot be added.",
  "Get it from Vecteur (it is not published yet), install it with uv tool install <its folder>, then run vecteur setup claude (or codex).",
];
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
  if (!onPath(agent, env)) return { agent, found: false, plugin: null, mcp: false, version: null };
  const [plugin, mcp, version] = await Promise.all([pluginOf(agent, cwd, env), quiet([agent, "mcp", "get", "vecteur"], { cwd, env }),
    quiet([agent, "--version"], { cwd, env })]);
  return { agent, found: true, plugin, mcp: mcp.code === 0, version: (String(version.stdout).match(/\d+\.\d+\.\d+/) ?? [null])[0] };
}

/** The agent's argv for an interactive session, Vecteur inside it (inside.js): Claude Code gets the plugin folder and, unless
 * the user has their own, Vecteur's status line, both for this session only. */
export function insideArgv(agent, command, state, cwd, env) {
  const argv = agentArgv(agent, command, state.mcp ? null : executingServer());
  if (agent !== "claude") return argv;
  const { argv: plugin, statusLine } = claudeInside(cwd, env, state.version);
  if (statusLine) void refreshStatus(cwd, env).catch(() => {});      // the first paint names the Project
  return [...argv, ...plugin, ...(statusLine ? ["--settings", JSON.stringify({ statusLine })] : [])];
}

const agentOrder = env => env.CODEX_THREAD_ID ? ["codex", "claude"] : ["claude", "codex"];

/** `ve` on PATH, else the engine inside an enabled plugin (run with sh), else null. */
export async function engineCommand(cwd, env, agents) {
  const ve = onPath("ve", env);
  if (ve) return [ve];
  for (const row of agents ?? await Promise.all(agentOrder(env).map(async agent => ({ plugin: onPath(agent, env) && await pluginOf(agent, cwd, env) })))) {
    if (row.plugin && existsSync(join(row.plugin, "bin/ve"))) return ["sh", join(row.plugin, "bin/ve")];
  }
  return null;
}

// The engine never imports a module from the folder it serves (a study's own json.py must not shadow the standard one).
/** Every engine call: no folder on its python path; its advice names this door's verbs (`vecteur …`, C19). */
export const safe = env => ({ ...env, PYTHONSAFEPATH: "1", VE_CALLER: "vecteur" });
export const NO_ENGINE = "The ve engine is not on PATH and no Claude Code or Codex plugin carries it: run vecteur setup claude (or codex).";

export function studyKind(cwd) {
  if (existsSync(join(cwd, "study.toml"))) return "a study";
  try { if (statSync(join(cwd, ".ve-workspace")).isDirectory()) return "a system workspace"; } catch { /* none */ }
  return nestedStudies(cwd) ? "a project of studies" : null;
}

/** A repository keeping its studies as studies/<name>/ or <name>/ with no mark (the engine's `sources.project`, GUIDE §6). */
export function nestedStudies(dir) {
  const has = d => { try { return readdirSync(d, { withFileTypes: true }).some(e => e.isDirectory() && existsSync(join(d, e.name, "study.toml"))); } catch { return false; } };
  return !existsSync(join(dir, "study.toml")) && (has(dir) || has(join(dir, "studies")));
}

/** The plugin source: VECTEUR_PLUGIN_SOURCE, else the folder the installed engine writes its plugin to; null without one. */
export async function pluginSource(env) {
  if (env.VECTEUR_PLUGIN_SOURCE) return env.VECTEUR_PLUGIN_SOURCE;
  const ve = onPath("ve", env);
  if (!ve) return null;
  const { code, stdout } = await quiet([ve, "install", "--write", "--json"], { cwd: env.HOME || homedir(), env: safe(env) });
  try { return code === 0 ? JSON.parse(stdout).plugin ?? null : null; } catch { return null; }
}

function currentLogin(env, origin) {
  try { const config = configuration(env, undefined, origin); return { origin: config.origin, token: config.token }; }
  catch { return null; }
}

/** A folder made by `vecteur pull` (its `.vecteur/pulled.json`, here or above), or one bound with /link. */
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
const accountKey = login => createHash("sha256").update(JSON.stringify([login.origin, login.token])).digest("hex");
export const rememberEmail = (login, email, env = process.env) => remember(env, value => { value.accounts[accountKey(login)] = email; });

/** One identity (A5 §2.4): in a cloud-linked folder the engine acts as the Vecteur account; elsewhere $VE_USER or git. */
export async function engineEnv(cwd, env, linked = linkedProject(cwd, env)) {
  const login = linked && currentLogin(env, linked.origin);
  if (!login) return env;
  let email = doors(env).accounts[accountKey(login)];
  if (!email) {
    try {
      const config = configuration(env, undefined, login.origin);
      email = (await new VecteurClient({ ...config, timeout: Math.min(config.timeout, 5_000) }).accountMe()).email;
      if (!env.VECTEUR_TOKEN) rememberEmail(login, email, env);   // the CI path writes no store
    } catch { /* offline: the engine keeps its own identity */ }
  }
  return email ? { ...env, VE_USER: email } : env;
}

/** `vecteur <engine verb> …` is `ve <engine verb> …`, argv verbatim; the exit code is the engine's. */
export async function engine(argv, { cwd = process.cwd(), env = process.env } = {}) {
  const ve = await engineCommand(cwd, env);
  if (!ve) throw new CliError("engine_unavailable", NO_ENGINE);
  if (argv[0] === "check" && !argv.some(a => ["--json", "-v", "--verbose", "-h", "--help"].includes(a))) {   // R10: a person's words
    return (await import("./status.js")).checked(ve, argv, { cwd, env: safe(await engineEnv(cwd, env)) });
  }
  return spawnWait([...ve, ...argv], { cwd, env: safe(await engineEnv(cwd, env)), stdio: "inherit" });
}

export function chooseDoor({ agent, cloud, offline }, { last, linked, agents, first = false }) {
  if (agent) return { door: agent, why: `--agent ${agent}` };
  if (cloud || offline) return { door: "cloud", why: offline ? "--offline" : "--cloud" };
  if (last === "cloud" || agents.some(row => row.agent === last && row.found)) return { door: last, why: "this folder's last door" };
  if (linked) return { door: "cloud", why: `this folder is linked to Project ${linked.projectId}` };
  if (first) return { door: "cloud", why: "your first vecteur on this computer", first: true };
  const own = agents.find(row => row.found && row.plugin && row.mcp) ?? agents.find(row => row.found);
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

/** `vecteur setup claude|codex`: the ve plugin and the Vecteur MCP, each with the agent's own command, each only if missing. */
export async function setup(vendor, { cwd = process.cwd(), env = process.env, state } = {}) {
  if (!Object.hasOwn(VENDORS, vendor)) throw new CliError("usage_invalid", "Choose claude or codex");
  state ??= await agentState(vendor, cwd, env);
  if (!state.found) {
    throw new CliError("vendor_unavailable", `${vendor} is not installed or not on PATH. Install ${VENDORS[vendor]}, sign in with it, then run vecteur setup ${vendor}.`);
  }
  const source = state.plugin ? null : await pluginSource(env);
  if (!state.plugin && !source) for (const line of GET_ENGINE) note(line);
  const steps = [
    ...(state.plugin || !source ? [] : vendor === "claude" ? [["claude", "plugin", "install", "ve", "--marketplace", source]]
      : [["codex", "plugin", "marketplace", "add", source], ["codex", "plugin", "add", "ve@vecteur"]]),
    ...(state.mcp ? [] : [vendorArgv(vendor, "setup")]),
  ];
  if (!steps.length) {
    if (state.plugin) note(`${VENDORS[vendor]} already has Vecteur: the ve@vecteur plugin and the vecteur MCP.`);
    return state.plugin ? 0 : 1;
  }
  note(`Adding Vecteur to ${VENDORS[vendor]} with its own commands:`);
  for (const argv of steps) {
    note(`  ${shellLine(argv)}`);
    const code = await runVendor(argv, env, { cwd });
    // A marketplace added earlier refuses a second add; the plugin step after it is the proof.
    if (code !== 0 && argv[2] !== "marketplace") throw new CliError("setup_failed", `${shellLine(argv)} exited ${code}; the steps after it did not run.`);
  }
  if (vendor === "codex") await linkCodexEngine(cwd, env);
  if (!source && !state.plugin) { note(`${VENDORS[vendor]} has the Vecteur MCP; the ve plugin waits for the engine.`); return 1; }
  note(`${VENDORS[vendor]} has Vecteur now. In any folder, vecteur starts it with the ve engine and the Vecteur MCP.`);
  return 0;
}

/** Codex puts no plugin `bin/` on its agent's PATH, so the plugin's `ve` is linked into ~/.local/bin when that folder is on
 * PATH and holds no `ve` yet; otherwise the line to add is printed. Nothing else on the computer is changed. */
export async function linkCodexEngine(cwd, env) {
  if (onPath("ve", env)) return;
  const folder = (await agentState("codex", cwd, env)).plugin, engine = folder && join(folder, "bin", "ve");
  if (!engine || !existsSync(engine)) return;
  const target = join(env.HOME || homedir(), ".local", "bin");
  if (!(env.PATH ?? "").split(delimiter).includes(target) || existsSync(join(target, "ve"))) {
    note(`Codex runs ve from ${engine}: add it to your PATH (for example ln -s ${engine} ${join(target, "ve")}).`);
    return;
  }
  mkdirSync(target, { recursive: true });
  symlinkSync(engine, join(target, "ve"));
  note(`Linked ${join(target, "ve")} -> ${engine} so Codex can run ve.`);
}

async function startView(ve, cwd, env, noBrowser) {
  const view = spawn(ve[0], [...ve.slice(1), "view", "--no-open", "--port", "0"], { cwd, env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const stop = () => { if (view.exitCode === null && view.signalCode === null) view.kill(); };
  process.once("exit", stop);
  let timer;
  try {
    const url = await Promise.race([
      once(createInterface({ input: view.stdout }), "line").then(([line]) => line),
      once(view, "exit").then(() => null), once(view, "error").then(() => null),
      new Promise(resolve => { timer = setTimeout(resolve, 10_000, null); }),
    ]);
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(url ?? "")) throw new Error("no loopback address");
    note(`The page  ${url}`);
    if (shouldOpenBrowser(noBrowser, env)) await openBrowser(url);
    return stop;
  } catch {
    stop(); note("The page did not start; vecteur open opens it later."); return () => {};
  } finally { clearTimeout(timer); }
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
  const own = choice.first && (agents.find(row => row.found && row.plugin && row.mcp) ?? agents.find(row => row.found));
  if (own) note(dim(`From now on vecteur opens your ${VENDORS[own.agent]} with Vecteur inside (now: vecteur --agent ${own.agent}) · vecteur tabs shows all of them`, env));
  if (local && state.found && (!state.plugin || !state.mcp)) {
    const engine = state.plugin || await pluginSource(env);
    if (!engine) for (const line of GET_ENGINE) note(line);              // ruling 22: never a repository that is not published
    const missing = [!state.plugin && engine && "the ve plugin", !state.mcp && "the Vecteur MCP"].filter(Boolean).join(" and ");
    if (missing && await confirm(`${VENDORS[choice.door]} is here without ${missing}. Add them now? [Y/n] `)) {
      await setup(choice.door, { cwd, env, state });
      state = await agentState(choice.door, cwd, env);
    }
  }
  const engineAt = await engineEnv(cwd, env, linked);
  if (engineAt.VE_USER && engineAt.VE_USER !== env.VE_USER) note(`The engine acts as ${engineAt.VE_USER}, your Vecteur account, in this linked folder.`);
  const kind = studyKind(cwd), ve = kind && await engineCommand(cwd, env, local ? [state] : undefined);
  if (kind && !ve) note(NO_ENGINE);                     // no check here: a received folder runs nothing before its reader acts
  // A tab of `vecteur tabs` is not a choice of door, nor is the first run's Vecteur.
  if (!env.VECTEUR_TABS) remember(env, value => { if (!choice.first) value.folders[cwd] = choice.door; value.seen = { ...value.seen, door: value.seen?.door ?? Math.floor(Date.now() / 1000) }; });
  if (!local) return cloud(command, env, cwd);
  const stop = ve ? await startView(ve, cwd, safe(engineAt), command.noBrowser) : () => {};
  const argv = insideArgv(choice.door, command, state, cwd, env);
  try { return await runVendor(argv, engineAt, { cwd }); }
  finally { stop(); }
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
    return runVendor(agentArgv(choice.door, command, state.mcp ? null : executingServer()), await engineEnv(cwd, env, linked), { cwd });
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
