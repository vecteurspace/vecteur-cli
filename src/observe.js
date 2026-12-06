#!/usr/bin/env node
/**
 * The observer's pointer (v8.1 row 2a, slice 1 of runtime/v8/V81/OBSERVER-TERMINAL/DESIGN.md r3). On a tested Claude Code
 * the session bare `vecteur` or a `vecteur tabs` tab opens gets two session-only hooks, SessionStart and SessionEnd
 * (inside.js); each runs this entry, which reads the hook's JSON on stdin and appends one line to
 * `~/.config/vecteur/observed/index.jsonl`: which session, which transcript file, which folder. It opens no transcript,
 * copies nothing, sends nothing, and always exits 0 within the hook's 5 s, so it can neither block nor alter a session.
 * Nothing runs per turn or per tool call. The local agent is asked nothing (D-342).
 * Like statusline.js it imports nothing of the CLI: Claude Code runs it at every session start.
 * `vecteur observe` lists, prunes (30 days, or a transcript gone) and forgets pointers; the hook only ever appends.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const KEEP_DAYS = 30;
const EVENTS = new Set(["SessionStart", "SessionEnd"]);
const STDIN_MAX = 64 * 1024;

/** Beside the login (credentials.js `credentialsPath`, the same rule, kept here so this entry loads nothing else). */
export function observedDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), ".config");
  return join(base, "vecteur", "observed");
}
export const indexFile = env => join(observedDir(env), "index.jsonl");
const offFile = env => join(observedDir(env), "off");

/** Why observation is off (the flag sets the variable for the whole start, bin/vecteur.js), else null. */
export function observeOff(env = process.env) {
  if (![undefined, "", "0"].includes(env.VECTEUR_NO_OBSERVE)) return "VECTEUR_NO_OBSERVE or --no-observe";
  try { lstatSync(offFile(env)); return "vecteur observe off"; } catch { return null; }
}

/** The folder, only when it is a real folder of this user that nobody else can read; null otherwise (nothing is written). */
function ownFolder(env, create) {
  const dir = observedDir(env);
  try {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    return info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0 ? dir : null;
  } catch { return null; }
}

/** Append one line to a regular file of this user (never through a link), 0600; false when that does not hold. */
function append(file, line) {
  let fd;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077) !== 0) return false;
    writeSync(fd, line);
    return true;
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}

/** A pointer as stored, or null when it is not one (wrong event, missing or non-absolute fields). */
function checked({ at, event, session, transcript, cwd } = {}) {
  if (!Number.isInteger(at) || !EVENTS.has(event) || typeof session !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(session)) return null;
  if (![transcript, cwd].every(path => typeof path === "string" && isAbsolute(path) && path.length <= 4096 && !/[\u0000-\u001f]/.test(path))) return null;
  return { at, event, session, transcript, cwd };
}

/** The pointer a hook payload makes, or null. */
export const pointer = (payload, now = Date.now()) => checked({ at: Math.floor(now / 1000), event: payload?.hook_event_name,
  session: payload?.session_id, transcript: payload?.transcript_path, cwd: payload?.cwd });

/** The hook: one line appended, or nothing. Never throws. */
export function record(text, env = process.env, now = Date.now()) {
  try {
    if (observeOff(env)) return false;
    const line = pointer(JSON.parse(text), now);
    const dir = line && ownFolder(env, true);
    return dir ? append(join(dir, "index.jsonl"), `${JSON.stringify(line)}\n`) : false;
  } catch { return false; }
}

/** Every pointer, newest first, one per transcript (a resume or `/clear` fires SessionStart again). */
export function pointers(env = process.env) {
  let text = "";
  try { if (ownFolder(env, false)) text = readFileSync(indexFile(env), { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW }); }
  catch { return []; }
  const latest = new Map();
  for (const raw of text.split("\n")) {
    let line; try { line = checked(JSON.parse(raw)); } catch { continue; }
    if (line && (latest.get(line.transcript)?.at ?? -1) <= line.at) latest.set(line.transcript, line);
  }
  return [...latest.values()].sort((a, b) => b.at - a.at);
}

/** Whether a session in this folder was noted since `since` (seconds): the hook ran, so the session started. */
export function notedSince(env, since, cwd) {
  const real = path => { try { return realpathSync(path); } catch { return path; } };
  return pointers(env).some(line => line.at >= since && real(line.cwd) === real(cwd));
}

const exists = path => { try { return lstatSync(path).isFile(); } catch { return false; } };

/** Rewrite the index with what is kept (whole file, then rename); the hook's appends are the only other writer. */
function rewrite(env, kept) {
  const dir = ownFolder(env, false);
  if (!dir) return;
  const temporary = join(dir, `index.jsonl.${process.pid}`);
  const oldest = [...kept].sort((a, b) => a.at - b.at);
  rmSync(temporary, { force: true });                     // left by a crashed run with this pid
  writeFileSync(temporary, oldest.map(line => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600, flag: "wx" });
  renameSync(temporary, join(dir, "index.jsonl"));
}

/** Pointers older than 30 days or whose transcript is gone leave the index; what stays is returned. */
export function prune(env = process.env, now = Date.now()) {
  const all = pointers(env), kept = all.filter(line => line.at * 1000 > now - KEEP_DAYS * 86_400_000 && exists(line.transcript));
  if (kept.length !== all.length) rewrite(env, kept);
  return kept;
}

/** Forget one session (its id or a unique prefix of it) or every pointer; the number forgotten. */
export function forget(env, which) {
  const all = pointers(env), gone = which === true ? all : all.filter(line => line.session.startsWith(which));
  if (which !== true && new Set(gone.map(line => line.session)).size > 1) return -1;
  if (gone.length) rewrite(env, all.filter(line => !gone.includes(line)));
  return gone.length;
}

/** `vecteur observe off|on`: one empty file beside the index says off. */
export function setOff(env, off) {
  const dir = ownFolder(env, true);
  if (!dir) throw Object.assign(new Error(`${observedDir(env)} cannot be written or is not a private folder of yours; nothing changed. VECTEUR_NO_OBSERVE=1 turns observation off without it`), { code: "observe_folder_unsafe" });
  if (off) writeFileSync(offFile(env), "", { mode: 0o600 });
  else rmSync(offFile(env), { force: true });
}

const entry = (() => { try { return realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; } })();
if (entry) {
  // The hook: stdin is read until its end, at most 64 KiB and 3 s, then one line or none, and exit 0 in every case.
  const chunks = []; let size = 0;
  const done = () => { record(Buffer.concat(chunks).toString("utf8")); process.exit(0); };
  setTimeout(done, 3_000).unref();
  process.stdin.on("data", chunk => { size += chunk.length; if (size > STDIN_MAX) process.exit(0); chunks.push(chunk); });
  process.stdin.on("end", done);
  process.stdin.on("error", () => process.exit(0));
}
