#!/usr/bin/env node
/**
 * `vecteur statusline`: Vecteur's one row inside the user's own Claude Code (its `statusLine` command, passed per session
 * with --settings by door.js; the user's settings files are never written). It must answer at once and never block the
 * agent, so this entry imports nothing of the CLI: it prints the folder's cached state and, when that state is older
 * than a minute, starts `vecteur statusline --refresh` detached (inside.js computes it: login, origin, the folder's
 * Project) for the next paint. Claude Code runs it again every 30 s (`refreshInterval`) and on its own events.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const FRESH_MS = 60_000, RETRY_MS = 20_000;

/** Beside the login (credentials.js `credentialsPath`, the same rule, kept here so this entry loads nothing else). */
export function statusFile(cwd, env = process.env) {
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), ".config");
  return join(base, "vecteur", "statusline", `${createHash("sha256").update(cwd).digest("hex").slice(0, 24)}.json`);
}

export function readStatus(cwd, env = process.env) {
  try { const value = JSON.parse(readFileSync(statusFile(cwd, env), "utf8")); return value?.version === 1 ? value : null; }
  catch { return null; }
}

export function writeStatus(cwd, value, env = process.env) {
  const file = statusFile(cwd, env), temporary = `${file}.${process.pid}`;
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, JSON.stringify({ version: 1, ...value }), { mode: 0o600 });
  renameSync(temporary, file);
}

/** A Project's name is the origin's text (any member may set it): status.js `printable`'s rule, kept here so this entry
 * loads nothing else, on one line and at most `width` characters (the status row's 40; `project list`, `use` and `get`
 * print it whole), so it cannot move the cursor, set the title or add a row. */
export function projectName(name, width = 40) {
  const text = [...String(name ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()];
  return text.length > width ? `${text.slice(0, width - 1).join("").trimEnd()}…` : text.join("");
}

const CLOUD = { ready: "cloud ready", signin: "sign in", offline: "offline" };
/** The row: `▼ Vecteur · <Project or "no project"> · cloud ready|sign in|offline · /vecteur:ask the cloud agent`. It names
 * no /vecteur:choices: the choices card is off in v8.0 and nothing the account reads says a server makes it (ACC80 T2). */
export function statusText(state, { color = true } = {}) {
  const cloud = CLOUD[state?.cloud] ?? "…";
  const rest = ` · ${projectName(state?.project) || "no project"} · ${cloud} · /vecteur:ask the cloud agent`;
  return color ? `\x1b[38;2;105;215;239m▼\x1b[39m \x1b[1mVecteur\x1b[22m\x1b[2m${rest}\x1b[22m` : `▼ Vecteur${rest}`;
}

export function statusline({ cwd = process.cwd(), env = process.env, now = Date.now(), refresh = spawnRefresh } = {}) {
  const state = readStatus(cwd, env);
  if ((state?.at ?? 0) + FRESH_MS < now && (state?.asked ?? 0) + RETRY_MS < now) {
    try { writeStatus(cwd, { ...state, version: 1, asked: now }, env); refresh(cwd, env); } catch { /* the next paint asks again */ }
  }
  return statusText(state, { color: env.NO_COLOR === undefined });
}

function spawnRefresh(cwd, env) {
  const bin = fileURLToPath(new URL("../bin/vecteur.js", import.meta.url));
  spawn(process.execPath, [bin, "statusline", "--refresh"], { cwd, env: { ...env, VECTEUR_NO_AUTO_UPDATE: "1" }, detached: true, stdio: "ignore" }).unref();
}

const entry = (() => { try { return realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; } })();
if (entry) process.stdout.write(`${statusline()}\n`);
