#!/usr/bin/env node
import { readFileSync } from "node:fs";

import {
  CliError, VecteurClient, admittedFailure, configuration, isTokenShaped, redact,
  requestTimeout, resolveOrigin, shouldOpenBrowser, waitForDeviceAuthorization,
} from "../src/client.js";
import {
  clearCredentials, credentialsPath, readCredentials, setCurrentOrigin, writeCredentials, selectProject,
} from "../src/credentials.js";
import { downloadArtifact, exportRun } from "../src/download.js";
import { humanProjects, resolveNamed, resolveRunProject, resolveWorkspace } from "../src/projects.js";
import { canonicalJson, human, humanCost, humanWorkflow, humanWorkflows, progress } from "../src/format.js";
import { openBrowser } from "../src/browser.js";
import { ADVANCED, HELP, parseCommand } from "../src/grammar.js";
import { printable } from "../src/status.js";

function manifest() {
  return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
}

function versionParts(raw) {
  const match = String(raw).match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null;
}

function refuseOldNode() {
  const declared = manifest().engines?.node;
  if (typeof declared !== "string" || !declared.startsWith(">=")) {
    throw new CliError("engines_invalid", "package engines.node must be a >= floor");
  }
  const floor = versionParts(declared.slice(2));
  const current = versionParts(process.versions.node);
  if (!floor || !current) {
    throw new CliError("engines_invalid", "package engines.node must be a >= floor");
  }
  const below = current[0] < floor[0]
    || (current[0] === floor[0] && current[1] < floor[1])
    || (current[0] === floor[0] && current[1] === floor[1] && current[2] < floor[2]);
  if (below) {
    throw new CliError("node_version_unsupported",
      `Node ${process.versions.node} is below engines.node ${declared}`);
  }
}

/** A folder's own names (paths, its project) through the one filter (status.js): text, never a terminal control. */
const shown = text => text.split("\n").map(printable).join("\n");

function humanPushPreview(p) {
  const list = (label, rows) => rows.length ? `  ${label} (${rows.length}): ${rows.slice(0, 20).join(", ")}${rows.length > 20 ? ", …" : ""}\n` : "";
  return shown((p.parent === null
    ? `First push to Project ${p.project_id}: it has no turn yet, so this folder becomes its first state.\n`
      + `  studies the cloud turn checks with \`ve check\` (${p.studies.length}): ${p.studies.join(", ")}\n`
      + "  your local history and approvals (.ve) do not travel: the cloud study starts with none\n"
      + "  one Quick turn on your account adopts it; it is kept only if every study's check passes\n"
    : `Push to Project ${p.project_id}, on the head it was pulled at (${p.parent}):\n`)
    + `  one archive of ${p.bytes} bytes, ${p.sent.length} files (sha256 ${p.archive_sha256})\n`
    + list("sent", p.sent) + list("changed since the pull", p.changed) + list("new", p.added) + list("deleted", p.deleted)
    + list("unchanged, not sent, kept as the cloud holds them", p.kept)
    + list("excluded, never sent", p.excluded.map(row => `${row.path} (${row.why})`)));
}

/** `vecteur sync --share` in a Vecteur Cloud folder: what goes, in the page's words, before anything is sent. */
function sharePreview(p) {
  const list = (label, rows) => rows.length ? `  ${label} (${rows.length}): ${rows.slice(0, 12).join(", ")}${rows.length > 12 ? ", …" : ""}\n` : "";
  const studies = p.studies.map(study => study === "." ? "here" : study).join(", ");
  return shown(`Share with the team's project in Vecteur Cloud: ${p.sent.length} ${p.sent.length === 1 ? "file goes" : "files go"}`
    + ` from the ${p.studies.length === 1 ? "study" : "studies"} ${studies}\n`
    + list("changed", p.changed) + list("new", p.added) + list("deleted", p.deleted)
    + list("not sent", p.excluded.filter(row => row.path !== ".vecteur").map(row => row.path))
    + "  Vecteur Cloud reruns every study and keeps the folder only when each passes, on your account\n"
    + "Nothing was sent. Share it: vecteur sync --share --yes\n");
}

