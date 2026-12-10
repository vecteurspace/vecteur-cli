import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CliError, isRequestKey, isStateHash } from "./client.js";

/** Whether this copy carries the local door (row 4h, localstate.js): the test build does, the published package does
 * not until the owner's GO (ruling R12; scripts/pack-door.mjs makes the test build). Without it bare `vecteur` and its
 * help are 0.18.7's. */
const doorModule = new URL("./localstate.js", import.meta.url);
export const LOCAL_DOOR = doorModule.protocol === "file:" && existsSync(fileURLToPath(doorModule));   // a bundler's URL: none

/**
 * The one door's grammar (A5 §2.4). Bare `vecteur` and a positional prompt start work here; `-p` answers once (print).
 * The engine's verbs, the older aliases, `status`, the folder lists and every send of a folder left in v8.2 (row 2e):
 * for one release each is answered `verb_moved` with what still works (`MOVED`, main resolves the engine's place).
 * `-p` used the old way, as `--project`, is refused and never guessed (F20).
 */
export const HELP = `Vecteur: space engineering you can check, keep and share.

Usage: vecteur [options] [prompt]   start working here: your agent, or Vecteur's
       vecteur -p "<prompt>"         answer once and exit (scripts)

  sync <project> [dir]   take a Vecteur Cloud project into a new folder
  login | logout   sign in with your browser, or sign out

Options
  -p, --print          answer once; --output-format text|json|stream-json,
                       --json, --timeout <seconds>
  -c, --continue       continue this folder's last session;  -r, --resume [id]
  -m, --model <model>  -C <dir>  --agent claude|codex  --cloud
${LOCAL_DOOR ? `  --no-state           a start here writes SYSTEM-STATE.md, system-state/ and .vecteur/system.json
                       for your agent; this skips it (also VECTEUR_NO_STATE=1)
` : ""}  -h, --help           -V, --version

More: vecteur tabs · setup claude|codex · doctor · update · help advanced
`;

export const ADVANCED = `Advanced: scripts and the cloud API

  project list | project create <name> [--workspace <name-or-id>] | project use <name-or-id> | project get <id>
  run submit [--project <id>] --ask <prompt> [--parent <state-hash>]   continues the Project's head; --parent admits it only if that is still the head
  run submit --no-wait --request-key K [--parent H|none] [--attach PATH…] --project ID --ask ASK --json
  run submit … --part <id>   the part of the Project's System the ask is made from (power, launch-loads, s2-power); its values land there
  run get <id> | run events <id> | run export <id> [--output <dir>] [--project <id>]
  artifact get <id> [--output <path>] [--project <id>]
  workflow list | workflow show <id>
  whoami           the signed-in account, read from the origin
  mcp              serve the Vecteur MCP on stdio (what setup registers with your agent)
  logout --local   delete this machine's login without reaching the origin
  tabs             Vecteur, Claude and Codex in one terminal; Ctrl+Space then v, c, x or q (Space: the tab's own Ctrl+Space)
  statusline       Vecteur's row in Claude Code's status line, from cache (--refresh reads it again)
  --origin <url>  --plain  --no-color  --json  --offline
  --no-auto-update   install no update by itself (also VECTEUR_NO_AUTO_UPDATE=1); vecteur update still does
  observe          which of your Claude Code sessions Vecteur noted (30 days); observe off | on | forget <session> | --all
  observe send     what a noted session would send, printed in full; nothing is sent
  --no-observe     note no session for this start (also VECTEUR_NO_OBSERVE=1); vecteur observe off for good
-p means --print now; name a Project with --project <id>.
`;

/** The engine's verbs `vecteur` passed to `ve` until v8.2, `open` (its `view`) and `status` (its `status`): each moved to the
 * engine itself, as `sync` with the engine's own flags did. */
export const ENGINE_VERBS = new Set(["check", "init", "what-if", "view", "log", "catalog", "set", "approve",
  "freeze", "unfreeze", "promote", "steer", "graph", "checks", "wave", "waves", "watch", "state", "items", "workspace",
  "install", "open", "status"]);
const ENGINE_SYNC_FLAGS = new Set(["--dry-run", "--dry", "--validate-only", "--exit-code"]);
const OWN_VERBS = new Set(["login", "logout", "whoami", "sync", "doctor", "update", "setup", "project", "workflow", "run", "artifact", "mcp"]);
const VALUED = new Set(["-C", "--agent", "-m", "--model", "--output-format", "--timeout", "--origin", "--project", "--ask", "-a",
  "--workspace", "--output", "--parent", "--request-key", "--part"]);
