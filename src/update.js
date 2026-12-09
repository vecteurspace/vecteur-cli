import { constants, accessSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, renameSync, unlinkSync, writeFileSync, openSync, closeSync, fsyncSync, statfsSync } from "node:fs";
import { dirname, join, resolve, delimiter } from "node:path";
import { hostname, constants as os } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { CliError, VecteurClient, resolveOrigin } from "./client.js";
import { preferences, savePreferences } from "./preferences.js";
import { terminalText } from "./format.js";
import { credentialsPath } from "./credentials.js";
import { writeStore, readStore } from "./store.js";

const run = promisify(execFile), REGISTRY = "https://registry.npmjs.org", PACKAGE = "@vecteur/cli";
const ownRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = root => JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const fail = (code, text) => { throw new CliError(code, text); };
const MAX_BYTES = 512 * 1024 * 1024;
const official = origin => origin === "https://vecteur.space";
const versionCompare = (a, b) => {
  const aa = a.split(".").map(Number), bb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return 0;
};
function owned(path, directory = false) {
  const stat = lstatSync(path);
  return (!directory || stat.isDirectory()) && !stat.isSymbolicLink()
    && (!process.getuid || stat.uid === process.getuid()) && !(stat.mode & 0o022);
}
function pathBinary(env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const file = resolve(dir, process.platform === "win32" ? "vecteur.cmd" : "vecteur");
    try { accessSync(file, constants.X_OK); return file; } catch {}
  }
  return null;
}
/** Inspect paths only. Never execute the other PATH binary, even for its version. */
export function installation({ entry = process.argv[1], env = process.env, root = ownRoot } = {}) {
  const launcher = resolve(entry), realEntry = realpathSync(launcher), pkg = manifest(root);
  const pointer = lstatSync(launcher);
  const identity = [pointer.dev, pointer.ino, pointer.mtimeMs, pointer.size];
  let path = pathBinary(env), pathVersion = null;
  try { const other = manifest(resolve(dirname(realpathSync(path)), "..")); if (other.name === PACKAGE) pathVersion = other.version; } catch {}
  const parent = dirname(launcher);
  // The pointer is outside every immutable npm generation. A direct JS path is never replaced.
  const prefix = parent.endsWith("/node_modules/.bin") ? resolve(parent, "../..")
    : parent.endsWith("/bin") ? dirname(parent) : null;
  let reason = "Direct script or unmanaged installation; use its package manager";
  if (launcher.includes("/.vecteur-updates/generation-")) reason = "Launch this installation through its original launcher; retained generation files stay immutable";
  else if (process.platform === "win32") reason = "Windows launcher recovery has not been qualified; use npm explicitly";
  else if (process.env.NODE_OPTIONS || process.env.NODE_PATH || process.execArgv.length) reason = "Custom Node options/loaders: automatic replacement is unavailable";
  else if (prefix && lstatSync(launcher).isSymbolicLink() && realEntry === join(realpathSync(root), "bin/vecteur.js")) {
    try {
      if (!owned(parent, true) || !owned(prefix, true) || !owned(realEntry) || !owned(root, true)) throw new Error();
      accessSync(parent, constants.W_OK); accessSync(prefix, constants.W_OK);
      reason = "";
    } catch { reason = "Installation is not a writable, user-owned npm prefix"; }
  }
  const key = createHash("sha256").update(launcher).digest("hex");
  return { launcher, realEntry, identity, root, prefix, version: pkg.version, channel: pkg.vecteur?.channel ?? "unknown", node: process.execPath,
    path, pathVersion, reason, qualified: !reason, key };
}
export function installationText(info) {
  return [`Running: ${info.launcher} (${info.version})`, `Resolved: ${info.realEntry}`, `Node: ${info.node}`,
    info.path && info.path !== info.launcher ? `PATH: ${info.path} (${info.pathVersion ?? "version unknown"}); updating it does not change the running installation.` : "PATH selects this launcher.",
    info.pathVersion && info.pathVersion !== info.version ? `To use the PATH installation: ${quote(info.path)}` : "",
    info.reason || "Update layout: npm launcher with retained immutable generations"].filter(Boolean).join("\n");
}
function manualRecovery(plan) {
  const { info, release } = plan;
  if (info.pathVersion && info.pathVersion === (release.cli?.version ?? release.requiredVersion) && info.path !== info.launcher) return `Launch the matching installed CLI: ${quote(info.path)}`;
  if (!release.cli) return "Use /offline to keep drafting; this older origin supplies no structured update pin.";
  if (!info.prefix) return `Unmanaged checkout: use its build/package instructions. Offline launch: ${quote(info.launcher)} --offline`;
  const global = dirname(info.launcher).endsWith("/bin");
  return `Manual npm recovery for this prefix (close its clients first): npm install ${global ? "--global " : ""}--prefix ${quote(info.prefix)} --ignore-scripts --registry ${REGISTRY} ${PACKAGE}@${release.cli.version}`;
}
const prefKey = (info, origin) => `${info.key}:${origin}`;
export async function updatePreference(session) {
  const info = installation({ env: session.env });
  const mode = await session.choose(`Updates for ${info.launcher} at ${session.origin}`, [
    { label: "Install verified upgrades in the background for the next start (default)", value: "auto" },
    { label: "Tell me when one is available; install it with /update", value: "ask" },
    { label: "Off — check only with /update", value: "off" },
  ]);
  const prefs = preferences(session.env);
  savePreferences({ updates: { ...prefs.updates, [prefKey(info, session.origin)]: mode } }, session.env);
  session.message(`Updates: ${mode}${mode === "auto" && info.reason ? `; deferred: ${info.reason}` : ""}.`);
}
export async function checkUpdate({ origin, env = process.env, release, force = false, entry, root } = {}) {
  const info = installation({ env, entry, root });
  origin = resolveOrigin(env, undefined, origin);
  const cache = join(dirname(credentialsPath(env)), `release-${createHash("sha256").update(origin).digest("hex")}.json`);
  if (!release && !force) {
    const saved = readStore(cache);
    if (saved?.origin === origin && saved.at <= Date.now() && Date.now() - saved.at < 86_400_000) release = saved.release;
  }
  release ??= await new VecteurClient({ origin, timeout: 5_000 }).readiness();
  if (release.compatible) writeStore(cache, { origin, at: Date.now(), release });
  else { try { unlinkSync(cache); } catch (error) { if (error.code !== "ENOENT") throw error; } }
  const cli = release.cli;
  const reason = !official(origin) ? "Custom origin: executable acquisition is disabled"
    : !cli?.integrity || cli.channel !== "stable" ? "This origin has no published, integrity-pinned stable package"
      : info.reason;
  return { info, origin, release, reason, mode: autoMode({ env, info, origin }),
    needed: !!cli && (!release.compatible || cli.version !== info.version),
    upgrade: !!cli && versionCompare(cli.version, info.version) > 0 };
}
function cleanEnvironment(directory) {
  // npm sees no Vecteur token, npm token, user config, custom loader or proxy.
  return { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, SystemRoot: process.env.SystemRoot,
    npm_config_registry: REGISTRY, npm_config_userconfig: join(directory, "empty.npmrc"),
    npm_config_globalconfig: join(directory, "empty-global.npmrc"), npm_config_cache: join(directory, "cache"),
    npm_config_ignore_scripts: "true", npm_config_umask: "077", npm_config_audit: "false", npm_config_fund: "false" };
}
function syncDirectory(path) { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function unchanged(info) {
  const stat = lstatSync(info.launcher);
  return stat.isSymbolicLink() && JSON.stringify([stat.dev, stat.ino, stat.mtimeMs, stat.size]) === JSON.stringify(info.identity)
    && realpathSync(info.launcher) === info.realEntry;
}
export function inspectGeneration(directory) {
  const root = realpathSync(directory); let bytes = 0;
  function visit(path) {
    for (const name of readdirSync(path)) {
      const file = join(path, name), stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        const target = realpathSync(file);
        if (!target.startsWith(root + "/")) fail("update_closure", "A generation symlink escapes its dependency closure");
      } else if (stat.isDirectory()) visit(file);
      else if (!stat.isFile() || !owned(file)) fail("update_closure", "Unsafe package file ownership or type");
      else bytes += stat.size;
      if (bytes > MAX_BYTES) fail("update_storage", "Update generation exceeds 512 MiB; existing launchers are unchanged");
    }
  }
  visit(root); return bytes;
}
export function activateLauncher(launcher, target) {
  const temporary = `${launcher}.${randomUUID()}.tmp`;
  try { symlinkSync(target, temporary); renameSync(temporary, launcher); syncDirectory(dirname(launcher)); }
  finally { try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; } }
}
/** The lock serializes pointer writers; readers retain their original real module paths forever. */
export async function stageUpdate(plan, { signal, progress = () => {}, registryWait = 10_000, npmWait = 180_000 } = {}) {
  if (plan.reason) fail("update_unavailable", plan.reason);
  const { info, release } = plan, cli = release.cli;
  const directory = join(info.prefix, ".vecteur-updates");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!owned(directory, true)) fail("update_permissions", "Update directory must be private and owned by you");
  const lock = join(directory, "install.lock");
  const fd = takeLock(lock);
  writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), launcher: info.launcher })); fsyncSync(fd);
  let stage;
  try {
    if (!unchanged(info)) fail("update_changed", "Another process changed this launcher; check again");
    prune(directory, info);
    // Never delete a possibly-live generation to make room.
    if (readdirSync(directory).filter(name => name.startsWith("generation-")).length >= 5) fail("update_storage", `Five generations retained in ${directory}; inspect inactive generations before another update`);
    const retained = readdirSync(directory).filter(name => name.startsWith("generation-")).reduce((n, name) => n + inspectGeneration(join(directory, name)), 0);
    const disk = statfsSync(directory);
    if (retained > 2 * MAX_BYTES || disk.bavail * disk.bsize < MAX_BYTES) fail("update_storage", "Not enough space for a verified generation and rollback; old bytes retained");
    stage = join(directory, `generation-${cli.version}-${randomUUID()}`);
    mkdirSync(stage, { mode: 0o700 });
    writeFileSync(join(stage, STAGING), "", { mode: 0o600 });            // removed only at activation: a failed or killed staging keeps it
    writeFileSync(join(stage, "empty.npmrc"), "", { mode: 0o600 }); writeFileSync(join(stage, "empty-global.npmrc"), "", { mode: 0o600 });
    const env = cleanEnvironment(stage);
    // npm gives some files the process umask, not npm_config_umask (its .package-lock.json, the bin's mode): under a
    // group-writable umask (002, Ubuntu's default) every real generation failed the ownership check below.
    const npm = async args => {
      const umask = process.umask(0o077);
      try { return (await run("npm", args, { cwd: stage, env, signal, timeout: npmWait, maxBuffer: 8 * 1024 * 1024 })).stdout; }
      finally { process.umask(umask); }
    };
    const npmVersion = (await npm(["--version"])).trim();
    if (!/^12\.\d+\.\d+$/.test(npmVersion) || (await npm(["config", "get", "include-attestations"])).trim() !== "false") fail("update_npm_unsupported", "This adapter requires npm 12 with verified attestation output; update npm explicitly through your Node manager");
    const metadataSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(registryWait)]);
    const metadataResponse = await fetch(`${REGISTRY}/@vecteur%2fcli/${cli.version}`, { redirect: "error", signal: metadataSignal });
    if (!metadataResponse.ok) fail("update_unpublished", "The required CLI package is not published");
    let metadataBytes = 0; const chunks = [];
    for await (const chunk of metadataResponse.body) {
      metadataBytes += chunk.length;
      if (metadataBytes > 2 * 1024 * 1024) fail("update_metadata", "Registry metadata exceeds the size limit");
      chunks.push(chunk);
    }
    const metadata = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (metadata.name !== PACKAGE || metadata.version !== cli.version || metadata.dist?.integrity !== cli.integrity
        || !metadata.dist.attestations || !metadata.dist.signatures?.length) fail("update_provenance", "Published package lacks matching integrity, signatures or provenance; installation kept");
    writeFileSync(join(stage, "package.json"), JSON.stringify({ private: true, dependencies: { [PACKAGE]: cli.version } }), { mode: 0o600 });
    progress("Resolving the signed npm dependency closure");
    await npm(["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--registry", REGISTRY]);
    const lockfile = JSON.parse(readFileSync(join(stage, "package-lock.json"), "utf8"));
    const packages = Object.entries(lockfile.packages ?? {}).filter(([path]) => path);
    if (!packages.length || packages.length > 200) fail("update_closure", "Unexpected dependency closure");
    for (const [path, item] of packages) {
      if (!path.startsWith("node_modules/") || path.includes("..") || item.link || !/^https:\/\/registry\.npmjs\.org\//.test(item.resolved ?? "")
          || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity ?? "")) fail("update_closure", "Dependency closure contains an untrusted source or missing integrity");
    }
    if (lockfile.packages["node_modules/@vecteur/cli"]?.integrity !== cli.integrity) fail("update_integrity", "Resolved package differs from the origin pin");
    progress("Downloading and verifying package signatures and provenance");
    await npm(["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--registry", REGISTRY]);
    const audit = JSON.parse(await npm(["audit", "signatures", "--json", "--include-attestations", "--registry", REGISTRY]));
    if (audit.invalid?.length || audit.missing?.length || !audit.verified?.some(row => row.name === PACKAGE && row.version === cli.version && row.registry?.replace(/\/$/, "") === REGISTRY && row.attestations)) fail("update_provenance", "npm did not verify this CLI's release provenance");
    inspectGeneration(join(stage, "node_modules"));
    const root = join(stage, "node_modules/@vecteur/cli"), pkg = manifest(root);
    if (pkg.name !== PACKAGE || pkg.version !== cli.version || pkg.bin?.vecteur !== "bin/vecteur.js"
        || pkg.vecteur?.updateProtocol !== 1 || pkg.vecteur?.channel !== cli.channel) fail("update_package", "Staged package has an unexpected entrypoint or release channel");
    const source = readFileSync(join(root, "src/contract.js"), "utf8");
    if (!source.includes(`export const OWNER_CONTRACT_IDENTITY = ${JSON.stringify(cli.contract)};`)) fail("update_contract", "Staged package does not match the origin contract");
    const entry = join(root, "bin/vecteur.js");
    // This is the first execution of newly acquired code, after npm's verification.
    const probe = await run(process.execPath, [entry, "--version"], { cwd: stage, env, signal, timeout: 10_000 });
    if (probe.stdout.trim() !== `vecteur ${cli.version}`) fail("update_version", "Staged CLI did not pass its version/Node check");
    const ready = await new VecteurClient({ origin: plan.origin, timeout: 5_000 }).readiness(signal);
    if (ready.contract !== cli.contract || ready.cli?.version !== cli.version || ready.cli?.integrity !== cli.integrity) fail("update_release_changed", "The origin changed its release during download; check again");
    const receipt = { origin: plan.origin, launcher: info.launcher, previous: info.realEntry, target: entry, version: cli.version, contract: cli.contract };
    // Recovery is self-contained and independent of the replacement or any npm dependency.
    const recovery = join(directory, "recover.mjs");
    receipt.recovery = recovery;
    writeStore(join(directory, "activation.json"), receipt);
    writeFileSync(recovery, `import {readFileSync,symlinkSync,renameSync,lstatSync,readlinkSync,openSync,closeSync,writeFileSync,fsyncSync,unlinkSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
${syncDirectory.toString()}
${activateLauncher.toString()}
${rollbackLauncher.toString()}
const r=JSON.parse(readFileSync(new URL('./activation.json',import.meta.url)));rollbackLauncher(r);console.log('Restored '+r.previous);
`, { mode: 0o600 });
    if (signal?.aborted) fail("update_cancelled", "Update cancelled before activation");
    if (!unchanged(info)) fail("update_changed", "Launcher changed during staging; original bytes retained");
    progress("Activating the verified CLI; previous package bytes remain available");
    unlinkSync(join(stage, STAGING));
    activateLauncher(info.launcher, entry);
    return { ...receipt, recovery, directory };
  } catch (error) {
    // No node_modules tree is ever overwritten; failures before pointer activation are inert, and their staging is removed.
    if (stage && existsSync(join(stage, STAGING))) try { rmSync(stage, { recursive: true, force: true }); } catch { /* pruned by the next update */ }
    if (error instanceof CliError) throw error;
    throw new CliError("update_failed", `Update did not complete; original package bytes retained. ${error.code ?? error.name}`);
  } finally { closeSync(fd); unlinkSync(lock); }
}
export async function interactiveUpdate(session, { check = false } = {}) {
  if (session.offline) { session.message("Offline: no update request was made. /resume reconnects."); return; }
  if (session.busy || session.prompt || session.loginChallenge || session.run?.open || session.registry?.state().pendingRun || session.registry?.state().pendingCreate) {
    session.message("Update deferred until the Run, login or unresolved submission is finished; your draft stays here.");
    return;
  }
  const plan = await checkUpdate({ origin: session.origin, env: session.env, force: true });
  if (session.closed || session.offline) return;
  if (check || !plan.needed || plan.reason) {
    session.message(`${installationText(plan.info)}\n${plan.release.cli || plan.release.requiredVersion ? `Origin requires ${plan.release.cli?.version ?? plan.release.requiredVersion}.` : "Origin does not publish update metadata."}\n${plan.reason || (plan.needed ? "Update available." : "This installation matches the origin.")}\n${plan.reason ? manualRecovery(plan) : ""}`);
    return;
  }
  const action = await session.choose(
    `${plan.upgrade ? "Update" : "Switch"} this installation ${plan.info.version} → ${plan.release.cli.version}? Draft saved; pending files must be reselected.`, [
      { label: "Update and continue", value: "once" }, { label: "Keep this installation updated automatically", value: "auto" },
      { label: "Keep drafting here", value: "later" },
    ]);
  if (action === "later") return;
  if (action === "auto") {
    const prefs = preferences(session.env);
    savePreferences({ updates: { ...prefs.updates, [prefKey(plan.info, session.origin)]: "auto" } }, session.env);
  }
  await session.transition(async () => {
    if (session.run?.open || session.offline || session.registry?.state().pendingRun || session.registry?.state().pendingCreate) fail("update_deferred", "Session changed; update deferred");
    session.registry?.saveDraft(session.draft, session.workflow);
    const receipt = await stageUpdate(plan, { signal: session.lifecycle.signal, progress: text => { session.status = text; session.change(); } });
    session.restart = { receipt, args: ["--origin", session.origin, ...(session.noBrowser ? ["--no-browser"] : []), ...(session.terminalFlags ?? [])], env: session.env, cwd: session.cwd };
    session.message(`Verified CLI ${receipt.version} activated. Restarting; no ask is sent. Recovery: ${quote(process.execPath)} ${quote(receipt.recovery)}`);
    session.close();
  });
}
export function rollbackLauncher(receipt) {
  const lock = join(dirname(receipt.recovery), "install.lock");
  let fd;
  try { fd = openSync(lock, "wx", 0o600); }
  catch { throw new Error(`Recovery deferred: another updater owns ${lock}`); }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, launcher: receipt.launcher })); fsyncSync(fd);
    if (!lstatSync(receipt.launcher).isSymbolicLink() || resolve(dirname(receipt.launcher), readlinkSync(receipt.launcher)) !== receipt.target) throw new Error("Recovery refused: another process changed the launcher");
    activateLauncher(receipt.launcher, receipt.previous);
  } finally { closeSync(fd); unlinkSync(lock); }
}
export async function restartUpdate({ receipt, args, env, cwd }) {
  const nonce = randomUUID();
  const child = spawn(process.execPath, [receipt.launcher, ...args], { cwd,
    env: { ...env, VECTEUR_UPDATE_SESSION: nonce, [GUARD]: receipt.version }, stdio: ["inherit", "inherit", "inherit", "ipc"] });
  return new Promise(resolveExit => {
    let ready = false, finished = false, killTimer;
    const timer = setTimeout(() => {
      if (ready) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => { child.kill("SIGKILL"); finish(1); }, 2_000);
    }, 20_000);
    child.on("message", value => {
      if (!finished && !killTimer && value?.type === "vecteur-ready" && value.nonce === nonce && value.version === receipt.version
          && value.contract === receipt.contract && value.origin === receipt.origin) {
        ready = true; clearTimeout(timer); child.disconnect();
        process.stderr.write(`Updated to Vecteur ${receipt.version}; origin compatibility confirmed.\n`);
      }
    });
    const finish = code => {
      if (finished) return; finished = true; clearTimeout(timer); clearTimeout(killTimer);
      if (!ready) {
        try { rollbackLauncher(receipt); process.stderr.write(`Restart was not verified; previous launcher restored. Run ${quote(receipt.launcher)} --offline to recover your draft.\n`); }
        catch (error) { process.stderr.write(terminalText(`${error.message}; recovery: ${quote(process.execPath)} ${quote(receipt.recovery)}\n`)); }
      }
      resolveExit(ready ? code ?? 1 : 1);
    };
    child.once("error", () => finish(1)); child.once("exit", finish);
  });
}
export async function updateCommand(options) {
  const plan = await checkUpdate({ origin: options.origin, force: true });
  process.stdout.write(terminalText(`${installationText(plan.info)}\n${plan.release.cli || plan.release.requiredVersion ? `Origin requires ${plan.release.cli?.version ?? plan.release.requiredVersion}.` : "No release metadata."}\n${plan.reason || "Verified update can be staged with --yes."}\n${plan.reason ? manualRecovery(plan) : ""}\n`));
  if (options.check) return;
  if (!options.yes) fail("update_confirmation", "Use vecteur update --check or explicitly pass --yes to change this launcher");
  if (plan.needed) {
    const receipt = await stageUpdate(plan);
    process.stdout.write(terminalText(`Activated ${receipt.version}. Launch ${quote(receipt.launcher)}. Recovery: ${quote(process.execPath)} ${quote(receipt.recovery)}\n`));
  }
}

