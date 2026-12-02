/**
 * `vecteur sync` (A6 §5.2 as cut by ruling 36): a Vecteur Cloud folder's two lists, and the send of `--share` (the existing
 * push), `vecteur sync <project> [dir]` takes a cloud Project into a folder. Teammates' changes outside the cloud are taken
 * and shared with the person's own tools or by their agent; this host moves no file between copies and touches no git. In a
 * folder with no cloud Project it reruns what moved here (`ve sync`, the verb the engine's advice names, C19) and says, in two
 * lines, what it is for and how teammates' changes come in.
 */
import { join, normalize, relative, resolve, dirname } from "node:path";
import { existsSync, statSync } from "node:fs";

import { nestedStudies } from "./door.js";
import { CliError } from "./errors.js";
import { LABELS, START, engineOutput, machineryWords, printable, projectTitle, renderStatus, asciiOf, words } from "./status.js";

/** A refusal: one sentence with the act that unblocks it, said without its code (C22); it may name the folder's own strings. */
const refuse = (code, message) => Object.assign(new CliError(code, printable(message)), { said: true });
/** What `vecteur sync` is for, and how a teammate's change comes in (ruling 36): the two lines a folder with no cloud Project gets. */
export const NOT_CLOUD = [
  "vecteur sync takes a Vecteur Cloud project into a folder (vecteur sync <project> <folder>) and sends it back (vecteur sync --share).",
  "Teammates' changes come in with your own tools, or ask your agent to take them; vecteur open shows what differs.",
];

/** The project's root: the nearest folder up holding `.ve-workspace`, else `study.toml`, else this folder when it keeps
 * studies in studies/<name>/ or <name>/ with no mark (journey C); null when none. */
export function projectRoot(cwd) {
  const isDir = path => { try { return statSync(path).isDirectory(); } catch { return false; } };
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (isDir(join(dir, ".ve-workspace"))) return dir;
    if (dirname(dir) === dir) break;
  }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "study.toml"))) return dir;
    if (dirname(dir) === dir) return nestedStudies(resolve(cwd)) ? resolve(cwd) : null;
  }
}

/** The units of a cloud send: each study of the document (its folder, relative to the root) with the files it publishes. */
export function unitsOf(doc, base = "") {
  const at = path => normalize(join(base, path)).replace(/\/$/, "");
  const rows = doc?.kind === "workspace" ? doc.studies ?? [] : doc ? [doc] : [];
  const units = rows.map(s => {
    const name = doc.kind === "workspace" ? s.study.name : ".";
    return { name, label: s.study.title || (name === "." ? projectTitle(doc) : words(name)), dir: at(name),
      publishes: (s.exports ?? []).filter(e => e.publish).map(e => at(join(name, e.publish))).filter(p => !p.startsWith("..")) };
  });
  for (const u of doc?.unchecked ?? []) {
    if (!units.some(x => x.name === u.study)) units.push({ name: u.study, label: u.study === "." ? projectTitle(doc) : words(u.study), dir: at(u.study), publishes: [] });
  }
  return units;
}
function unitOf(units, path) {
  const published = units.find(u => u.publishes.includes(path));
  if (published) return published;
  const owners = units.filter(u => u.dir === "." || path === u.dir || path.startsWith(`${u.dir}/`));
  return owners.sort((a, b) => b.dir.length - a.dir.length)[0] ?? null;
}
/** Paths grouped by unit, in the units' order; paths of no study last, as the project's other files. */
export function grouped(units, paths) {
  const rows = new Map();
  for (const path of paths) {
    const unit = unitOf(units, path), key = unit?.name ?? "";
    if (!rows.has(key)) rows.set(key, { unit, label: unit?.label ?? "Other project files", files: [] });
    rows.get(key).files.push(path);
  }
  const order = unit => unit ? units.indexOf(unit) : units.length;
  return [...rows.values()].sort((a, b) => order(a.unit) - order(b.unit));
}

/** The Vecteur Cloud project the folder was taken from (its marker), with what changed here since. */
async function cloudPlace(root, env) {
  const door = await import("./door.js"), study = await import("./study.js");
  if (!study.hasMarker(root)) return null;
  const linked = door.linkedProject(root, env);
  if (!linked?.head) return null;
  let mine = null;
  try { mine = study.localChanges(root); } catch { /* an unreadable folder: the counts stay unknown */ }
  return { ...linked, mine };
}