const SENT_NOTHING = "Vecteur Cloud no longer takes a folder back; nothing was sent.";

/** For one release (v8.2 row 2e), what a verb that left says instead: `{kind: "moved", verb, engine}` names the engine's
 * verb (main prints where `ve` is found), `{kind: "moved", verb, sentence}` the door's own way. Nothing is sent. */
function moved(args, at, verb) {
  const rest = args.slice(at + 1), word = rest.find(arg => !arg.startsWith("-"));
  const gone = (shown, sentence) => ({ kind: "moved", verb: shown, sentence });
  if (verb === "help" && rest[0] === "engine") return { kind: "moved", verb: "vecteur help engine", engine: "help" };
  if (ENGINE_VERBS.has(verb)) return { kind: "moved", verb: `vecteur ${verb}`, engine: verb === "open" ? "view" : verb };
  if (verb === "sync" && args.some(arg => ENGINE_SYNC_FLAGS.has(arg))) return { kind: "moved", verb: "vecteur sync", engine: "sync" };
  if (verb === "sync" && args.includes("--share")) return gone("vecteur sync --share", `\`vecteur sync --share\` is no longer available. ${SENT_NOTHING}`);
  if (verb === "sync" && args.includes("--into")) return gone("vecteur sync --into", "`vecteur sync --into` moved: run `vecteur sync <project> [dir]`.");
  if (verb === "push" || (verb === "study" && word === "push")) return gone(`vecteur ${verb === "push" ? "push" : "study push"}`, `\`vecteur ${verb === "push" ? "push" : "study push"}\` is no longer available. ${SENT_NOTHING}`);
  if (verb === "pull" || verb === "study") return gone(`vecteur ${verb === "pull" ? "pull" : "study pull"}`, `\`vecteur ${verb === "pull" ? "pull" : "study pull"}\` moved: run \`vecteur sync <project> [dir]\`.`);
  if (verb === "work" || verb === "handoff") return gone(`vecteur ${verb}`, `\`vecteur ${verb}\` moved: run \`vecteur [-C <folder>] [--agent claude|codex]\`.`);
  if (verb === "mcp" && word === "setup") {
    const vendor = ["claude", "codex"].includes(rest[1]) ? rest[1] : "claude|codex";
    return gone("vecteur mcp setup", `\`vecteur mcp setup\` moved: run \`vecteur setup ${vendor}\`.`);
  }
  return null;
}
export const PROJECT_FLAG_MOVED = "-p now means --print (answer once and exit). Name a Project with --project <id>, "
  + "for example: vecteur run submit --project <id> --ask \"<prompt>\"";

const usage = message => new CliError("usage_invalid", message ? `Invalid command grammar: ${message}` : "Invalid command grammar");
const value = candidate => typeof candidate === "string" && candidate.length > 0 && !candidate.startsWith("-");
const resumeId = candidate => value(candidate) && !/\s/.test(candidate);

/** Index of the first positional word, skipping option values; -1 when there is none. */
function firstWord(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") return -1;
    if (VALUED.has(args[i])) i++;
    else if (args[i] === "-r" || args[i] === "--resume") { if (resumeId(args[i + 1])) i++; }
    else if (args[i] === "--attach") { while (value(args[i + 1])) i++; }
    else if (!args[i].startsWith("-")) return i;
  }
  return -1;
}

/** `--no-auto-update`, `--no-observe` and `--no-state` go with any command (before a `--`): they are the CLI's, never a verb's or the
 * engine's. */
export function parseCommand(argv) {
  const args = [...argv], flags = {};
  for (const [flag, key] of [["--no-auto-update", "noAutoUpdate"], ["--no-observe", "noObserve"], ["--no-state", "noState"]]) {
    const literal = args.indexOf("--"), at = args.findIndex((arg, i) => arg === flag && (literal < 0 || i < literal));
    if (at >= 0) { args.splice(at, 1); flags[key] = true; }
  }
  return { ...parse(args), ...flags };
}