/*
 * Automatic updates (owner, 5 Dec: "it shall auto-upgrade like claude/codex does => 0 friction objective"). Every install
 * goes through stageUpdate above, unchanged: the origin's integrity pin, npm's signatures and provenance, the staged
 * probe, the atomic launcher switch. What is new is only when it runs and what the person sees:
 * - a start (bare vecteur, -p and tabs on a terminal) spawns a detached check at most every four hours; a newer release
 *   is installed for the next start, and the cloud terminal's footer says `Updated to X · restart to use it`;
 * - an error a newer release fixes (UPDATE_FIXES) installs it at once and runs the same command again, once, for a person
 *   at a terminal only (never under CI, a pipe, root or sudo) and never after the origin admitted a Run;
 * - an installation stageUpdate may not replace gets one dim line a day with the command that updates it.
 * Off: --no-auto-update, VECTEUR_NO_AUTO_UPDATE=1, or /config updates → Off.
 */
/** The refusals a newer release of the origin fixes: the contract this client speaks, or the wire it reads. */
export const UPDATE_FIXES = new Set(["client_outdated", "wire_version_unsupported", "event_kind_unknown", "terminal_state_unknown"]);
const REFUSED_BEFORE_WORK = new Set(["client_outdated"]);           // the origin admitted nothing: running it again is safe
const READ_ONLY = new Set(["run_get", "run_events", "run_export", "artifact_get", "project_list", "project_get", "whoami", "workflow_list", "workflow_show"]);
const GUARD = "VECTEUR_AUTO_UPDATED", WORKER = "--vecteur-auto-update", STAGING = "staging";
const CHECK_EVERY = 4 * 3_600_000, NOTE_EVERY = 86_400_000, RETAIN = 3 * 86_400_000;
// A person waits on the refused command: the registry answers within 5 s and each npm step ends within 30 s, or the real
// error is shown. The background worker keeps stageUpdate's own bounds (10 s, 180 s).
const FOREGROUND_WAIT = { registryWait: 5_000, npmWait: 30_000 };
const autoPath = env => join(dirname(credentialsPath(env)), "auto-update.json");
function readAuto(env) { try { const value = readStore(autoPath(env)); return value?.version === 1 ? value : { version: 1 }; } catch { return { version: 1 }; } }
function writeAuto(env, patch) { try { writeStore(autoPath(env), { ...readAuto(env), ...patch, version: 1 }); } catch { /* never fails a start */ } }