/**
 * `--origin` moves the STORE's current origin, and only the store path may do it.
 *
 * When the credential came from the environment there is no stored login for the named origin
 * to become current, writing to the store is the one thing the CI path must not do, and reading
 * it is how an unreadable file broke a run that never needed one. Both callers ask here rather
 * than each remembering the rule, because one of them already forgot it.
 */
function rememberOrigin(flagOrigin, origin, env) {
  if (flagOrigin && !env.VECTEUR_TOKEN) setCurrentOrigin(origin, env);
}

function writeLoggedOut(json, path) {
  process.stdout.write(json
    ? canonicalJson({ logged_in: false, credentials: path })
    : `logged out\ncredentials removed: ${path}\n`);
}

async function login(command, env = process.env) {
  const origin = resolveOrigin(env, undefined, command.origin);
  const timeout = requestTimeout(env);
  const client = new VecteurClient({ origin, token: "", timeout });
  const grant = await client.deviceMint();
  const prompt = `Visit ${grant.verification_uri_complete}\nUser code: ${grant.user_code}\n`;
  (command.json ? process.stderr : process.stdout).write(prompt);
  if (shouldOpenBrowser(command.noBrowser, env)) openBrowser(grant.verification_uri_complete);
  const created = await waitForDeviceAuthorization(client, grant);
  if (!isTokenShaped(created.token)) {
    throw new CliError("pat_created_invalid", "Server returned malformed owner data");
  }
  const previous = readCredentials(env)?.logins?.[origin]?.token;
  if (previous) {
    try {
      await new VecteurClient({ origin, token: previous, timeout }).credentialSelfRevoke();
    } catch (error) {
      if (!(error instanceof CliError && ["pat_revoked", "pat_expired", "pat_invalid"].includes(error.code))) throw error;
    }
  }
  const path = writeCredentials({ origin, token: created.token }, env);
  const account = await new VecteurClient({ origin, token: created.token, timeout }).accountMe();
  const { rememberEmail } = await import("../src/door.js");
  rememberEmail({ origin, token: created.token }, account.email, env);   // VE_USER in a cloud-linked folder (A5 §2.4)
  process.stdout.write(command.json
    ? canonicalJson({ logged_in: true, origin, credentials: path, account })
    : `logged in to ${origin}\n${renderAccount(account, origin)}credentials: ${path}\n`);
}

async function logout(command, env = process.env) {
  const path = credentialsPath(env);
  let saved;
  try {
    saved = readCredentials(env);
  } catch (error) {
    if (!command.local) throw error;
    clearCredentials(env);
    writeLoggedOut(command.json, path);
    return;
  }
  if (!saved) {
    writeLoggedOut(command.json, path);
    return;
  }
  const origin = resolveOrigin(env, saved, command.origin);
  const token = saved.logins[origin]?.token;
  if (!token) {
    throw new CliError("origin_mismatch",
      `the stored login is for ${saved.current} and ${command.origin !== undefined ? "--origin" : "VECTEUR_BASE_URL"} names `
      + `${origin} — set VECTEUR_TOKEN for that origin, or log in to it`);
  }
  if (!command.local) {
    try {
      await new VecteurClient({ origin, token, timeout: requestTimeout(env) }).credentialSelfRevoke();
    } catch (error) {
      if (error instanceof CliError && (error.code === "request_failed" || error.code === "request_timeout")) {
        throw new CliError("logout_offline",
          "logout requires the origin; pass --local to delete only this machine's store");
      }
      throw error;
    }
  }
  writeLoggedOut(command.json, clearCredentials(env, origin));
}

function renderAccount(account, origin) {
  return `${account.display_name} <${account.email}> (${account.id}) at ${origin} in ${account.organization_name}\n`;
}

