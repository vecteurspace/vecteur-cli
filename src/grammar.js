import { CliError, isRequestKey, isStateHash } from "./client.js";

/**
 * The one door's grammar (A5 §2.4). `vecteur` is the door for people and `ve` the engine agents call: an engine verb
 * passes its argv to `ve` verbatim, the engine owns that grammar. Bare `vecteur` and a positional prompt start work
 * here; `-p` answers once (print). Every older form keeps working as an alias (`alias` names the new form; main
 * prints it on a terminal only). `-p` used the old way, as `--project`, is refused and never guessed (F20).
 */
export const HELP = `Vecteur: space engineering you can check, keep and share.

Usage: vecteur [options] [prompt]   start working here: your agent, or Vecteur's
       vecteur -p "<prompt>"         answer once and exit (scripts)

  open             the project's page; --no-browser prints its address
    --read-only <file.html>         a page to send: nothing private, no act
  status           the project in short: the verdict, what fails, what needs you
  check            rerun the studies and judge every requirement
  sync             a Vecteur Cloud folder: what is yours, what the team has
    --share                         send this folder to its Vecteur Cloud project
    <project> [dir]                 take a Vecteur Cloud project the first time
  login | logout   sign in with your browser, or sign out

Options
  -p, --print          answer once; --output-format text|json|stream-json,
                       --json, --timeout <seconds>
  -c, --continue       continue this folder's last session;  -r, --resume [id]
  -m, --model <model>  -C <dir>  --agent claude|codex  --cloud
  -h, --help           -V, --version

More: vecteur tabs · setup claude|codex · doctor · update · help advanced
`;

export const ADVANCED = `Advanced: scripts, the cloud API and older forms (each keeps working)

  project list | project create <name> [--workspace <name-or-id>] | project use <name-or-id> | project get <id>
  run submit [--project <id>] --ask <prompt> [--parent <state-hash>]   continues the Project's head; --parent admits it only if that is still the head
  run submit --no-wait --request-key K [--parent H|none] [--attach PATH…] --project ID --ask ASK --json
  run get <id> | run events <id> | run export <id> [--output <dir>] [--project <id>]
  artifact get <id> [--output <path>] [--project <id>]
  workflow list | workflow show <id>
  whoami           the signed-in account, read from the origin
  mcp              serve the Vecteur MCP on stdio (what setup registers with your agent)
  logout --local   delete this machine's login without reaching the origin
  tabs             Vecteur, Claude and Codex in one terminal; Ctrl+Space then v, c, x or q (Space: the tab's own Ctrl+Space)
  statusline       Vecteur's row in Claude Code's status line, from cache (--refresh reads it again)
  help engine      every verb of the ve engine (vecteur <engine verb> runs it here)
  status --json    the engine's project document, untouched
  sync --share --yes   in a Vecteur Cloud folder: send it (sync --share shows what goes first)
  --origin <url>  --plain  --no-color  --json  --offline
  --no-auto-update   install no update by itself (also VECTEUR_NO_AUTO_UPDATE=1); vecteur update still does

Older forms, kept as aliases:
  view [--no-browser]             = vecteur open [--no-browser]
  pull <project> [dir]            = vecteur sync <project> [dir]
  push [dir] [--project <id>] [--yes]   = vecteur sync --share (a Vecteur Cloud folder; --project: a first push)
  work [folder] [--agent X]       = vecteur [-C folder] [--agent X]
  handoff claude|codex            = vecteur --agent claude|codex
  mcp setup claude|codex          = vecteur setup claude|codex
  study pull <project> --into <d> = vecteur pull <project> <d>
  study push [dir] [--yes]        = vecteur push [dir] [--yes]
-p means --print now; name a Project with --project <id>.
`;

/** The engine's verbs: in a study folder `vecteur <verb> …` is `ve <verb> …`. `status`, `sync`, `pull` and `whoami` are the
 * door's; `open` is the engine's `view` (`view` stays a silent alias), and `sync` with the engine's own flags is `ve sync`. */
export const ENGINE_VERBS = new Set(["check", "init", "what-if", "view", "log", "catalog", "set", "approve",
  "freeze", "unfreeze", "promote", "steer", "graph", "checks", "wave", "waves", "watch", "state", "items", "workspace",
  "install"]);
const ENGINE_SYNC_FLAGS = new Set(["--dry-run", "--dry", "--validate-only", "--exit-code"]);
const OWN_VERBS = new Set(["login", "logout", "whoami", "status", "sync", "open", "doctor", "update", "setup", "pull", "push", "project",
  "workflow", "run", "artifact", "study", "mcp", "handoff", "work"]);