function parse(argv) {
  let args = [...argv], dir;
  const head = args.slice(0, firstWord(args) < 0 ? args.length : firstWord(args));
  if (head.includes("-C")) {
    const index = head.indexOf("-C");
    if (head.lastIndexOf("-C") !== index || !value(args[index + 1])) throw usage("-C takes one folder");
    dir = args[index + 1]; args.splice(index, 2);
  }
  const at = firstWord(args), verb = at < 0 ? undefined : args[at];
  const here = command => dir === undefined ? command : { ...command, dir };
  const gone = verb && moved(args, at, verb);
  if (gone) return here(gone);
  if (verb === "help" && at === 0) {
    if (args.length === 1) return { kind: "help" };
    if (args.length === 2 && args[1] === "advanced") return { kind: "help", topic: "advanced" };
    throw usage("vecteur help [advanced]");
  }
  const has = (...names) => args.some(arg => names.includes(arg));
  if (has("-V", "--version") || (verb === undefined && has("-v"))) return { kind: "version" };
  if (has("-h", "--help")) return { kind: "help" };
  if (has("-p", "--print") && (OWN_VERBS.has(verb) || has("--ask", "-a"))) throw new CliError("usage_invalid", PROJECT_FLAG_MOVED);
  if (verb === "tabs" && at === 0) {
    if (args.length > 1) throw usage("vecteur [-C dir] tabs takes no options");
    return here({ kind: "tabs" });
  }
  if (verb === "statusline" && at === 0) {
    if (args.length > 2 || (args.length === 2 && args[1] !== "--refresh")) throw usage("vecteur statusline [--refresh]");
    return { kind: "statusline", refresh: args.length === 2 };
  }
  if (verb === "observe" && at === 0) return parseObserve(args.slice(1));
  // `--origin <url>` and `--json` may also come before the word, as they may for every other verb.
  if (verb === "sync" && args.slice(0, at).every((arg, i, head) => arg === "--json" || arg === "--origin" || head[i - 1] === "--origin")) {
    return here(parseSync([...args.slice(at + 1), ...args.slice(0, at)]));
  }
  return here(OWN_VERBS.has(verb) ? parseVerb(args) : parseDoor(args));
}

/** `sync <project> [dir]`: a Vecteur Cloud project taken into a new folder (ruling 36: no team act). */
function parseSync(args) {
  const o = { words: [], origin: undefined, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") o.json = true;
    else if (arg === "--origin") { if (!value(args[i + 1])) throw usage("--origin needs a value"); o.origin = args[++i]; }
    else if (arg.startsWith("-")) throw usage(`unknown option ${arg} for sync; vecteur -h shows it`);
    else o.words.push(arg);
  }
  if (!o.words.length) return { kind: "moved", verb: "vecteur sync", sentence: "`vecteur sync` with no Project is no longer available. "
    + "Take a Vecteur Cloud project into a new folder with `vecteur sync <project> [dir]`." };
  if (o.words.length > 2) throw usage("vecteur sync <project> [dir]");
  return { kind: "study_pull", projectId: o.words[0], into: o.words[1] ?? o.words[0], origin: o.origin, json: o.json };
}

/** `vecteur observe [off|on|forget <session>|forget --all|send [--transcript <file>] [--session <id>] [--from n] [--to n] [--json]]`
 * (observed.js). */
const OBSERVE_USAGE = "vecteur observe [off | on | forget <session> | forget --all | send [--transcript <file>] [--session <id>] [--from <n>] [--to <n>] [--json]]";
function parseObserve(args) {
  if (!args.length) return { kind: "observe", action: "list" };
  if (args.length === 1 && ["off", "on"].includes(args[0])) return { kind: "observe", action: args[0] };
  if (args[0] === "forget" && args.length === 2 && (args[1] === "--all" || value(args[1]))) {
    return { kind: "observe", action: "forget", which: args[1] === "--all" ? true : args[1] };
  }
  if (args[0] !== "send") throw usage(OBSERVE_USAGE);
  const o = { kind: "observe", action: "send", transcript: undefined, session: undefined, from: undefined, to: undefined, json: false };
  for (let i = 1; i < args.length; i++) {
    const name = { "--transcript": "transcript", "--session": "session", "--from": "from", "--to": "to" }[args[i]];
    if (args[i] === "--json" && !o.json) o.json = true;
    else if (name && o[name] === undefined && value(args[i + 1])) o[name] = args[++i];
    else throw usage(OBSERVE_USAGE);
  }
  for (const key of ["from", "to"]) {
    if (o[key] === undefined) continue;
    if (!/^[1-9][0-9]{0,3}$/.test(o[key])) throw usage("--from and --to are ask numbers, from 1");
    o[key] = Number(o[key]);
  }
  if (o.transcript !== undefined && o.session !== undefined) throw usage("--transcript and --session name two sessions");
  return o;
}