/** "auto" (the default), "ask" (say it, install with /update) or "off"; the flag and the variable turn it off. */
export function autoMode({ env = process.env, flag = false, info, origin } = {}) {
  if (flag || ![undefined, "", "0"].includes(env.VECTEUR_NO_AUTO_UPDATE)) return "off";
  try { return preferences(env).updates[prefKey(info, origin)] ?? "auto"; } catch { return "off"; }
}

/** The version the launcher starts now when an update (ours, or npm's) replaced the running one. */
function installedVersion(info) {
  try {
    const real = realpathSync(info.launcher);
    if (real === join(realpathSync(info.root), "bin/vecteur.js")) return null;
    const pkg = manifest(resolve(dirname(real), ".."));
    return pkg.name === PACKAGE && versionCompare(pkg.version, info.version) > 0 ? pkg.version : null;
  } catch { return null; }
}

/** The one line that updates an installation this CLI may not replace. */
export function manualCommand(info, version) {
  const spec = `${PACKAGE}@${version}`;
  if (!info.prefix || !lstatSync(info.launcher).isSymbolicLink()) return `npm install --global ${spec}`;   // a direct script
  let writable = true; try { accessSync(info.prefix, constants.W_OK); } catch { writable = false; }
  const global = dirname(info.launcher).endsWith("/bin");
  const where = !global ? `--prefix ${quote(info.prefix)}` : info.prefix === dirname(dirname(process.execPath)) ? "--global" : `--global --prefix ${quote(info.prefix)}`;
  return `${writable ? "" : "sudo "}npm install ${where} ${spec}`;
}

