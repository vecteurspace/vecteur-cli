/**
 * The study folder that travels (cloud C3; take-away spec r2 §4–§6, C0-DESIGN r2 §5).
 *
 * `vecteur study pull <project> --into <dir>` writes the Project's take-away (the runner composes it:
 * runner/takeaway.py) into a new or empty directory, after checking every member against the manifest it carries,
 * and names what was deleted on the cloud since this computer's last pull of that Project.
 * `vecteur study push <dir>` shows what would be sent; with `--yes` it sends the folder as one archive in a declared
 * push turn (`act {kind: push, digest}`, parent = the head it was pulled at). No cloud turn runs the `ve check` a push
 * is judged by since the engine left it (D-342): the runner refuses every push `push_unavailable`, which this door
 * says in the backend's words (the verb leaves with backlog v8.2 row 2e).
 * `vecteur push <dir> --project <id>` brings in a folder no pull made (first push, FIRST-PUSH-DESIGN): only into a
 * Project with no turn yet, from the marker a pull of that empty Project would write (head none, the empty folder's
 * digest, no file). The runner enforces it under the Project lock (`state_fork`: the parent is not the head;
 * `push_stale`: the folder is not the empty one); a Project with a turn is refused with the way in (`intoProject`).
 * A folder with no `study.toml` is refused before any request: the push turn has no study to check.
 *
 * Policy (fact a): a member is sent when it is UTF-8 text with no control character and no credential-shaped content
 * (exchange.js scan) that changed since the pull or is new, and every `study.toml` (it names the studies the turn
 * checks); derived text (results/, an SVG figure) travels too, since the turn's `ve check` replays every calc against
 * it rather than trusting it. Any other member whose bytes are the ones pulled stays as the cloud holds it ("kept":
 * the push is on the pulled head, so the cloud's bytes are those). A changed or new member that is not text (a
 * workbook, an image, a PDF, any ZIP container) is never sent: a changed picture under figures/ is excluded (derived:
 * its calc redraws it); any other refuses the push by name.
 *
 * Bounds (review finding 6): what can be pulled can be pushed back. The folder is read within the pull's own bounds
 * (runner/takeaway.py FILES_MAX, BYTES_MAX; store ARTIFACT_MAX_BYTES a file; runner/tests/test_push.py holds the
 * figures equal), and the archive, which holds only what changed, within the backend's upload cap.
 * The state document, the engine's history, caches, version control and secret-named files are excluded and never
 * deleted on the cloud.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { CliError } from "./errors.js";
import { readStore, writeStore } from "./store.js";
import { credentialsPath } from "./credentials.js";
import { scanNormalized, selectSource } from "./exchange.js";

export const OWN = ".vecteur";                       // the take-away's own folder: never the engineer's, never sent
export const PUSH_MAX_BYTES = 16 * 1024 * 1024;      // the backend's material upload cap (fact b: 413 above it)
export const FILES_MAX = 2000, BYTES_MAX = 128 * 1024 * 1024, FILE_MAX_BYTES = 64 * 1024 * 1024;   // the pull's own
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

/** An uncompressed ustar of regular files (mtime 0, mode 0644, owner 0), names split into prefix/name as needed. */
export function writeTar(entries) {
  const blocks = [];
  for (const { path, bytes } of entries) {
    const header = Buffer.alloc(512);
    let name = path, prefix = "";
    if (Buffer.byteLength(name) > 100) {
      const cut = path.lastIndexOf("/", 155);
      prefix = cut > 0 ? path.slice(0, cut) : ""; name = cut > 0 ? path.slice(cut + 1) : path;
      if (!prefix || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(name) > 100) {
        fail("push_unsupported", `A path too long for the archive: ${path.slice(0, 200)}`);
      }
    }
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100); header.write("0000000\0", 108); header.write("0000000\0", 116);
    header.write(bytes.length.toString(8).padStart(11, "0") + "\0", 124); header.write("00000000000\0", 136);
    header.write("        ", 148); header.write("0", 156); header.write("ustar\0", 257); header.write("00", 263);
    header.write(prefix, 345, 155, "utf8");
    let sum = 0; for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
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
    left_out: manifest.left_out ?? [], since_last_pull: last ? { head: last.head, deleted, changed } : null };
}