/** Bare `vecteur`, a positional prompt, or `-p` print: where the work starts is decided by src/door.js. */
function parseDoor(args) {
  const o = { agent: undefined, cloud: false, offline: false, noBrowser: false, plain: false, noColor: false, origin: undefined,
    print: false, format: undefined, continue: false, resume: undefined, model: undefined, project: undefined, timeout: undefined };
  const seen = new Set(), words = [];
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { words.push(...args.slice(i + 1)); literal = true; break; }
    if (!arg.startsWith("-")) { words.push(arg); continue; }
    const name = { "-p": "--print", "-c": "--continue", "-r": "--resume", "-m": "--model", "--json": "--output-format" }[arg] ?? arg;
    if (seen.has(name)) throw usage(`${arg} is given twice`);
    seen.add(name);
    const take = () => { if (!value(args[i + 1])) throw usage(`${arg} needs a value`); return args[++i]; };
    if (name === "--print") o.print = true;
    else if (arg === "--json") o.format = "json";
    else if (name === "--output-format") o.format = take();
    else if (name === "--continue") o.continue = true;
    else if (name === "--resume") o.resume = resumeId(args[i + 1]) ? args[++i] : true;
    else if (name === "--model") o.model = take();
    else if (arg === "--agent") o.agent = take();
    else if (arg === "--project") o.project = take();
    else if (arg === "--timeout") {
      const seconds = take();
      if (!/^[1-9][0-9]{0,5}$/.test(seconds)) throw usage("--timeout is a whole number of seconds, 1 to 999999");
      o.timeout = Number(seconds);
    }
    else if (arg === "--origin") o.origin = take();
    else if (arg === "--cloud") o.cloud = true;
    else if (arg === "--offline") o.offline = true;
    else if (arg === "--no-browser") o.noBrowser = true;
    else if (arg === "--plain") o.plain = true;
    else if (arg === "--no-color") o.noColor = true;
    else throw usage(`unknown option ${arg}; vecteur -h lists them`);
  }
  if (o.agent !== undefined && !["claude", "codex"].includes(o.agent)) throw usage("--agent is claude or codex");
  if (o.agent && (o.cloud || o.offline)) throw usage(`--agent ${o.agent} and --${o.cloud ? "cloud" : "offline"} name two doors`);
  if (o.continue && o.resume) throw usage("-c and -r name two sessions");
  if (o.format !== undefined && !["text", "json", "stream-json"].includes(o.format)) throw usage("--output-format is text, json or stream-json");
  if (words.length > 1) throw usage(`unknown command ${words[0]}; vecteur -h lists commands, and a prompt goes in quotes`);
  const prompt = words[0];
  if (o.print) {
    if (!prompt) throw usage("-p needs a prompt: vecteur -p \"<prompt>\"");
    if (o.offline || o.plain || o.noColor) throw usage("--offline, --plain and --no-color apply to an interactive session");
    return { kind: "print", ...o, format: o.format ?? "text", prompt };
  }
  if (o.format !== undefined || o.project !== undefined || o.timeout !== undefined) throw usage("--output-format, --project and --timeout apply to -p");
  // A lone word that is no command is a typo far more often than a one-word question that would start paid work.
  if (prompt !== undefined && !literal && !/\s/.test(prompt)) throw usage(`unknown command ${prompt}; vecteur -h lists commands (a one-word prompt: vecteur -- ${prompt})`);
  return { kind: "door", ...o, prompt };
}