/** An installer lock whose writer died on this host: a killed update, whose staging was never activated. */
function takeLock(lock) {
  const busy = () => fail("update_locked", `Another updater owns ${lock}; inspect it after a crash before removing it`);
  try { return openSync(lock, "wx", 0o600); } catch { /* held, or left by a dead writer */ }
  let before;
  try {
    before = readFileSync(lock, "utf8"); const { pid, host } = JSON.parse(before);
    if (host !== hostname() || !Number.isInteger(pid)) busy();
    try { process.kill(pid, 0); busy(); } catch (error) { if (error.code !== "ESRCH") throw error; }
  } catch (error) { if (error instanceof CliError) throw error; busy(); }
  const moved = `${lock}.${randomUUID()}`;
  try { renameSync(lock, moved); } catch { busy(); }
  if (readFileSync(moved, "utf8") !== before) { try { linkSync(moved, lock); } catch { /* a third writer */ } unlinkSync(moved); busy(); }
  unlinkSync(moved);
  try { return openSync(lock, "wx", 0o600); } catch { return busy(); }
}

/**
 * Under the lock: a staging no one finished (it keeps its marker) is removed, and so is an activated generation that is
 * neither the launcher's nor the one before it and is older than three days, so updates never stop at five generations.
 */
function prune(directory, info) {
  const root = `${realpathSync(directory)}/`;
  const owner = path => { try { path = realpathSync(path); } catch { /* gone */ } return path.startsWith(root) ? root + path.slice(root.length).split("/")[0] : null; };
  const keep = new Set([owner(info.launcher), owner(info.realEntry), owner(ownRoot)]);
  try { const receipt = readStore(join(directory, "activation.json")); keep.add(owner(receipt?.previous ?? "")); keep.add(owner(receipt?.target ?? "")); } catch { /* none */ }
  for (const name of readdirSync(directory).filter(name => name.startsWith("generation-"))) {
    const path = root + name;
    if (keep.has(path)) continue;
    if (existsSync(join(path, STAGING)) || Date.now() - statSync(path).mtimeMs > RETAIN) rmSync(path, { recursive: true, force: true });
  }
}