async function whoami(command, env = process.env) {
  const config = configuration(env, undefined, command.origin);
  rememberOrigin(command.origin, config.origin, env);
  const account = await new VecteurClient(config).accountMe();
  if (!env.VECTEUR_TOKEN) (await import("../src/door.js")).rememberEmail(config, account.email, env);
  process.stdout.write(command.json
    ? canonicalJson(account)
    : renderAccount(account, config.origin));
}

/** The parsed command, for the failure path: an error a newer release fixes is answered by updating (src/update.js). */
let started = null;

async function main() {
  refuseOldNode();
  const command = parseCommand(process.argv.slice(2));
  if (command.kind === "version") {
    process.stdout.write(`vecteur ${manifest().version}\n`);
    return;
  }
  if (command.kind === "help") {
    process.stdout.write(command.topic === "advanced" ? ADVANCED : HELP);
    return;
  }
  const update = await import("../src/update.js");
  // What an automatic update runs again: this argv from this folder, before -C moves it.
  command.launch = { ...update.launchOf(process.argv.slice(2), process.cwd()), noAutoUpdate: !!command.noAutoUpdate };
  if (command.noAutoUpdate) process.env.VECTEUR_NO_AUTO_UPDATE = "1";      // the tabs and agents this start opens inherit it
  started = command;
  if (command.dir !== undefined && command.kind !== "study_push") {   // a push's dir is the folder sent, read from here
    try { process.chdir(command.dir); } catch { throw new CliError("folder_unavailable", `Folder unavailable: ${command.dir}`); }
  }
  // An older spelling keeps working; a person at a terminal learns the new one, a script hears nothing.
  if (command.alias && process.stderr.isTTY) process.stderr.write(`(now: ${command.alias})\n`);
  const terminal = process.stdin.isTTY && process.stdout.isTTY && process.env.CI === undefined;
  // A start at a terminal checks for a newer release in the background, for the next start; scripts never do.
  if (update.startsAutoUpdate(command.kind, terminal)) update.startAutoUpdate({ origin: command.origin });
  if (command.kind === "statusline") {                   // Claude Code runs the fast entry itself (inside.js); this is the verb
    if (command.refresh) await (await import("../src/inside.js")).refreshStatus();
    else process.stdout.write(`${(await import("../src/statusline.js")).statusline()}\n`);
    return;
  }
  if (command.kind === "tabs") {
    process.exitCode = await (await import("../src/tabs.js")).tabs();
    process.exit();                      // the agents' terminals are closed; nothing else may hold the process open
  }
  if (command.kind === "status") {
    process.exitCode = await (await import("../src/status.js")).status(command);
    return;
  }
  if (command.kind === "sync") {
    const outcome = await (await import("../src/sync.js")).sync(command);
    if (typeof outcome === "number") { process.exitCode = outcome; return; }
    // A Vecteur Cloud folder shares by the existing push: what goes first, then sent only with --yes.
    Object.assign(command, { kind: "study_push", dir: outcome.cloudPush, share: true });
  }
  if (["engine", "door", "print", "setup"].includes(command.kind)) {
    const door = await import("../src/door.js");
    if (command.kind === "door" && !terminal) {
      if (command.prompt || command.agent || command.cloud || command.offline || command.plain || command.noColor
          || command.origin || command.noBrowser || command.model || command.continue || command.resume) {
        throw new CliError("terminal_required", "An interactive session needs a terminal; in scripts use vecteur -p \"<prompt>\"");
      }
      await (await import("../src/status.js")).status();
      process.stdout.write("next: run vecteur in a terminal to start working here, or vecteur -p \"<prompt>\" in scripts\n");
      return;
    }
    process.exitCode = command.kind === "engine" ? await door.engine(command.argv)
      : command.kind === "setup" ? await door.setup(command.vendor)
      : await door[command.kind](command);
    return;
  }
  if (command.kind === "doctor") {
    const { diagnose } = await import("../src/diagnostics.js");
    const result = await diagnose();
    process.stdout.write(result.text + "\n");
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command.kind === "update") {
    const { updateCommand } = await import("../src/update.js");
    await updateCommand(command);
    return;
  }
  if (command.kind === "mcp") {
    const { serveVecteurMcp } = await import("../src/mcp.js");
    serveVecteurMcp();
    return;
  }

  // Login and logout run BEFORE a client is constructed from configuration(): requiring a
  // valid login in order to log in (or to delete a corrupt store locally) is the shape of
  // bug that makes a first run or a recovery impossible. VECTEUR_TOKEN is the CI path and
  // is never written or revoked here.
  if (command.kind === "login") {
    await login(command);
    return;
  }
  if (command.kind === "logout") {
    await logout(command);
    return;
  }
  if (command.kind === "whoami") {
    await whoami(command);
    return;
  }
  // The workflows are public: read anonymously, so they work before login and need no stored origin to match.
  if (command.kind === "workflow_list" || command.kind === "workflow_show") {
    const client = new VecteurClient({ origin: resolveOrigin(process.env, undefined, command.origin),
      token: "", timeout: requestTimeout(process.env) });
    const { data } = await client.workflows();
    if (command.kind === "workflow_list") {
      process.stdout.write(command.json ? canonicalJson(data) : humanWorkflows(data));
      return;
    }
    const workflow = data.find(item => item.id === command.id);
    if (!workflow) throw new CliError("workflow_not_found", `No workflow ${command.id}; next: vecteur workflow list`);
    process.stdout.write(command.json ? canonicalJson(workflow) : humanWorkflow(workflow));
    return;
  }

  const config = configuration(process.env, undefined, command.origin);
  rememberOrigin(command.origin, config.origin, process.env);
  const client = new VecteurClient(config);
  const onEvent = command.json ? null : (event) => process.stderr.write(progress(event));
  let value;
  let renderOptions = {};
  if (command.kind === "project_list") {
    const [account, projects, storage] = await Promise.all([
      client.accountMe(), client.projectList(), client.storageUsage(),
    ]);
    value = { projects, active_projects: account.entitlements.active_projects,
      selected_project_id: config.projectId ?? null, storage };
    process.stdout.write(command.json ? canonicalJson(value) : humanProjects(value, account.organization_role));
    return;
  } else if (command.kind === "project_create") {
    const account = await client.accountMe();
    value = await client.projectCreate(command.name, resolveWorkspace(account, command.workspace));
  } else if (command.kind === "project_use") {
    if (process.env.VECTEUR_TOKEN) throw new CliError("persistent_login_required",
      "project use requires a persistent login; unset VECTEUR_TOKEN and run `vecteur login`");
    value = resolveNamed(await client.projectList(), command.name, "project");
    selectProject(config.origin, value.id);
  } else if (command.kind === "project_get") value = await client.projectGet(command.id);
  else if (command.kind === "artifact_get") {
    const projectId = await resolveRunProject(client, command.projectId);
    value = await downloadArtifact(client, command.id, projectId, command.output);
    process.stdout.write(command.json ? canonicalJson(value)
      : `Downloaded ${value.bytes} bytes to ${value.path} (${value.content_type})\n`);
    return;
  }
  else if (command.kind === "run_export") {
    const projectId = await resolveRunProject(client, command.projectId);
    value = await exportRun(client, await client.runGet(command.id), projectId,
      command.output ?? `vecteur-run-${command.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12)}`);
    process.stdout.write(command.json ? canonicalJson(value) : `Exported Run ${value.run_id} (${value.terminal}) to ${value.directory}\n`
      + value.files.map(file => `  ${file.path} · ${file.bytes} bytes${file.cas_ref ? " · verified" : ""}\n`).join(""));
    return;
  }
  else if (command.kind === "study_pull") {
    const { pull } = await import("../src/study.js");
    value = await pull(client, command.projectId, command.into);
    if (command.json) { process.stdout.write(canonicalJson(value)); return; }
    const since = value.since_last_pull;
    if (command.first) {                                // `vecteur sync <project> [dir]`: the page's words
      process.stdout.write(`Took the team's project ${value.project_id} into ${value.directory}: ${value.files} files.\n`
        + value.left_out.map(row => `  left out: ${row.path} (${row.reason})\n`).join("")
        + (since ? `  since you last took it: ${since.changed.length} changed, ${since.deleted.length} deleted by the team\n` : "")
        + `next: cd ${value.directory}; vecteur status; then vecteur (your agent, or Vecteur's)\n`);
      return;
    }
    process.stdout.write(`Pulled Project ${value.project_id} at head ${value.head} into ${value.directory}\n`
      + `  ${value.files} files, ${value.bytes} bytes; state digest ${value.state_digest}\n`
      + value.left_out.map(row => `  left out: ${row.path} (${row.reason})\n`).join("")
      + (since ? `  since your last pull (head ${since.head}): ${since.changed.length} changed, ${since.deleted.length} deleted on the cloud`
        + (since.deleted.length ? `: ${since.deleted.join(", ")}` : "") + "\n" : "")
      + `next: cd ${value.directory}; vecteur (your agent, or Vecteur's); then vecteur push\n`);
    return;
  }
  else if (command.kind === "study_push") {
    const study = await import("../src/study.js");
    // A folder no pull made is a first push into the Project --project names (FIRST-PUSH-DESIGN); a pulled folder keeps
    // its own Project, and another --project is refused, never a retarget. Every refusal here comes before any upload.
    const first = command.projectId !== undefined && !study.hasMarker(command.dir);
    const prepared = study.preparePush(command.dir, first ? study.firstMarker(config.origin, command.projectId) : undefined);
    if (command.projectId !== undefined && prepared.pulled.project_id !== command.projectId) {
      throw new CliError("push_foreign", `This folder was pulled from Project ${prepared.pulled.project_id}, not ${command.projectId}`);
    }
    if (first) await study.refuseUnlessEmpty(client, command.projectId, prepared.root);   // one read, no folder byte sent
    const preview = { project_id: prepared.pulled.project_id, parent: prepared.pulled.head, bytes: prepared.archive.length,
      archive_sha256: prepared.archive_sha256, sent: prepared.sent, changed: prepared.changed, added: prepared.added,
      deleted: prepared.deleted, kept: prepared.kept, excluded: prepared.excluded, studies: prepared.studies };
    if (!command.yes) {
      process.stdout.write(command.json ? canonicalJson({ ...preview, sent_now: false }) : command.share ? sharePreview(preview)
        : humanPushPreview(preview) + `Nothing was sent. Send it: vecteur push ${command.dir}${first ? ` --project ${command.projectId}` : ""} --yes\n`);
      return;
    }
    if (!command.json) process.stdout.write(command.share ? sharePreview(preview).replace(/Nothing was sent.*\n$/, "") : humanPushPreview(preview));
    const { ack, name } = await study.push(client, prepared);
    // Acknowledged: a failure of the follow names the admitted Run, so no update sends the push again.
    const run = await client.runEvents(ack.run_id, onEvent).catch(error => { throw admittedFailure(error, ack.run_id); });
    const kept = run.terminal === "completed";
    const after = kept ? null : await study.afterRefusal(client, prepared, ack.state_hash).catch(error => ({ error: error.code }));
    if (command.json) {
      process.stdout.write(canonicalJson({ ...preview, sent_now: true, archive: name, run_id: ack.run_id,
        state_hash: ack.state_hash, terminal: run.terminal, kept, after_refusal: after }));
    } else if (command.share && kept) {          // friction 10: what was shared and where, in the page's words; no hash
      const moved = await study.afterKept(client, prepared, ack.state_hash).catch(() => ({ moved: false }));
      const where = prepared.studies.map(name => name === "." ? "the study here" : name).join(", ");
      process.stdout.write(`Shared with the team's project in Vecteur Cloud: ${where}. Vecteur Cloud reran it and kept it.\n`
        + (moved.moved ? "" : "Another turn landed in the project since: take it again into a new folder to continue from it.\n"));
    } else {
      process.stdout.write(human(run, { projectId: preview.project_id, origin: config.origin }));
      process.stdout.write(kept
        ? `\nPushed and kept: Run ${ack.run_id}, head ${ack.state_hash}.\nnext: vecteur pull ${preview.project_id} <a new directory>\n`
        : study.notKeptWords(ack.run_id, run, after));
    }
    if (!kept) process.exitCode = 1;
    return;
  }
  else if (command.kind === "run_start") {
    const projectId = await resolveRunProject(client, command.projectId);
    value = await client.runStartLocal(projectId, command.ask, { requestKey: command.requestKey,
      parentStateHash: command.parent, paths: command.paths });
    process.stdout.write(canonicalJson(value));
    return;
  }
  else if (command.kind === "run_submit") {
    renderOptions = { projectId: await resolveRunProject(client, command.projectId) };
    value = await client.runSubmit(renderOptions.projectId, command.ask, onEvent, undefined, command.parent);
  } else if (command.kind === "run_get") value = await client.runGet(command.id);
  else value = await client.runEvents(command.id, onEvent);
  if (command.json) { process.stdout.write(canonicalJson(value)); return; }
  if (!Array.isArray(value?.events)) { process.stdout.write(human(value)); return; }
  try {
    renderOptions.projectId ??= config.projectId;
    renderOptions.origin = config.origin;
    // At a limit the server says what this reader may do; the stop card states the limit, so the usage block gives way to it.
    if (value.terminal === "budget") renderOptions.stopOffer = await client.stopOffer(value.run_id);
    // The settled Run is printed first: a later cost read may fail loudly, never erase the answer.
    process.stdout.write(human(value, renderOptions));
    if (command.kind === "run_submit" && value.terminal !== "budget") {
      process.stdout.write(`\n${humanCost(await client.customerCost(renderOptions.projectId))}`);
    }
  } catch (error) {
    throw command.kind === "run_submit" ? admittedFailure(error, value.run_id) : error;
  }
}