/** {yours, theirs} for `vecteur status`: the engine's reading, else a cloud folder's own count; never the network. */
export async function copyCounts(cwd, doc, env) {
  if (Array.isArray(doc?.copy?.yours) || Array.isArray(doc?.copy?.theirs)) return { yours: doc.copy.yours?.length ?? null, theirs: doc.copy.theirs?.length ?? null };
  const root = projectRoot(cwd) ?? cwd, cloud = await cloudPlace(root, env);
  return cloud ? { yours: cloud.mine ? grouped(unitsOf(doc, relative(root, cwd)), cloud.mine).length : null, theirs: null } : null;
}

const fileCount = n => `${n} ${n === 1 ? "file" : "files"}`;
function listLines(rows) {
  const width = Math.min(40, Math.max(0, ...rows.map(row => row.label.length)));
  const cut = label => label.length > width ? `${label.slice(0, width - 1)}…` : label;
  return rows.map(row => `  ${cut(row.label).padEnd(width)}  ${fileCount(row.files.length)}`);
}

async function context(cwd, env) {
  const root = projectRoot(cwd);
  if (!root) return null;
  const door = await import("./door.js");
  const ve = await door.engineCommand(root, env);
  if (!ve) throw new CliError("engine_unavailable", door.NO_ENGINE);
  const engineEnv = door.safe(await door.engineEnv(root, env));
  const read = async () => {
    const result = await engineOutput(ve, ["status", "--json"], { cwd: root, env: engineEnv });
    try { return result.code === 0 ? JSON.parse(result.stdout.toString("utf8")) : null; } catch { return null; }
  };
  return { root, ve, engineEnv, read };
}

/**
 * `vecteur sync [--share [--yes]]` in cwd. Returns the exit code; the Vecteur Cloud send of `--share` is returned to the
 * caller (`{ cloudPush: dir }`), which owns the push flow.
 */
export async function sync(command, { cwd = process.cwd(), env = process.env, out = process.stdout } = {}) {
  const ascii = !out.isTTY;
  const say = text => out.write((Array.isArray(text) ? text : [text]).map(printable).map(line => ascii ? asciiOf(line) : line).join("\n") + "\n");
  const c = await context(cwd, env);
  if (!c) { say(START); return 0; }
  const cloud = await cloudPlace(c.root, env);
  if (!cloud) {   // no cloud Project: what moved here reruns (`ve sync`), then what sync is for and how a teammate's change comes in
    if (command.mode === "share") throw refuse("no_cloud_project", NOT_CLOUD.join(" "));
    const ran = await engineOutput(c.ve, ["sync"], { cwd: c.root, env: c.engineEnv });
    const said = `${ran.stdout.toString("utf8")} ${ran.stderr}`.replace(/\s+/g, " ").trim();
    if (ran.code === 2) say(said && !machineryWords(printable(said)).length ? said.replace(/`ve /g, "`vecteur ") : "Nothing was rerun here: vecteur check first.");
    const after = await c.read();
    say([...NOT_CLOUD, ...(after ? ["", ...renderStatus(after, { ascii: false }).slice(0, 12)] : [])]);
    return ran.code === 2 ? 1 : 0;
  }
  if (command.mode === "share") {
    if (command.studies?.length) throw new CliError("usage_invalid", "Vecteur Cloud takes the whole folder: vecteur sync --share");
    return { cloudPush: c.root };
  }
  c.doc = await c.read();
  const units = unitsOf(c.doc), mine = cloud.mine ? grouped(units, cloud.mine) : null;
  const text = [`${c.doc ? projectTitle(c.doc) : words(c.root)} · ${LABELS.copy.this_computer}`, `Vecteur Cloud project ${cloud.projectId}`];
  text.push(`${LABELS.copy.yours} · ${mine ? mine.length || "nothing" : "unknown (this folder could not be read)"}`, ...listLines(mine ?? []));
  text.push(`${LABELS.copy.theirs} · ${await cloudMoved(cloud, env)}`);
  if (mine?.length) text.push("Share yours: vecteur sync --share (shows what goes first)");
  say(text);
  return 0;
}

/** Whether the cloud project moved since this folder was taken: one read of its newest turn. */
async function cloudMoved(cloud, env) {
  try {
    const { VecteurClient, configuration } = await import("./client.js");
    const config = configuration(env, undefined, cloud.origin);
    const newest = await new VecteurClient({ ...config, timeout: Math.min(config.timeout, 10_000) }).projectNewestRun(cloud.projectId);
    return !newest || newest.state_hash === cloud.head ? "nothing" : `the project moved since you took it: vecteur sync ${cloud.projectId} <new folder>`;
  } catch {
    return "not known now (sign in with vecteur login, or try again online)";
  }
}