/** Which starts check in the background: a person's start at a terminal; never a script, doctor, update or the MCP server. */
export const startsAutoUpdate = (kind, terminal) => !!terminal && ["door", "print", "tabs"].includes(kind);

/**
 * At a start: a detached check, at most every four hours, that installs a newer release for the next start. Never waits.
 * Returns what it started: { mode: "install" }, or { mode: "say", command } for an installation it may not replace (the
 * check only records the line that updates it; `command` is that line), or null when it started nothing.
 */
export function startAutoUpdate({ env = process.env, origin, flag = false, entry = process.argv[1], root, force = false, start = spawn } = {}) {
  try {
    // A refusal forces the check, still at most every two minutes (an MCP agent may retry a tool many times).
    if (Date.now() - (readAuto(env).checkedAt ?? 0) < (force ? 120_000 : CHECK_EVERY)) return null;
    const info = installation({ env, entry, root });
    origin = resolveOrigin(env, undefined, origin);
    if (!official(origin) || autoMode({ env, flag, info, origin }) === "off") return null;
    writeAuto(env, { checkedAt: Date.now() });
    // The worker runs without this process's Node options, so it carries their verdict: only say how, then.
    const mode = info.reason ? "say" : "install";
    const child = start(process.execPath, [fileURLToPath(import.meta.url), WORKER, info.launcher, origin, mode],
      { detached: true, stdio: "ignore", env, cwd: dirname(autoPath(env)) });
    child.once("error", () => {}); child.unref();
    return mode === "install" ? { mode } : { mode, command: readAuto(env).available?.command ?? manualCommand(info, "latest") };
  } catch { return null; }
}

