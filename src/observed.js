/**
 * `vecteur observe`: the noted sessions, the off switch, and the preview of what an observed study would send (v8.1 row 2a,
 * slices 1 and 2 of runtime/v8/V81/OBSERVER-TERMINAL/DESIGN.md r3). Local only: this module makes no request, and
 * `vecteur observe send` stops at the preview (the door that receives an observed study is not built).
 *
 * The reader denies by default. It keeps two line types, `user` and `assistant` with `isSidechain` false, and rebuilds
 * every output string from named fields; nothing of a vendor line is copied whole. From a `user` line with string
 * content it keeps the text only when its origin fields say a person typed it (`promptSource` typed or queued,
 * `turnOrigin` human, no `rowSource`, not meta, not a compaction summary): a `!` command, a slash command, hook text, a
 * background-task notice and a compaction summary are not asks, and what the agent does after one of them, once the ask's
 * turn has ended (a `system` line of subtype `turn_duration` or `stop_hook_summary`), answers it, not the ask before (it is
 * dropped and counted; its shell commands are listed as not sent). A typed prompt with blocks (text and a pasted image)
 * is an ask made of its text blocks; its other blocks are counted. From `assistant` it keeps `text` blocks (the last one
 * before the next ask, or before a line that is not one once the turn has ended, is that ask's answer: a notice that
 * arrives mid-turn is counted and the turn goes on), a shell command that is exactly one interpreter run on one file of
 * the folder with literal arguments (and that command's output), and the `file_path` of a write or an edit. Every other line type,
 * block and field (thinking, `toolUseResult`, `cwd`, `gitBranch`, `message.model`, `usage`, sub-agents, every other
 * tool) is dropped and counted; a line or block type it does not know is named. The home folder becomes `~` in every kept
 * string; the credential check (exchange.js) runs on every kept string and refuses the whole preview on a match.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { CliError } from "./errors.js";
import { agentConfiguration, scanNormalized } from "./exchange.js";
import { KEEP_DAYS, forget, observeOff, observedDir, prune, setOff } from "./observe.js";
import { printable } from "./status.js";
import { FILES_MAX, PUSH_MAX_BYTES, excludedBy, kindOf } from "./study.js";

export const SCHEMA = "vecteur.observed.v1";
export const ASKS_MAX = 20, ASK_CHARACTERS_MAX = 40_000;          // the reviewer's own bound (runner/review.py)
/** The Claude Code versions this reader was written against (the corpus's transcript family). */
export const READ_VERSIONS = new Set(["2.1.337"]);
const TYPED = new Set(["typed", "queued"]), TURN_ENDS = new Set(["turn_duration", "stop_hook_summary"]);
const SHELL = new Set(["Bash"]), WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
// The other line types the transcripts of 2.1.336 and 2.1.337 hold (a census of their keys, 6 Dec 2026): never read.
const KNOWN_LINES = new Set(["attachment", "queue-operation", "api-request", "api-request-blob", "api-request-route",
  "api-request-shape", "cost-state", "last-prompt", "atis-latch", "session-owner", "data-flow-records", "mode", "bridge-session",
  "permission-mode", "ai-title", "system", "tools-used", "derived-from", "file-history-snapshot", "file-history-delta", "summary",
  "custom-title"]);
const KNOWN_BLOCKS = new Set(["text", "thinking", "redacted_thinking", "tool_use", "tool_result", "image", "tool_reference", "document",
  "server_tool_use", "web_search_tool_result"]);
const INTERPRETER = /^(?:python(?:3(?:\.\d+)?)?|node|Rscript|julia|octave)$/;
const INTERPRETER_FLAGS = new Set(["-u", "-B"]);

/** A shell command as words, or null when it is anything but plain words: no operator, redirection, substitution,
 * expansion, glob, comment or line break, quoted or not as the shell would read them. */