const VALUED = new Set(["-C", "--agent", "-m", "--model", "--output-format", "--timeout", "--origin", "--project", "--ask", "-a",
  "--workspace", "--output", "--into", "--parent", "--request-key"]);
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

/** `--no-auto-update` goes with any command (before a `--`): it is the CLI's, never a verb's or the engine's. */
export function parseCommand(argv) {
  const args = [...argv], literal = args.indexOf("--");
  const at = args.findIndex((arg, i) => arg === "--no-auto-update" && (literal < 0 || i < literal));
  if (at < 0) return parse(args);
  args.splice(at, 1);
  return { ...parse(args), noAutoUpdate: true };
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
  if (ENGINE_VERBS.has(verb) || verb === "open" || (verb === "sync" && args.some(arg => ENGINE_SYNC_FLAGS.has(arg)))) {
    if (at !== 0) throw usage(`options go after the verb: vecteur [-C dir] ${verb} [options]`);
    if (verb === "open") return here({ kind: "engine", argv: ["view", ...args.slice(1)] });
    return here({ kind: "engine", argv: args, ...(verb === "view" ? { alias: `vecteur open${args.length > 1 ? ` ${args.slice(1).join(" ")}` : ""}` } : {}) });
  }
  if (verb === "help" && at === 0) {
    if (args.length === 1) return { kind: "help" };
    if (args[1] === "engine") return here({ kind: "engine", argv: ["help", ...args.slice(2)] });
    if (args.length === 2 && args[1] === "advanced") return { kind: "help", topic: "advanced" };
    throw usage("vecteur help [engine|advanced]");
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
  if (verb === "status" && at === 0 && args.length <= 2 && args.slice(1).every(arg => arg === "--json")) return here({ kind: "status", json: args.length === 2 });
  // `--origin <url>` and `--json` may also come before the word, as they may for every other verb.
  if (verb === "sync" && args.slice(0, at).every((arg, i, head) => arg === "--json" || arg === "--origin" || head[i - 1] === "--origin")) {
    return here(parseSync([...args.slice(at + 1), ...args.slice(0, at)]));
  }
  return here(OWN_VERBS.has(verb) ? parseVerb(args) : parseDoor(args));
}

/** `sync`: a cloud folder's two lists, `--share [--yes]` its send, `<project> [dir]` a first take (ruling 36: no team act). */
function parseSync(args) {
  const o = { share: false, yes: false, words: [], origin: undefined, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--share") o.share = true;
    else if (arg === "--yes" || arg === "-y") o.yes = true;
    else if (arg === "--json") o.json = true;
    else if (arg === "--origin") { if (!value(args[i + 1])) throw usage("--origin needs a value"); o.origin = args[++i]; }
    else if (arg.startsWith("-")) throw usage(`unknown option ${arg} for sync; vecteur -h shows it`);
    else o.words.push(arg);
  }
  if (o.yes && !o.share) throw usage("--yes goes with --share (a Vecteur Cloud folder)");
  if (o.share) {
    if (o.json) throw usage("vecteur sync --share [--yes]");
    return { kind: "sync", mode: "share", studies: o.words, yes: o.yes, origin: o.origin };
  }
  if (o.words.length) {
    if (o.words.length > 2) throw usage("vecteur sync <project> [dir]");
    return { kind: "study_pull", projectId: o.words[0], into: o.words[1] ?? o.words[0], origin: o.origin, json: o.json, first: true };
  }
  if (o.json || o.origin) throw usage("vecteur sync, with no argument, prints the two lists");
  return { kind: "sync", mode: "lists" };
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

/** The door's own verbs and the advanced cloud grammar, unchanged since 0.15 except `-p` (now print) and the aliases. */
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
  if (args[0] === "work") {
    const agent = takeOption("--agent"), noBrowser = takeFlag("--no-browser");
    if ((!agent || ["claude", "codex"].includes(agent)) && (args.length === 1 || args.length === 2 && value(args[1]))) {
      return { kind: "door", dir: args[1], agent, noBrowser, alias: `vecteur ${args[1] ? `-C ${args[1]} ` : ""}${agent ? `--agent ${agent}` : ""}`.trim() };
    }
    throw usage("vecteur work [folder] [--agent claude|codex] [--no-browser]");
  }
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
  const into = takeOption("--into");
  const parent = takeOption("--parent");
  const noWait = takeFlag("--no-wait"), requestKey = takeOption("--request-key");
  if (parent !== undefined && (!(isStateHash(parent) || noWait && parent === "none") || args[0] !== "run" || args[1] !== "submit")) {
    throw usage();
  }
  if (args.some((arg) => typeof arg === "string" && arg.startsWith("-"))) throw usage();
  const cloudOnly = !noWait && requestKey === undefined && !paths.length && !noBrowser && !checkUpdate && !local
    && projectId === undefined && ask === undefined && workspace === undefined && output === undefined && parent === undefined;
  if (args[0] === "pull" && cloudOnly && !yes && into === undefined && (args.length === 2 || args.length === 3) && args.slice(1).every(value)) {
    return { kind: "study_pull", projectId: args[1], into: args[2] ?? args[1], origin, json, alias: `vecteur sync ${args.slice(1).join(" ")}` };
  }
  // `--project` names the Project a folder no pull made is brought into (first push); refused for a pulled folder of another.
  const pushOnly = !noWait && requestKey === undefined && !paths.length && !noBrowser && !checkUpdate && !local && ask === undefined
    && workspace === undefined && output === undefined && parent === undefined && into === undefined;
  if (args[0] === "push" && pushOnly && (args.length === 1 || (args.length === 2 && value(args[1])))) {
    return { kind: "study_push", dir: args[1] ?? ".", yes, origin, json, ...(projectId === undefined ? { alias: `vecteur ${args[1] && args[1] !== "." ? `-C ${args[1]} ` : ""}sync --share${yes ? " --yes" : ""}` } : { projectId }) };
  }
  if (args[0] === "study") {                          // cloud C3, the 0.15 spelling of pull and push
    if (cloudOnly && !yes && args.length === 3 && args[1] === "pull" && value(args[2]) && value(into)) {
      return { kind: "study_pull", projectId: args[2], into, origin, json, alias: `vecteur pull ${args[2]} ${into}` };
    }
    if (cloudOnly && into === undefined && (args.length === 2 || (args.length === 3 && value(args[2]))) && args[1] === "push") {
      return { kind: "study_push", dir: args[2] ?? ".", yes, origin, json, alias: `vecteur push${args[2] ? ` ${args[2]}` : ""}${yes ? " --yes" : ""}` };
    }
    throw usage("vecteur pull <project> [dir] | vecteur push [dir] [--project <id>] [--yes]");
  }
  if (into !== undefined) throw new CliError("usage_invalid", "--into applies only to study pull");
  if (noWait || requestKey !== undefined || paths.length) {
    const common = !noBrowser && !checkUpdate && !yes && !local && workspace === undefined && output === undefined;
    if (common && args.length === 2 && args[0] === "run" && args[1] === "submit" && noWait && value(ask)) {
      if (!isRequestKey(requestKey)) throw new CliError("request_key_invalid", "--request-key requires 8–64 letters, digits, _ or -");
      return { kind: "run_start", projectId, ask, requestKey, parent: parent === "none" ? null : parent, paths, origin, json };
    }
    throw usage();
  }
  if (args.length === 1 && args[0] === "update" && !json && !local && !noBrowser && projectId === undefined
      && ask === undefined && workspace === undefined && output === undefined && parent === undefined) {
    return { kind: "update", origin, check: checkUpdate, yes };
  }
  if (checkUpdate || yes) throw new CliError("usage_invalid", "--check and --yes apply only to update and push");
  const extra = json || origin !== undefined || noBrowser || local
    || projectId !== undefined || ask !== undefined || workspace !== undefined || output !== undefined;
  if (args.length === 1 && args[0] === "doctor" && !extra) return { kind: "doctor" };
  if (args.length === 1 && args[0] === "mcp" && !extra) return { kind: "mcp" };
  if (!extra && args.length === 2 && args[0] === "setup") return { kind: "setup", vendor: args[1] };
  if (!extra && args.length === 3 && args[0] === "mcp" && args[1] === "setup") {
    return { kind: "setup", vendor: args[2], alias: `vecteur setup ${args[2]}` };
  }
  if (!extra && args.length === 2 && args[0] === "handoff") {
    if (!["claude", "codex"].includes(args[1])) throw new CliError("usage_invalid", "Choose claude or codex");
    return { kind: "door", agent: args[1], alias: `vecteur --agent ${args[1]}` };
  }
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
    return { kind: "run_submit", projectId, ask, parent, origin, json };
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