/** The detached check: install the newer release, or remember the line that says how. Silent offline. */
export async function autoUpdateWorker({ launcher, origin, env = process.env, install = true, root } = {}) {
  let plan;
  try { plan = await checkUpdate({ origin, env, force: true, entry: launcher, root }); } catch { return null; }
  const cli = plan.release.cli;
  if (!cli || !plan.upgrade || plan.info.channel !== cli.channel || plan.mode === "off") { writeAuto(env, { available: null }); return null; }
  if (plan.reason || !install || plan.mode === "ask") {
    writeAuto(env, { available: { version: cli.version, command: plan.reason || !install ? manualCommand(plan.info, cli.version) : "/update" } });
    return null;
  }
  try {
    const receipt = await stageUpdate(plan);
    writeAuto(env, { available: null, installed: { version: receipt.version, at: Date.now() } });
    return receipt;
  } catch (error) {
    writeAuto(env, { available: { version: cli.version, command: manualCommand(plan.info, cli.version), failed: error.code ?? "update_failed" } });
    return null;
  }
}

/** The footer's dim line: an update waiting for a restart; else, once a day, how to update an installation we may not replace. */
export function autoUpdateNote({ env = process.env, entry = process.argv[1], root, now = Date.now() } = {}) {
  try {
    const info = installation({ env, entry, root }), installed = installedVersion(info);
    if (installed) return `Updated to ${installed} · restart to use it`;
    const state = readAuto(env), available = state.available;
    if (!available || versionCompare(available.version, info.version) <= 0 || now - (state.notedAt ?? 0) < NOTE_EVERY) return null;
    writeAuto(env, { notedAt: now });
    return `Vecteur ${available.version} is available · ${available.command}`;
  } catch { return null; }
}