export function shellWords(command) {
  const words = []; let word = null, i = 0;
  const push = () => { if (word !== null) words.push(word); word = null; };
  while (i < command.length) {
    const c = command[i];
    if (c === " " || c === "\t") { push(); i++; continue; }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + command.slice(i + 1, end); i = end + 1; continue;
    }
    if (c === "\"") {
      const end = command.indexOf("\"", i + 1), inner = end < 0 ? null : command.slice(i + 1, end);
      if (inner === null || /[$`\\!]/.test(inner)) return null;
      word = (word ?? "") + inner; i = end + 1; continue;
    }
    if (/[;&|<>()$`\\\n\r*?[\]{}~#!]/.test(c) || (c === "=" && !words.length)) return null;   // `=` in the first word: an assignment
    word = (word ?? "") + c; i++;
  }
  push();
  return words;
}

const inside = (root, path) => path === root || path.startsWith(root + sep);

/** The folder's relative path of a file named in a command or a write, or null when it is not one regular file inside it. */
function folderFile(folder, name) {
  const target = resolve(folder, name);
  try {
    const real = realpathSync(target);
    if (!inside(folder, real) || real === folder || !lstatSync(target).isFile()) return null;
    return relative(folder, real).split(sep).join("/");
  } catch { return null; }
}

/** The script a kept command runs (the folder's relative path), or null: exactly one interpreter on one file of the
 * folder, or that file run by its own path, with literal arguments (the integrator's ruling). */
export function keptScript(command, folder) {
  const words = typeof command === "string" ? shellWords(command.trim()) : null;
  if (!words?.length) return null;
  let at = 0;
  if (INTERPRETER.test(words[0].split("/").at(-1)) && !words[0].endsWith("/")) {
    at = 1;
    while (INTERPRETER_FLAGS.has(words[at])) at++;
  } else if (!words[0].includes("/")) return null;                    // a bare name is a command on PATH, not a file here
  if (at >= words.length || words[at].startsWith("-")) return null;    // `python -c`, `-m`, or no file
  return folderFile(folder, words[at]);
}

/** The home folder as `~`, in every kept string. */
function homeRewrite(env) {
  const homes = [...new Set([env.HOME || homedir()].flatMap(home => { try { return [home, realpathSync(home)]; } catch { return [home]; } }))]
    .filter(home => isAbsolute(home) && home !== "/");
  const patterns = homes.map(home => new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`, "g"));
  return text => patterns.reduce((out, pattern) => out.replace(pattern, "~"), text);
}

const blockText = content => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n") : "";

/** Why a string-content user line is not an ask (its first tag or its origin fields; its text is never read for this). */
function notAnAsk(line, text) {
  const tag = text.trimStart().match(/^<([a-z-]+)[ >]/)?.[1] ?? "";
  if (line.isCompactSummary) return "a compaction summary";
  if (/^bash-/.test(tag)) return "a ! command or its output";
  if (/^(command-|local-command-)/.test(tag)) return "a slash command or its output";
  if (line.promptSource === "system" || tag === "task-notification") return "a notice the agent's harness added";
  if (line.isMeta) return "text the agent's harness added";
  return "a user line of another origin";
}

const isTyped = line => TYPED.has(line.promptSource) && line.turnOrigin === "human" && line.rowSource == null && !line.isMeta
  && !line.isCompactSummary && (line.origin === undefined || line.origin?.kind === "human");

/**
 * The session's record as the reader keeps it: `{ agent, agent_version, asks: [{ask, steps: [{command, output}], wrote,
 * answer}] }`, plus what the preview says beside it (`notSent`: shell command lines whose command and output stay here;
 * `files(ask)`: the folder's files that ask ran or wrote; `dropped` and `unknown`: counts by reason).
 */
export function readTranscript(text, { folder, env = process.env }) {
  const home = homeRewrite(env), asks = [], notSent = [], files = new WeakMap();
  const dropped = new Map(), unknown = new Map(), pending = new Map();
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  // open: the agent's work since the last typed prompt answers it; ended: that prompt's turn has ended.
  let version = null, ask = null, open = false, ended = false;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let line;
    try { line = JSON.parse(raw); } catch { count(dropped, "a line that is not JSON"); continue; }
    const type = line?.type;
    if (type !== "user" && type !== "assistant") {
      if (type === "system" && TURN_ENDS.has(line.subtype)) ended = true;
      if (KNOWN_LINES.has(type)) count(dropped, "a line that is not a message (requests, accounts, settings, snapshots)");
      else count(unknown, `line type ${JSON.stringify(String(type)).slice(0, 40)}`);
      continue;
    }
    if (line.isSidechain !== false) { count(dropped, "a sub-agent's line"); continue; }
    if (type === "assistant" && line.message?.model === "<synthetic>") { count(dropped, "a line Claude Code wrote itself (no model)"); continue; }
    if (typeof line.version === "string" && /^\d+\.\d+\.\d+$/.test(line.version)) version ??= line.version;
    const content = line.message?.content;
    if (type === "user" && isTyped(line) && (typeof content === "string" || Array.isArray(content))) {
      if (Array.isArray(content)) content.filter(block => block?.type !== "text").forEach(() => count(dropped, "a block of a typed prompt that is not text (an image, a file)"));
      ask = { ask: home(blockText(content)), steps: [], wrote: [], answer: "" }; asks.push(ask); files.set(ask, new Set());
      open = true; ended = false;
      continue;
    }
    if (type === "user" && typeof content === "string") {
      count(dropped, notAnAsk(line, content));
      if (ended) open = false;          // after the ask's turn, what the agent does next answers that line, not the ask
      continue;
    }
    if (!Array.isArray(content)) { count(unknown, `${type} line without content blocks`); continue; }
    for (const block of content) {
      const kind = block?.type;
      if (!KNOWN_BLOCKS.has(kind)) { count(unknown, `block type ${JSON.stringify(String(kind)).slice(0, 40)}`); continue; }
      if (type === "user") {
        const step = kind === "tool_result" && pending.get(block.tool_use_id);
        if (step) { step.output = home(blockText(block.content)); pending.delete(block.tool_use_id); }
        else count(dropped, kind === "tool_result" ? "the output of a tool call that is not sent" : "a block the agent's harness added");
        continue;
      }
      if (kind === "thinking" || kind === "redacted_thinking") { count(dropped, "the agent's thinking"); continue; }
      if (!open && kind === "tool_use" && SHELL.has(block.name)) { notSent.push(home(String(block.input?.command ?? "").trim())); continue; }
      if (!open) { count(dropped, ask ? "the agent's reply to a line that is not an ask" : "the agent's work before the first typed prompt"); continue; }
      if (kind === "text" && typeof block.text === "string") { if (block.text.trim()) ask.answer = home(block.text); continue; }
      if (kind === "tool_use" && SHELL.has(block.name)) {
        const command = String(block.input?.command ?? ""), script = keptScript(command, folder);
        if (script) {
          const step = { command: home(command.trim()), output: "" };
          ask.steps.push(step); pending.set(block.id, step); files.get(ask).add(script);
        } else notSent.push(home(command.trim()));
        continue;
      }
      if (kind === "tool_use" && WRITES.has(block.name)) {
        const path = block.input?.file_path ?? block.input?.notebook_path;
        const file = typeof path === "string" && isAbsolute(path) && inside(folder, resolve(path)) ? folderFile(folder, path) : null;
        const said = file ?? (typeof path === "string" && isAbsolute(path) && inside(folder, resolve(path)) ? relative(folder, resolve(path)) : "<outside the folder>");
        if (!ask.wrote.includes(said)) ask.wrote.push(said);
        if (file) files.get(ask).add(file);
        continue;
      }
      count(dropped, kind === "tool_use" ? `a call to the ${String(block.name).slice(0, 40)} tool` : `an assistant ${kind} block`);
    }
  }
  return { agent: "Claude Code", agent_version: version, asks, notSent, files: ask => [...files.get(ask)], dropped, unknown };
}

/** An agent's configuration or memory, wherever the folder is: Vecteur's and the agents' own folders (exchange.js), a
 * project's `.claude` or `.codex` folder, and the instruction files the agents read as memory. */
const AGENT_FOLDERS = new Set([".claude", ".codex"]), AGENT_MEMORY = new Set(["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md"]);
function agentFile(folder, path, env) {
  const parts = path.split("/");
  if (parts.slice(0, -1).some(part => AGENT_FOLDERS.has(part)) || AGENT_MEMORY.has(parts.at(-1))) return true;
  try { return agentConfiguration(realpathSync(resolve(folder, path)), env); } catch { return false; }   // gone: read below, and refused there
}

/** The files that would go: the scripts the kept commands ran and the files the session wrote, as they are on disk now,
 * under the push's own policy (study.js): text only, secret names and caches excluded, a credential refuses everything;
 * never an agent's configuration or memory. */
export function bundleFiles(folder, paths, env = process.env) {
  const files = [], excluded = [];
  let total = 0;
  for (const path of [...paths].sort()) {
    const why = excludedBy(path) ?? (path === "sheet.json" || path.split("/")[0] === "views" ? "a sheet or a view: an observed study carries none"
      : agentFile(folder, path, env) ? "Vecteur's or an agent's configuration or memory" : null);
    if (why) { excluded.push({ path, why }); continue; }
    const bytes = readFileSync(resolve(folder, path));
    if (kindOf(bytes, path) !== "text") { excluded.push({ path, why: "not text" }); continue; }
    if (files.length >= FILES_MAX) throw new CliError("observed_too_large", `More than ${FILES_MAX} files; nothing would be sent`);
    if ((total += bytes.length) > PUSH_MAX_BYTES) throw new CliError("observed_too_large", `Over ${PUSH_MAX_BYTES / 2 ** 20} MiB of files; nothing would be sent`);
    files.push({ path, bytes: bytes.length });
  }
  return { files, excluded };
}

/** The bundle `vecteur observe send` would send (`session.json`, `vecteur.observed.v1`, and the files), and what the
 * preview says beside it. Refused whole on a credential-shaped string or past the bounds. */
export function bundle(text, { folder, env = process.env, from, to }) {
  const read = readTranscript(text, { folder, env });
  const first = from ?? 1, last = to ?? read.asks.length;
  if (from !== undefined || to !== undefined) {
    if (first > last || last > read.asks.length) throw new CliError("usage_invalid", `This session has ${read.asks.length} asks; --from and --to choose among them`);
  }
  const asks = read.asks.slice(first - 1, last);
  const characters = asks.reduce((sum, ask) => sum + ask.ask.length, 0);
  if (asks.length > ASKS_MAX || characters > ASK_CHARACTERS_MAX) {
    throw new CliError("observed_too_large", `${asks.length} asks of ${characters.toLocaleString("en")} characters: one observed study holds at most `
      + `${ASKS_MAX} asks and ${ASK_CHARACTERS_MAX.toLocaleString("en")} characters of asks. Choose a range with --from and --to.`);
  }
  asks.forEach((ask, k) => {
    const where = `ask ${first + k}`;
    scanNormalized(ask.ask, `Credential-shaped text in ${where}; nothing would be sent`);
    scanNormalized(ask.answer, `Credential-shaped text in the answer to ${where}; nothing would be sent`);
    for (const step of ask.steps) {
      scanNormalized(step.command, `Credential-shaped text in a command of ${where}; nothing would be sent`);
      scanNormalized(step.output, `Credential-shaped text in what a script printed in ${where}; nothing would be sent`);
    }
    ask.wrote.forEach(path => scanNormalized(path, `Credential-shaped text in a file name of ${where}; nothing would be sent`));
  });
  const { files, excluded } = bundleFiles(folder, new Set(asks.flatMap(read.files)), env);
  return {
    session: { schema: SCHEMA, agent: read.agent, agent_version: read.agent_version, asks },
    files, excluded, from: first, to: last, total: read.asks.length, notSent: read.notSent,
    dropped: Object.fromEntries(read.dropped), unknown: Object.fromEntries(read.unknown),
  };
}

const indent = (text, by = "    ") => String(text).split("\n").map(row => `${by}${printable(row)}`).join("\n");
const size = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

/** The preview, in words: what would leave, in full, then what would not. */
export function previewText(b, { label, folder }) {
  const out = [], read = b.session.agent_version;
  out.push(`What vecteur observe send would send: ${label}, ${b.session.agent}${read ? ` ${read}` : ""}, folder ${printable(folder)}.`);
  out.push("Nothing was sent. Sending an observed study is not available in this version of Vecteur.");
  out.push("Everything that would leave was checked for seven fixed shapes of access keys, and none was found. That check cannot see a "
    + "password written in prose or printed by a script: answers and what the scripts printed would leave as they are and "
    + "can hold anything the session saw. Reading this is the control.");
  if (read && !READ_VERSIONS.has(read)) out.push(`This session is from Claude Code ${read}; this reader was written for ${[...READ_VERSIONS].join(", ")}.`);
  const unknown = Object.entries(b.unknown);
  if (unknown.length) out.push(`Not read, because this reader does not know them: ${unknown.map(([what, n]) => `${n} × ${what}`).join(", ")}.`);
  out.push("");
  if (!b.session.asks.length) out.push("No typed prompt was found, so there is nothing to send.");
  b.session.asks.forEach((ask, k) => {
    out.push(`Ask ${b.from + k} of ${b.total}`, indent(ask.ask, "  "));
    for (const step of ask.steps) out.push(`  Ran ${printable(step.command)}`, step.output ? indent(step.output) : "    (printed nothing)");
    if (ask.wrote.length) out.push(`  Wrote ${ask.wrote.map(printable).join(", ")}`);
    out.push("  Answer", ask.answer ? indent(ask.answer) : "    (no answer)", "");
  });
  const total = b.files.reduce((sum, file) => sum + file.bytes, 0);
  if (b.files.length) {
    out.push(`Files (${b.files.length}, ${size(total)}), as they are on disk now, which may differ from what the session ran:`);
    for (const file of b.files) out.push(`  ${printable(file.path)}  ${size(file.bytes)}`);
  } else out.push("Files: none.");
  if (b.excluded.length) out.push(`Files left out (${b.excluded.length}):`, ...b.excluded.map(row => `  ${printable(row.path)}: ${row.why}`));
  if (b.notSent.length) {
    out.push(`Commands the session ran that would not be sent, nor what they printed (${b.notSent.length}):`);
    for (const command of b.notSent) out.push(indent(command, "  "));
  }
  const dropped = Object.entries(b.dropped);
  if (dropped.length) out.push("Left out of the record:", ...dropped.map(([why, n]) => `  ${n} × ${why}`));
  return `${out.join("\n")}\n`;
}

/** A pager for a person at a terminal (PAGER, else less), else the text as it is. */
function page(text, env, write) {
  if (process.stdout.isTTY) {
    const run = spawnSync("/bin/sh", ["-c", env.PAGER || "less -FRX"], { input: text, stdio: ["pipe", "inherit", "inherit"], env });
    if (run.status === 0) return;
  }
  write(text);
}

const when = seconds => new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ");

/** Which session `send` reads: --transcript <file> (in this folder), --session <id or prefix>, else this folder's newest. */
function chosen(command, env, cwd) {
  if (command.transcript !== undefined) {
    const file = resolve(cwd, command.transcript);
    let info; try { info = lstatSync(file); } catch { throw new CliError("observed_unavailable", `No file ${command.transcript}`); }
    if (!info.isFile()) throw new CliError("observed_unavailable", `${command.transcript} is not a regular file`);
    return { file, folder: realpathSync(cwd), label: `the transcript ${command.transcript}` };
  }
  const noted = prune(env);
  const found = command.session !== undefined ? noted.filter(row => row.session.startsWith(command.session))
    : noted.filter(row => { try { return realpathSync(row.cwd) === realpathSync(cwd); } catch { return false; } }).slice(0, 1);
  if (found.length !== 1) {
    throw new CliError("observed_unavailable", found.length > 1 ? `${found.length} noted sessions start with ${command.session}; give more of its id`
      : command.session !== undefined ? `No noted session starts with ${command.session}; vecteur observe lists them`
        : "No session was noted in this folder. vecteur observe lists the noted ones; --transcript <file> reads one you name.");
  }
  const row = found[0];
  return { file: row.transcript, folder: realpathSync(row.cwd), label: `your Claude Code session of ${when(row.at)}` };
}

/** `vecteur observe …`; the exit code. */
export async function observe(command, { env = process.env, cwd = process.cwd(), write = text => process.stdout.write(text) } = {}) {
  if (command.action === "off" || command.action === "on") {
    try { setOff(env, command.action === "off"); } catch (error) { throw new CliError(error.code ?? "observe_folder_unsafe", error.message); }
    write(command.action === "off" ? "Vecteur notes no session from now on. vecteur observe on turns it back on.\n"
      : "Vecteur notes which Claude Code session runs in each folder again, for 30 days.\n");
    return 0;
  }
  if (command.action === "forget") {
    const gone = forget(env, command.which);
    if (gone < 0) throw new CliError("usage_invalid", `Several noted sessions start with ${command.which}; give more of its id`);
    write(gone ? `Forgotten: ${gone} ${gone === 1 ? "session" : "sessions"}. Their transcripts are Claude Code's and stay where they are.\n`
      : "No noted session matched; nothing was forgotten.\n");
    return 0;
  }
  if (command.action === "send") {
    const { file, folder, label } = chosen(command, env, cwd);
    const b = bundle(readFileSync(file, "utf8"), { folder, env, from: command.from, to: command.to });
    if (command.json) write(`${JSON.stringify({ ...b, sent: false }, null, 1)}\n`);
    else page(previewText(b, { label, folder: homeRewrite(env)(folder) }), env, write);
    return 0;
  }
  const off = observeOff(env), noted = prune(env);
  const out = [off ? `Off (${off}): Vecteur notes no session. vecteur observe on turns it back on.`
    : "On: in a Claude Code session opened by vecteur or vecteur tabs, Vecteur notes which session it is and in which folder.",
  `It keeps that note ${KEEP_DAYS} days and copies nothing; vecteur observe send prints what a session would send, and sends nothing.`,
  `The notes are kept in ${observedDir(env)}.`];
  if (noted.length) {
    out.push("", `Noted sessions (${noted.length}):`);
    for (const row of noted) out.push(`  ${row.session.slice(0, 8)}  ${when(row.at)}  ${printable(homeRewrite(env)(row.cwd))}`);
  } else out.push("", "No noted session.");
  write(`${out.join("\n")}\n`);
  return 0;
}
