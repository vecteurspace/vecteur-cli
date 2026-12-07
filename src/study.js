/**
 * The study folder a Vecteur Cloud project hands out (cloud C3; take-away spec r2 §4–§6, C0-DESIGN r2 §5).
 *
 * `vecteur sync <project> [dir]` writes the Project's take-away (the runner composes it: runner/takeaway.py) into a new
 * or empty directory, after checking every member against the manifest it carries, and names what was deleted on the
 * cloud since this computer's last take of that Project. When the Project has a system state (v8.3 row 1e), its page
 * `SYSTEM-STATE.md` comes beside the files, named in the marker as Vecteur's. Nothing goes back: the push left in v8.2 (row 2e). What a
 * folder may hold of the engineer's own (`excludedBy`, `kindOf`, the bounds) stays the one rule for reading a folder.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { CliError } from "./errors.js";
import { readStore, writeStore } from "./store.js";
import { credentialsPath } from "./credentials.js";
import { scanNormalized } from "./exchange.js";
import { SYSTEM_PAGE, systemPage } from "./state.js";

export const OWN = ".vecteur";                       // the take-away's own folder: never the engineer's, never sent
export const PUSH_MAX_BYTES = 16 * 1024 * 1024;      // the backend's material upload cap (fact b: 413 above it)
export const FILES_MAX = 2000;                       // the take-away's own (runner/takeaway.py)
const PATH_MAX = 512;
const WS = ".ve-workspace", MACHINE = /^\.ve-workspace\/(held\.json|waves\.jsonl|interfaces)(\/|$)/;   // the engine's project mark; its own for one computer (its .gitignore)
const EXCLUDED_SEGMENTS = new Map([
  [".git", "version control"], [".venv", "a local environment"], ["node_modules", "a local environment"],
  ["__pycache__", "a cache"], [".pytest_cache", "a cache"], [".mypy_cache", "a cache"], [".ipynb_checkpoints", "a cache"],
  [".ve", "the engine's own history (the cloud keeps its copy)"],
]);
const SECRET_NAMES = [/^\.env(\..*)?$/, /\.(pem|key|p12|pfx|jks|keystore|tfstate|tfvars)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/,
  /^\.(netrc|npmrc|pypirc|git-credentials|pgpass|htpasswd)$/, /^(secrets?|credentials?)(\..*)?$/i,
  /^\.(aws|ssh|kube|docker|gnupg)$/];                // a secret-named folder is excluded whole, never walked
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const fail = (code, message) => { throw new CliError(code, message); };

/** One digest of a folder's content (runner/takeaway.py state_digest): sha256 of [[path, sha256], ...] in path order. */
export function stateDigest(files) {
  const pairs = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(JSON.stringify(pairs));
}