// The detached door (`run submit --no-wait`) reports failures as JSON; option values are skipped when identifying it.
function lifecycleInvocation(argv) {
  const tokens = [];
  let noWait = false;
  const options = new Set(["--origin", "--project", "--ask", "-a", "--workspace", "--output", "--parent", "--request-key"]);
  for (let i = 0; i < argv.length; i++) {
    if (options.has(argv[i])) { i++; continue; }
    if (argv[i] === "--no-wait") { noWait = true; continue; }
    if (argv[i] === "--attach") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) i++;
      continue;
    }
    if (!argv[i].startsWith("-")) tokens.push(argv[i]);
  }
  return tokens[0] === "run" && tokens[1] === "submit" && noWait;
}

main().catch(async (error) => {
  const fix = error instanceof CliError && started
    ? await (await import("../src/update.js")).updateAfterFailure(error, started).catch(() => null) : null;
  if (fix?.exit !== undefined) { process.exitCode = fix.exit; return; }
  const code = error instanceof CliError ? error.code : "internal_error";
  const argv = process.argv.slice(2);
  const structured = lifecycleInvocation(argv);
  const message = redact(error?.message ?? "CLI failed");
  const details = Object.fromEntries(["run_id", "request_key", "parent_state_hash"]
    .filter(field => error instanceof CliError && Object.hasOwn(error, field))
    .map(field => [field, typeof error[field] === "string" ? redact(error[field]) : error[field]]));
  // A refusal said to a person (a team act) is its one sentence alone, never its code (C22); scripts read the code elsewhere.
  process.stderr.write(structured ? canonicalJson({ code, message, ...details }) : `${error?.said ? "" : `${code}: `}${message}\n`);
  if (fix?.hint && !structured) process.stderr.write(`${fix.hint}\n`);
  process.exitCode = code === "usage_invalid" ? 2 : 1;
});