// ---- push ----------------------------------------------------------------------------------------------------------
function excludedBy(path) {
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
function kindOf(bytes, path) {
  scanNormalized(path, `A file name resembles a credential: ${path.slice(0, 200)}; nothing sent`);
  if (bytes.includes(Buffer.from("%PDF-")) || bytes.includes(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return "binary";
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return "binary"; }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return "binary";
  scanNormalized(bytes.toString("latin1"), `Credential-shaped content in ${path.slice(0, 200)}; nothing sent`);
  scanNormalized(text, `Credential-shaped content in ${path.slice(0, 200)}; nothing sent`);
  return "text";
}

function walk(root) {
  const files = [], links = [], excluded = [];
  let total = 0;
  const visit = (rel) => {
    for (const name of fs.readdirSync(join(root, rel)).sort()) {
      const path = rel ? `${rel}/${name}` : name, full = join(root, path), info = fs.lstatSync(full);
      const why = excludedBy(path);                 // an excluded name is never read, whatever it is (a `.venv` link)
      if (why) { excluded.push({ path, why }); continue; }
      if (info.isSymbolicLink()) { links.push(path); continue; }
      if (info.isDirectory()) { visit(path); continue; }
      if (!info.isFile() || info.nlink !== 1) { links.push(path); continue; }
      if (!safePath(path)) fail("push_unsupported", `A name another computer would misread: ${path.slice(0, 200)}`);
      if (files.length >= FILES_MAX) fail("push_too_large", `More than ${FILES_MAX} files`);
      if (info.size > FILE_MAX_BYTES) fail("push_too_large", `${path.slice(0, 200)} is over ${FILE_MAX_BYTES / 2 ** 20} MiB`);
      if ((total += info.size) > BYTES_MAX) fail("push_too_large", `The folder holds over ${BYTES_MAX / 2 ** 20} MiB`);
      const bytes = fs.readFileSync(full);
      files.push({ path, bytes, sha256: sha256(bytes) });
    }
  };
  visit("");
  return { files, links, excluded };
}

/** The folder's paths that differ from what it was taken at (changed, new or deleted); read here, nothing sent. */
export function localChanges(dir) {
  const root = resolve(dir), pulled = readPulled(root), { files } = walk(root), present = new Set(files.map(file => file.path));
  return [...files.filter(file => pulled.files[file.path] !== file.sha256 && !takeWrote(pulled, file)).map(file => file.path),
    ...Object.keys(pulled.files).filter(path => !present.has(path) && !excludedBy(path))].sort();
}

/** A file the take wrote itself (the Project's title), unchanged since: neither the engineer's change nor sent. */
const takeWrote = (pulled, file) => !(file.path in pulled.files) && pulled.written?.[file.path] === file.sha256;

export function readPulled(root) {
  const file = join(root, OWN, "pulled.json");
  let info;
  try { info = fs.lstatSync(file); } catch { fail("push_unpulled", `No ${OWN}/pulled.json in ${root}: name the Project to bring it into (vecteur push <dir> --project <id>), or push a folder made by \`vecteur pull\``); }
  if (!info.isFile() || info.isSymbolicLink()) fail("push_unpulled", `${OWN}/pulled.json is not a regular file`);
  let pulled;
  try { pulled = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail("push_unpulled", `${OWN}/pulled.json is not JSON`); }
  if (pulled?.schema !== "vecteur.pulled/1" || typeof pulled.project_id !== "string" || typeof pulled.head !== "string"
      || !/^[0-9a-f]{64}$/.test(pulled.state_digest ?? "") || typeof pulled.files !== "object") {
    fail("push_unpulled", `${OWN}/pulled.json is not a pull marker`);
  }
  return pulled;
}

/** The marker of a folder no pull made, for a first push into a Project with no turn: what a pull of it would write. */
export function firstMarker(origin, projectId) {
  return { schema: "vecteur.pulled/1", origin, project_id: projectId, head: null, state_digest: stateDigest({}), files: {} };
}

/** Whether the folder holds a pull's marker (anything at `.vecteur/pulled.json`; `readPulled` judges it). */
export function hasMarker(dir) {
  try { fs.lstatSync(join(resolve(dir), OWN, "pulled.json")); return true; } catch { return false; }
}

/** The way into a Project that already has a turn: pull it, put this folder in it as a study folder, push that. */
export function intoProject(projectId, dir) {
  return `Project ${projectId} already has a turn, so this folder cannot be its first state. Bring it in beside the `
    + `Project's study: vecteur pull ${projectId} <new dir>; copy ${dir} into <new dir>/<a folder name>; vecteur push <new dir>`;
}

/** A first push goes only into a Project with no turn (the runner refuses any other: `state_fork`); this read is for
 * the preview and to refuse before the upload. */
export async function refuseUnlessEmpty(client, projectId, root) {
  if ((await client.projectNewestRun(projectId)) !== null) fail("push_project_not_empty", intoProject(projectId, relativeTo(root)));
}

/** What `push` would send, from the folder alone: nothing leaves this computer here. `pulled` is the folder's own marker
 * unless a first push names the empty Project's (`firstMarker`). */
export function preparePush(dir, pulled = readPulled(resolve(dir))) {
  const root = resolve(dir);
  const { files, links, excluded } = walk(root);
  if (links.length) fail("push_unsupported", `Links, hard links and special files are never pushed: ${links.slice(0, 20).join(", ")}`);
  const studies = files.filter(file => file.path.split("/").at(-1) === "study.toml").map(file => dirname(file.path)).sort();
  if (!studies.length) {
    fail("push_no_study", `No study.toml in ${root}: run \`ve init\` first (or \`vecteur\` and ask your agent to make it a study), then push; nothing sent`);
  }
  const sent = [], kept = [], refused = [];
  for (const file of files) {
    const same = pulled.files[file.path] === file.sha256, base = file.path.split("/").at(-1);
    if (takeWrote(pulled, file)) continue;
    if (same && base !== "study.toml") kept.push(file.path);                   // nothing of it leaves this computer
    else if (kindOf(file.bytes, file.path) === "text") sent.push(file);
    else if (file.path.split("/").includes("figures")) excluded.push({ path: file.path, why: "a derived picture: its calc redraws it" });
    else refused.push(file.path);
  }
  if (refused.length) {
    fail("push_unsupported", `Changed or new files that are not text cannot be pushed from the CLI (workbooks, images, PDFs, archives): ${refused.slice(0, 20).join(", ")}`);
  }
  const present = new Set(files.map(file => file.path));
  const deleted = Object.keys(pulled.files).filter(path => !present.has(path) && !excludedBy(path)
    && !excluded.some(row => row.path === path)).sort();
  const changed = sent.filter(file => pulled.files[file.path] && pulled.files[file.path] !== file.sha256).map(file => file.path);
  const added = sent.filter(file => !pulled.files[file.path]).map(file => file.path);
  const push = { schema: "vecteur.push/1", project_id: pulled.project_id, parent: pulled.head, pulled_digest: pulled.state_digest,
    deleted, kept, files: Object.fromEntries(sent.map(file => [file.path, file.sha256])) };
  const archive = writeTar([...sent.map(({ path, bytes }) => ({ path, bytes })),
    { path: `${OWN}/push.json`, bytes: Buffer.from(JSON.stringify(push, null, 1) + "\n") }]);
  if (archive.length > PUSH_MAX_BYTES) fail("push_too_large", `The archive is ${archive.length} bytes; the upload limit is ${PUSH_MAX_BYTES}`);
  return { root, pulled, archive, archive_sha256: sha256(archive), sent: sent.map(file => file.path), changed, added,
    deleted, kept, excluded, studies, hashes: Object.fromEntries(sent.map(file => [file.path, file.sha256])) };
}

/** The fixed ask of a push turn (the runner checks the outcome, never this text). */
export function pushAsk(name) {
  return `Adopt the pushed folder in ./inputs/${name}: delete the files that its member ${OWN}/push.json lists under "deleted", `
    + `unpack every other member over this folder (tar -xf ./inputs/${name} --exclude=${OWN}), then delete ./inputs/${name}. `
    + "Run `ve check` in every study folder it holds, and say what moved.";
}

export async function push(client, prepared) {
  const { pulled, archive, archive_sha256: digest } = prepared;
  if (pulled.origin !== client.config.origin) fail("push_foreign", `This folder was pulled from ${pulled.origin}, not ${client.config.origin}`);
  const name = `push-${digest.slice(0, 12)}.tar`, first = pulled.head === null;
  if (first) await refuseUnlessEmpty(client, pulled.project_id, prepared.root);
  const source = await client.inputAdd(pulled.project_id, archive, "application/x-tar", { sourceName: name });
  const selection = await selectSource(client, pulled.project_id, source);
  // One key per (origin, Project, parent, archive): a retry of the same push is the same admission, never a second turn.
  const requestKey = "push-" + sha256(`${client.config.origin}\n${pulled.project_id}\n${pulled.head ?? "none"}\n${digest}`).slice(0, 40);
  try {
    const ack = await client.runStart(pulled.project_id, pushAsk(name), { requestKey, parentStateHash: pulled.head,
      selections: [selection], act: { kind: "push", digest: pulled.state_digest }, depth: "quick" });
    return { ack, name };
  } catch (error) {                                      // a turn landed between the head read and the admission
    if (first && error?.code === "state_fork") fail("push_project_not_empty", intoProject(pulled.project_id, relativeTo(prepared.root)));
    throw error;
  }
}

/** After a push that was not kept: when the Project's folder is still the one pulled, the marker moves to the head the
 * refused turn left, so the same folder can be fixed and pushed again. */
export async function afterRefusal(client, prepared, runStateHash) {
  const { manifest } = checkTakeaway(await client.studyTakeaway(prepared.pulled.project_id), prepared.pulled.project_id);
  if (manifest.state_digest !== prepared.pulled.state_digest || manifest.head !== runStateHash) return { unchanged: manifest.state_digest === prepared.pulled.state_digest, moved: false, head: manifest.head };
  const own = join(prepared.root, OWN), file = join(own, "pulled.json"), temporary = `${file}.${process.pid}.tmp`;
  try { fs.mkdirSync(own, { mode: 0o755 }); } catch (error) { if (error.code !== "EEXIST") throw error; }   // a first push's folder
  const ownInfo = fs.lstatSync(own);
  if (!ownInfo.isDirectory() || ownInfo.isSymbolicLink()) fail("push_unpulled", `${OWN} is not a directory`);
  fs.writeFileSync(temporary, JSON.stringify({ ...prepared.pulled, head: manifest.head }, null, 1) + "\n", { flag: "wx", mode: 0o644 });
  fs.renameSync(temporary, file);
  return { unchanged: true, moved: true, head: manifest.head };
}

/** After a push that was kept (friction 10): the folder is the Project's again. The marker moves to the kept head and the
 * Project's state, each file sent from here counted as shared (the cloud's rerun may rewrite its generated files: they are
 * the Project's, not this computer's), so "Yours, not shared yet" drops to what was not sent and `sync` no longer says the
 * Project moved. Unchanged when the head read is not the kept one (another member's turn landed since). */
export async function afterKept(client, prepared, runStateHash) {
  const { manifest } = checkTakeaway(await client.studyTakeaway(prepared.pulled.project_id), prepared.pulled.project_id);
  if (manifest.head !== runStateHash) return { moved: false, head: manifest.head };
  const files = { ...manifest.files };
  for (const [path, sha] of Object.entries(prepared.hashes ?? {})) if (path in files) files[path] = sha;
  for (const path of prepared.kept ?? []) if (path in files && prepared.pulled.files[path]) files[path] = prepared.pulled.files[path];
  const own = join(prepared.root, OWN), file = join(own, "pulled.json"), temporary = `${file}.${process.pid}.tmp`;
  try { fs.mkdirSync(own, { mode: 0o755 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const ownInfo = fs.lstatSync(own);
  if (!ownInfo.isDirectory() || ownInfo.isSymbolicLink()) fail("push_unpulled", `${OWN} is not a directory`);
  fs.writeFileSync(temporary, JSON.stringify({ ...prepared.pulled, head: manifest.head, state_digest: manifest.state_digest, files }, null, 1) + "\n",
    { flag: "wx", mode: 0o644 });
  fs.renameSync(temporary, file);
  return { moved: true, head: manifest.head };
}

/** What a push that was not kept says: the turn's end as the record gives it, and the Project's folder only as
 * `afterRefusal` read it ("unchanged" only when it says so; not verified when it could not read). */
export function notKeptWords(runId, run, after) {
  const defect = run.events?.at(-1)?.payload?.defect;
  const end = run.terminal === "failed" && defect === "push_refused"
    ? "the turn's check did not keep every pushed study (not checked, not passing, or the archive left in the folder)"
    : `the turn ended ${run.terminal}${defect && defect !== run.terminal ? ` (${defect})` : ""}`;
  const folder = after?.unchanged === true
    ? "the Project's folder is unchanged" + (after.moved ? `; this folder now names head ${after.head}: fix it and push again`
      : `, but its head moved past this push (${after.head}): pull again into a new directory`)
    : after?.unchanged === false
      ? "the Project's folder changed since this pull: pull again into a new directory"
      : `whether the Project's folder changed is not verified${after?.error ? ` (${after.error})` : ""}: pull again before pushing`;
  return `\nPush not kept (Run ${runId}: ${end}): ${folder}.\n`;
}

export function relativeTo(path) { return relative(process.cwd(), path) || "."; }