/**
 * A command refused with an error a newer release fixes: install it and run the same argv again in the same terminal, once.
 * Returns { exit } when it ran again, { hint } with the manual command when it could not, null when no update applies.
 * Only for a person at a terminal: under CI, with stdout or stderr piped, as root or under sudo it does nothing, so a
 * script reads the real error at once and a pinned CLI never replaces itself.
 */
export async function updateAfterFailure(error, command, { env = process.env, say = text => process.stderr.write(text), entry = process.argv[1], root,
  terminal = !!(process.stdout.isTTY && process.stderr.isTTY), uid = process.getuid?.(), wait = FOREGROUND_WAIT } = {}) {
  if (!UPDATE_FIXES.has(error?.code) || !command?.launch || ["mcp", "update", "doctor", "version", "help"].includes(command.kind)) return null;
  if (!terminal || env.CI !== undefined || uid === 0 || env.SUDO_USER !== undefined) return null;
  const { launch } = command;
  let plan;
  try { plan = await checkUpdate({ origin: command.origin, env, force: true, entry, root }); } catch { return null; }
  const cli = plan.release.cli;
  if (!cli || !plan.upgrade) return null;                           // nothing newer: an update cannot fix it
  const by = `To update: ${manualCommand(plan.info, cli.version)}`;
  if (launch.updated) return { hint: `Still refused after updating to ${launch.updated}. ${by}` };
  if (autoMode({ env, flag: launch.noAutoUpdate, info: plan.info, origin: plan.origin }) === "off") return { hint: by };
  const ready = installedVersion(plan.info) === cli.version;       // a background update already installed it
  if (plan.reason && !ready) return { hint: by };
  // Run again only what the origin refused before any work, or a read; a Run it admitted is never sent twice: a refusal
  // that names one (client.js admittedFailure) came after the admission, whatever its code.
  const admitted = error.run_id != null || error.pending != null;
  if (admitted || (!REFUSED_BEFORE_WORK.has(error.code) && !READ_ONLY.has(command.kind))) { if (!ready) startAutoUpdate({ env, origin: plan.origin, entry, force: true }); return null; }
  if (ready) return { exit: await runAgain({ launcher: plan.info.launcher, version: cli.version }, launch, env) };
  say(process.stderr.isTTY ? "\x1b[2mUpdating Vecteur…\x1b[22m\n" : "Updating Vecteur…\n");
  let receipt;
  try { receipt = await stageUpdate(plan, wait); } catch (failure) { return { hint: `Update failed (${failure.code ?? "update_failed"}). ${by}` }; }
  return { exit: await runAgain(receipt, launch, env) };
}

