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
import { humanBrief, humanProjects, resolveNamed, resolveRunProject, resolveWorkspace } from "../src/projects.js";
import { canonicalJson, human, humanCost, humanSystem, humanWorkflow, humanWorkflows, progress } from "../src/format.js";
import { openBrowser } from "../src/browser.js";
import { ADVANCED, HELP, parseCommand } from "../src/grammar.js";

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
  if (command.noObserve) process.env.VECTEUR_NO_OBSERVE = "1";               // and this: no session of this start is noted
  started = command;
  if (command.kind === "moved") throw new CliError("verb_moved", command.sentence);   // nothing is read or sent
  if (command.dir !== undefined) {
    try { process.chdir(command.dir); } catch { throw new CliError("folder_unavailable", `Folder unavailable: ${command.dir}`); }
  }
  const terminal = process.stdin.isTTY && process.stdout.isTTY && process.env.CI === undefined;
  // A start at a terminal checks for a newer release in the background, for the next start; scripts never do.
  if (update.startsAutoUpdate(command.kind, terminal)) update.startAutoUpdate({ origin: command.origin });
  if (command.kind === "statusline") {                   // Claude Code runs the fast entry itself (inside.js); this is the verb
    if (command.refresh) await (await import("../src/inside.js")).refreshStatus();
    else process.stdout.write(`${(await import("../src/statusline.js")).statusline()}\n`);
    return;
  }
  if (command.kind === "observe") {                       // local only: nothing is sent (observed.js)
    process.exitCode = await (await import("../src/observed.js")).observe(command);
    return;
  }
  if (command.kind === "tabs") {
    process.exitCode = await (await import("../src/tabs.js")).tabs();
    process.exit();                      // the agents' terminals are closed; nothing else may hold the process open
  }
  if (["door", "print", "setup"].includes(command.kind)) {
    const door = await import("../src/door.js");
    if (command.kind === "door" && !terminal) {
      throw new CliError("terminal_required", "An interactive session needs a terminal; in scripts use vecteur -p \"<prompt>\"");
    }
    process.exitCode = command.kind === "setup" ? await door.setup(command.vendor) : await door[command.kind](command);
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
    serveVecteurMcp({ projectId: command.projectId });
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
  if (command.kind === "system") {
    const projectId = await resolveRunProject(client, command.projectId);
    value = await client.system(projectId, command.action, command.body);
    process.stdout.write(command.json || command.action !== "look" ? canonicalJson(value) : humanSystem(value));
    return;
  }
  if (command.kind === "connect") {
    // `--project`, else this folder's Project on this origin, else the selected one. The origin is asked first whether this
    // Project's content may go to the person's own assistant (D-v10-7); its refusal is printed with its reason.
    const linked = command.project === undefined ? (await import("../src/door.js")).linkedProject(process.cwd(), process.env) : null;
    const projectId = linked?.origin === config.origin ? linked.projectId : await resolveRunProject(client, command.project);
    const { project } = await client.systemConnect(projectId).catch(error => {
      throw error instanceof CliError && error.worded ? new CliError(error.code, `${error.message.replace(/\.$/, "")}. Nothing was changed.`) : error;
    });
    const [{ plain }, { shellLine }] = await Promise.all([import("../src/state.js"), import("../src/vendors.js")]);
    const args = ["mcp", "--project", projectId], lines = {};
    if (command.vendor !== "codex") lines.claude = shellLine(["claude", "mcp", "add", "--scope", "local", "vecteur", "--", "vecteur", ...args]);
    if (command.vendor !== "claude") Object.assign(lines, { codex_path: ".codex/config.toml",
      codex: `[mcp_servers.vecteur]\ncommand = "vecteur"\nargs = ${JSON.stringify(args)}` });
    process.stdout.write(command.json ? canonicalJson({ project_id: projectId, ...lines }) : `Connect "${plain(project.name)}" in this folder.\n`
      + (lines.claude ? `For Claude Code, run\n  ${lines.claude}\n` : "")
      + (lines.codex ? `For Codex, add or update this entry in ${lines.codex_path} in this folder. Codex loads it only in trusted projects.\n${lines.codex}\n` : "")
      + "Your assistant uses your login. Decisions stay on the page. No token is in the configuration.\n");
    return;
  }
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
  else if (command.kind === "project_brief") {
    // Read only: the saved brief and its originals by name and size. No original is downloaded and nothing is submitted.
    value = await client.projectDraft(command.id);
    process.stdout.write(command.json ? canonicalJson(value) : humanBrief(value));
    return;
  }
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
    const since = value.since_last_pull;                // `vecteur sync <project> [dir]`: the page's words
    process.stdout.write(`Took the team's project ${value.project_id} into ${value.directory}: ${value.files} files.\n`
      + value.left_out.map(row => `  left out: ${row.path} (${row.reason})\n`).join("")
      + (since ? `  since you last took it: ${since.changed.length} changed, ${since.deleted.length} deleted by the team\n` : "")
      + (!value.take_away ? "" : value.take_away.reason ? `  run note not written: ${value.take_away.reason}\n`
        : value.take_away.written.map(path => `  ${path}: how to run the study on your computer\n`).join("")
          + value.take_away.rewritten.map(path => `  ${path}: folders of Vecteur's machine made relative (the note lists them)\n`).join(""))
      + `next: cd ${value.directory}; then vecteur (your agent, or Vecteur's)\n`);
    return;
  }
  else if (command.kind === "run_start") {
    const projectId = await resolveRunProject(client, command.projectId);
    value = await client.runStartLocal(projectId, command.ask, { requestKey: command.requestKey,
      parentStateHash: command.parent, paths: command.paths, workflow: command.workflow,
      base: command.base, share: command.share, noFiles: command.noFiles });
    process.stdout.write(canonicalJson(value));
    return;
  }
  else if (command.kind === "run_submit") {
    renderOptions = { projectId: await resolveRunProject(client, command.projectId) };
    value = await client.runSubmit(renderOptions.projectId, command.ask, onEvent, undefined, command.parent,
      command.noFiles ? [] : undefined, { workflow: command.workflow, base: command.base, share: command.share });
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
  process.stderr.write(structured ? canonicalJson({ code, message, ...details }) : `${code}: ${message}\n`);
  if (fix?.hint && !structured) process.stderr.write(`${fix.hint}\n`);
  process.exitCode = code === "usage_invalid" || code === "verb_moved" ? 2 : 1;
});