/** The door's own verbs and the advanced cloud grammar, unchanged since 0.15 except `-p` (now print). */
function parseVerb(argv) {
  let args = [...argv];
  const takeFlag = (...names) => {
    const indexes = args.flatMap((arg, i) => names.includes(arg) ? [i] : []);
    if (indexes.length > 1) throw usage();
    if (indexes.length === 0) return false;
    args = args.filter((_, i) => i !== indexes[0]);
    return true;
  };
  const takeOption = (...names) => {
    const indexes = args.flatMap((arg, i) => names.includes(arg) ? [i] : []);
    if (indexes.length > 1) throw usage();
    if (indexes.length === 0) return undefined;
    const index = indexes[0];
    if (!value(args[index + 1])) throw usage();
    const option = args[index + 1];
    args = args.filter((_, i) => i !== index && i !== index + 1);
    return option;
  };
  const paths = [];
  while (args.includes("--attach")) {
    const index = args.indexOf("--attach");
    let end = index + 1;
    while (value(args[end])) paths.push(args[end++]);
    if (end === index + 1) throw new CliError("usage_invalid", "--attach requires explicit paths");
    args.splice(index, end - index);
  }
  const json = takeFlag("--json");
  const origin = takeOption("--origin");
  const noBrowser = takeFlag("--no-browser");
  const checkUpdate = takeFlag("--check"), yes = takeFlag("--yes", "-y");
  const local = takeFlag("--local");
  const projectId = takeOption("--project");
  const ask = takeOption("--ask", "-a");
  const workspace = takeOption("--workspace");
  const output = takeOption("--output");
  const parent = takeOption("--parent");
  const noWait = takeFlag("--no-wait"), requestKey = takeOption("--request-key"), part = takeOption("--part");
  if (parent !== undefined && (!(isStateHash(parent) || noWait && parent === "none") || args[0] !== "run" || args[1] !== "submit")) {
    throw usage();
  }
  if (part !== undefined && (!/^[a-z0-9_-]{1,64}$/.test(part) || args[0] !== "run" || args[1] !== "submit")) throw usage();
  if (args.some((arg) => typeof arg === "string" && arg.startsWith("-"))) throw usage();
  if (noWait || requestKey !== undefined || paths.length) {
    const common = !noBrowser && !checkUpdate && !yes && !local && workspace === undefined && output === undefined;
    if (common && args.length === 2 && args[0] === "run" && args[1] === "submit" && noWait && value(ask)) {
      if (!isRequestKey(requestKey)) throw new CliError("request_key_invalid", "--request-key requires 8–64 letters, digits, _ or -");
      return { kind: "run_start", projectId, ask, requestKey, parent: parent === "none" ? null : parent, paths, part, origin, json };
    }
    throw usage();
  }
  if (args.length === 1 && args[0] === "update" && !json && !local && !noBrowser && projectId === undefined
      && ask === undefined && workspace === undefined && output === undefined && parent === undefined) {
    return { kind: "update", origin, check: checkUpdate, yes };
  }
  if (checkUpdate || yes) throw new CliError("usage_invalid", "--check and --yes apply only to update");
  const extra = json || origin !== undefined || noBrowser || local
    || projectId !== undefined || ask !== undefined || workspace !== undefined || output !== undefined;
  if (args.length === 1 && args[0] === "doctor" && !extra) return { kind: "doctor" };
  if (args.length === 1 && args[0] === "mcp" && !extra) return { kind: "mcp" };
  if (!extra && args.length === 2 && args[0] === "setup") return { kind: "setup", vendor: args[1] };
  if (args[0] === "project" && projectId === undefined && ask === undefined && output === undefined && !noBrowser && !local) {
    if (args.length === 3 && args[1] === "create" && value(args[2])) return { kind: "project_create", name: args[2], workspace, origin, json };
    if (workspace === undefined && args.length === 2 && args[1] === "list") return { kind: "project_list", origin, json };
    if (workspace === undefined && args.length === 3 && args[1] === "use" && value(args[2])) return { kind: "project_use", name: args[2], origin, json };
  }
  if (args[0] === "workflow" && projectId === undefined && ask === undefined && output === undefined
      && workspace === undefined && !noBrowser && !local) {
    if (args.length === 2 && args[1] === "list") return { kind: "workflow_list", origin, json };
    if (args.length === 3 && args[1] === "show" && value(args[2])) return { kind: "workflow_show", id: args[2], origin, json };
  }
  if (workspace !== undefined) throw usage();
  const plain = projectId === undefined && ask === undefined && output === undefined;
  if (args.length === 1 && args[0] === "login" && !local && plain) return { kind: "login", origin, noBrowser, json };
  if (args.length === 1 && args[0] === "logout" && !noBrowser && plain) return { kind: "logout", origin, local, json };
  if (args.length === 1 && args[0] === "whoami" && !noBrowser && !local && plain) return { kind: "whoami", origin, json };
  if (noBrowser || local) throw usage();
  if (args.length === 3 && args[0] === "project" && args[1] === "get" && value(args[2]) && plain) {
    return { kind: "project_get", id: args[2], origin, json };
  }
  if (args.length === 2 && args[0] === "run" && args[1] === "submit"
      && (projectId === undefined || value(projectId)) && value(ask) && output === undefined) {
    return { kind: "run_submit", projectId, ask, parent, part, origin, json };
  }
  if (args.length === 3 && args[0] === "run" && ["get", "events"].includes(args[1]) && value(args[2]) && plain) {
    return { kind: `run_${args[1]}`, id: args[2], origin, json };
  }
  if (args.length === 3 && args[0] === "run" && args[1] === "export" && value(args[2]) && ask === undefined) {
    return { kind: "run_export", id: args[2], projectId, output, origin, json };
  }
  if (args.length === 3 && args[0] === "artifact" && args[1] === "get" && value(args[2]) && ask === undefined) {
    return { kind: "artifact_get", id: args[2], projectId, output, origin, json };
  }
  throw usage();
}