/** A relative POSIX path the store would publish: no absolute, empty, `.` or `..` segment, backslash or control. */
export function safePath(path) {
  return typeof path === "string" && path.length > 0 && path.length <= PATH_MAX && !path.startsWith("/")
    && !/[\\\u0000-\u001f\u007f]/.test(path) && !/^[A-Za-z]:/.test(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

// ---- tar (POSIX ustar, with pax `path` records on read) ------------------------------------------------------------
const octal = (block, at, length) => {
  const text = block.subarray(at, at + length).toString("latin1").replace(/[\0 ]+$/, "").trim();
  if (!/^[0-7]*$/.test(text)) fail("archive_invalid", "A tar header holds a malformed number");
  return text ? parseInt(text, 8) : 0;
};
const field = (block, at, length) => {
  const raw = block.subarray(at, at + length), end = raw.indexOf(0);
  return (end < 0 ? raw : raw.subarray(0, end)).toString("utf8");
};

/** [{path, type: "file" | "dir", bytes}] of an uncompressed tar; links, devices and malformed headers refused. */
export function readTar(buffer) {
  const out = []; let at = 0, pax = null;
  while (at + 512 <= buffer.length) {
    const block = buffer.subarray(at, at + 512);
    if (block.every(byte => byte === 0)) break;
    const sum = octal(block, 148, 8);
    let check = 0; for (let i = 0; i < 512; i++) check += i >= 148 && i < 156 ? 32 : block[i];
    if (sum !== check) fail("archive_invalid", "A tar header checksum is wrong");
    const size = octal(block, 124, 12), type = String.fromCharCode(block[156] || 48);
    const data = buffer.subarray(at + 512, at + 512 + size);
    if (data.length !== size) fail("archive_invalid", "The archive is cut short");
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x" || type === "g") {               // pax records: `<length> <key>=<value>\n`
      if (type === "x") {
        pax = {}; let i = 0;                          // lengths count bytes, so the records are cut as bytes
        while (i < data.length) {
          const space = data.indexOf(0x20, i), length = parseInt(data.subarray(i, space).toString("latin1"), 10);
          if (!(length > 0) || space < 0 || i + length > data.length) fail("archive_invalid", "A pax record is malformed");
          const record = data.subarray(space + 1, i + length - 1).toString("utf8"), eq = record.indexOf("=");
          pax[record.slice(0, eq)] = record.slice(eq + 1); i += length;
        }
      }
      continue;
    }
    const prefix = field(block, 345, 155), name = field(block, 0, 100);
    const path = (pax?.path ?? (prefix ? `${prefix}/${name}` : name)).replace(/\/$/, "");
    pax = null;
    if (type === "0") out.push({ path, type: "file", bytes: Buffer.from(data) });
    else if (type === "5") out.push({ path, type: "dir" });
    else fail("archive_invalid", `The archive holds a member that is not a file or a folder: ${path.slice(0, 200)}`);
  }
  return out;
}

// ---- pull ----------------------------------------------------------------------------------------------------------
function pullsStore(env) { return join(dirname(credentialsPath(env)), "pulls.json"); }

/** The take-away's members, each checked against its manifest; the manifest. */
export function checkTakeaway(buffer, projectId) {
  const members = readTar(buffer), files = {}, own = {}, seen = new Set();
  for (const member of members) {
    if (!safePath(member.path) || seen.has(member.path)) fail("takeaway_invalid", `An unsafe or repeated member name: ${member.path.slice(0, 200)}`);
    seen.add(member.path);
    if (member.type === "file") (member.path.split("/")[0] === OWN ? own : files)[member.path] = member.bytes;
  }
  const raw = own[`${OWN}/manifest.json`];
  if (!raw) fail("takeaway_invalid", "The take-away carries no manifest");
  let manifest;
  try { manifest = JSON.parse(raw.toString("utf8")); } catch { fail("takeaway_invalid", "The manifest is not JSON"); }
  if (manifest?.schema !== "vecteur.takeaway/1" || manifest.project_id !== projectId || typeof manifest.files !== "object") {
    fail("takeaway_invalid", "The manifest is not this Project's take-away");
  }
  const named = Object.keys(manifest.files).sort(), held = Object.keys(files).sort();
  if (named.join("\n") !== held.join("\n")) fail("takeaway_invalid", "The take-away's files differ from its manifest");
  for (const [path, bytes] of Object.entries(files)) {
    if (sha256(bytes) !== manifest.files[path]) fail("takeaway_invalid", `A file's bytes differ from the manifest: ${path.slice(0, 200)}`);
  }
  for (const [path, bytes] of Object.entries(own)) {
    if (path !== `${OWN}/manifest.json` && sha256(bytes) !== manifest.own?.[path]) fail("takeaway_invalid", `${path} differs from the manifest`);
  }
  if (stateDigest(manifest.files) !== manifest.state_digest) fail("takeaway_invalid", "The state digest is not the files'");
  return { files, own, manifest };
}

function emptyTarget(target) {
  let info;
  try { info = fs.lstatSync(target); } catch (error) {
    if (error.code === "ENOENT") { fs.mkdirSync(target, { mode: 0o755 }); return; }
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) fail("output_exists", `refusing to pull into ${target}: it is not a directory`);
  const held = fs.readdirSync(target);
  if (held.length) fail("output_exists", `refusing to pull into ${target}: it holds ${held.length} entr${held.length === 1 ? "y" : "ies"} (pull into a new or empty directory)`);
}

function writeNew(target, path, bytes) {
  const file = join(target, ...path.split("/"));
  if (!resolve(file).startsWith(target + "/")) fail("takeaway_invalid", `A member outside the directory: ${path.slice(0, 200)}`);
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  if (fs.realpathSync(dirname(file)) !== join(fs.realpathSync(target), relative(target, dirname(file)))) {
    fail("takeaway_invalid", `A folder of ${path.slice(0, 200)} is a link`);
  }
  fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o644 });             // O_CREAT|O_EXCL: never an existing file or link
}