/** The same argv, cwd and stdio under the new launcher; its exit code (a signal as 128 + n) is ours. */
export function runAgain(receipt, launch, env = process.env) {
  return new Promise(resolveExit => {
    const child = spawn(process.execPath, [receipt.launcher, ...launch.argv], { cwd: launch.cwd, env: { ...env, [GUARD]: receipt.version }, stdio: "inherit" });
    // A terminal's Ctrl+C reaches the child itself (same process group); termination is passed on.
    const ignore = () => {}, pass = signal => child.kill(signal);
    process.on("SIGINT", ignore); process.on("SIGTERM", pass); process.on("SIGHUP", pass);
    const done = code => { process.off("SIGINT", ignore); process.off("SIGTERM", pass); process.off("SIGHUP", pass); resolveExit(code); };
    child.once("error", () => done(1));
    child.once("exit", (code, signal) => done(code ?? 128 + (os.signals[signal] ?? 1)));
  });
}

/** The guard: a process started by an automatic update says so once, and its children do not inherit it. */
export function launchOf(argv = process.argv.slice(2), cwd = process.cwd(), env = process.env) {
  const updated = env[GUARD] || null; delete env[GUARD];
  return { argv, cwd, updated, noAutoUpdate: false };
}

/** The cloud terminal refused by its origin: update, then start the same command again through restartUpdate's handshake. */
export async function updateInTerminal(session, error, launch) {
  const plan = await checkUpdate({ origin: session.origin, env: session.env, force: true, entry: launch.entry, root: launch.root }).catch(() => null);
  const cli = plan?.release.cli;
  if (!cli || !plan.upgrade) return false;
  const by = `To update: ${manualCommand(plan.info, cli.version)}`;
  if (launch.updated || plan.reason || autoMode({ env: session.env, flag: launch.noAutoUpdate, info: plan.info, origin: plan.origin }) === "off") {
    session.report(error); session.message(launch.updated ? `Still refused after updating to ${launch.updated}. ${by}` : by); return true;
  }
  // A Run being followed, or a wire this CLI cannot read: the update waits for the next start, and the footer says so.
  if (!REFUSED_BEFORE_WORK.has(error.code) || session.run?.open) { startAutoUpdate({ env: session.env, origin: plan.origin, force: true }); return false; }
  session.status = "Updating Vecteur…"; session.change();
  try {
    await session.transition(async () => {
      session.registry?.saveDraft(session.draft, session.workflow);
      const receipt = await stageUpdate(plan, { signal: session.lifecycle.signal });
      session.restart = { receipt, args: launch.argv, env: session.env, cwd: launch.cwd };
      session.close();
    });
  } catch (failure) { session.report(error); session.message(`Update failed (${failure.code ?? "update_failed"}). ${by}`); }
  return true;
}

if (process.argv[2] === WORKER && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void autoUpdateWorker({ launcher: process.argv[3], origin: process.argv[4], install: process.argv[5] === "install" }).finally(() => process.exit(0));
}