export async function pull(client, projectId, into, env = process.env) {
  const target = resolve(into);
  emptyTarget(target);                                                  // refused before a byte is fetched
  const { files, own, manifest } = checkTakeaway(await client.studyTakeaway(projectId), projectId);
  const state = await systemPage(client, projectId);                     // read before a byte is written
  for (const [path, bytes] of [...Object.entries(files), ...Object.entries(own)]) writeNew(target, path, bytes);
  // A Project with a study not at its root (a second one) is a project of studies here as in the cloud: the engine's mark,
  // and the Project's name where the engine reads a project's title, unless the take carries its own layout file.
  const written = {};
  if (Object.keys(files).some(path => path.endsWith("/study.toml"))) {
    fs.mkdirSync(join(target, WS), { recursive: true, mode: 0o755 });
    if (!(`${WS}/layout.toml` in files)) {
      const name = (await client.projectGet(projectId)).name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 128);
      const bytes = Buffer.from(`[project]\ntitle = ${JSON.stringify(name)}\n`);
      writeNew(target, `${WS}/layout.toml`, bytes);
      written[`${WS}/layout.toml`] = sha256(bytes);
    }
  }
  // The Project's system state as a page, Vecteur's (in `written`, never in the take's files); a file of the Project's
  // that bears its name is kept as the Project wrote it.
  let system;
  if (state?.unread) system = { written: false, reason: state.unread };
  else if (state && SYSTEM_PAGE in files) system = { written: false, reason: `the Project holds a file named ${SYSTEM_PAGE}; it is kept as the Project wrote it` };
  else if (state) {
    const bytes = Buffer.from(state.page, "utf8");
    writeNew(target, SYSTEM_PAGE, bytes);
    written[SYSTEM_PAGE] = sha256(bytes);
    system = { path: join(target, SYSTEM_PAGE), as_of_turn: state.as_of_turn, run_id: state.run };
  }
  const pulled = { schema: "vecteur.pulled/1", origin: client.config.origin, project_id: projectId, head: manifest.head,
    state_digest: manifest.state_digest, files: manifest.files, written };
  writeNew(target, `${OWN}/pulled.json`, Buffer.from(JSON.stringify(pulled, null, 1) + "\n"));
  const key = `${client.config.origin} ${projectId}`, store = pullsStore(env);
  const last = (readStore(store) ?? {})[key];
  const deleted = last ? Object.keys(last.files).filter(path => !(path in manifest.files)).sort() : [];
  const changed = last ? Object.keys(manifest.files).filter(path => path in last.files && last.files[path] !== manifest.files[path]).sort() : [];
  writeStore(store, { ...(readStore(store) ?? {}), [key]: { head: manifest.head, state_digest: manifest.state_digest, files: manifest.files } });
  return { directory: target, project_id: projectId, head: manifest.head, state_digest: manifest.state_digest,
    files: Object.keys(files).length, bytes: Object.values(files).reduce((n, b) => n + b.length, 0),
    left_out: manifest.left_out ?? [], since_last_pull: last ? { head: last.head, deleted, changed } : null, ...(system ? { system_state: system } : {}) };
}

// ---- what a folder of the engineer's holds ---------------------------------------------------------------------------
export function excludedBy(path) {
  const parts = path.split("/"), base = parts.at(-1);
  if (parts[0] === OWN) return "the take-away's own folder";
  if (MACHINE.test(path)) return "this computer's own (the engine never shares it)";
  for (const part of parts.slice(0, -1)) {
    if (EXCLUDED_SEGMENTS.has(part)) return EXCLUDED_SEGMENTS.get(part);
    if (SECRET_NAMES.some(pattern => pattern.test(part))) return "inside a folder named as a secret";
  }
  if (EXCLUDED_SEGMENTS.has(base)) return EXCLUDED_SEGMENTS.get(base);
  if (base === "study.state.json") return "derived: the turn's `ve check` writes it";
  if (base === ".DS_Store") return "a cache";
  if (SECRET_NAMES.some(pattern => pattern.test(base))) return "a secret by its name";
  return null;
}

/** "text" (sent), "binary" (never sent), or a credential refusal (CliError secret_suspected, the whole push). */
export function kindOf(bytes, path) {
  scanNormalized(path, `A file name resembles a credential: ${path.slice(0, 200)}; nothing sent`);
  if (bytes.includes(Buffer.from("%PDF-")) || bytes.includes(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return "binary";
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return "binary"; }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return "binary";
  scanNormalized(bytes.toString("latin1"), `Credential-shaped content in ${path.slice(0, 200)}; nothing sent`);
  scanNormalized(text, `Credential-shaped content in ${path.slice(0, 200)}; nothing sent`);
  return "text";
}

export function readPulled(root) {
  const file = join(root, OWN, "pulled.json");
  let info;
  try { info = fs.lstatSync(file); } catch { fail("push_unpulled", `No ${OWN}/pulled.json in ${root}: this folder was not taken with vecteur sync <project>`); }
  if (!info.isFile() || info.isSymbolicLink()) fail("push_unpulled", `${OWN}/pulled.json is not a regular file`);
  let pulled;
  try { pulled = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail("push_unpulled", `${OWN}/pulled.json is not JSON`); }
  if (pulled?.schema !== "vecteur.pulled/1" || typeof pulled.project_id !== "string" || typeof pulled.head !== "string"
      || !/^[0-9a-f]{64}$/.test(pulled.state_digest ?? "") || typeof pulled.files !== "object") {
    fail("push_unpulled", `${OWN}/pulled.json is not a pull marker`);
  }
  return pulled;
}
