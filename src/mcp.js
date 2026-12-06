import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

import { CliError, OWNER_WORDED, VecteurClient, redact } from "./client.js";
import { EVENT_KINDS, MODEL_CHOICES, STORED_WIRE_VERSIONS, TERMINAL_STATES } from "./contract.js";
import { canonicalJson, fillPrompt } from "./format.js";
import { artifactToFolder, materialAttach, SOURCE_NAME_REFUSAL } from "./exchange.js";
import { credentialsPath } from "./credentials.js";
import { linkedProject } from "./door.js";
import { FolderRegistry } from "./folders.js";
import { resolveWorkspace } from "./projects.js";
import { readStore, withStoreLock, writeStore } from "./store.js";
import { UPDATE_FIXES, startAutoUpdate } from "./update.js";

const projectInput = z.object({ project_id: z.string().min(1) }).strict();
// The composer's selection shape: one exact-extract selection per material source (the
// `selections` that vecteur_material_attach returns).
const selectionInput = z.object({
  source_handle: z.object({ cas_ref: z.string().regex(/^sha256:[0-9a-f]{64}$/), acquisition_ref: z.string().min(1) }).strict(),
  offer_id: z.string().min(1),
  selected_extract_ids: z.array(z.string().min(1)).min(1),
  method: z.literal("exact-extract"),
}).strict();
const submitInput = z.object({
  project_id: z.string().min(1),
  ask: z.string().min(1),
  selections: z.array(selectionInput).min(1).optional(),
  discard_pending_material: z.boolean().optional(),
}).strict();
const runInput = z.object({ run_id: z.string().min(1) }).strict();
const startInput = z.object({
  project_id: z.string().min(1), ask: z.string().min(1),
  selections: z.array(selectionInput).min(1).optional(),
  discard_pending_material: z.boolean().optional(),
  request_key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  parent_state_hash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
}).strict();
const ackFields = {
  run_id: z.string().min(1), state_hash: z.string().min(1),
  accepted_at: z.number().int().safe(), requested_route_id: z.string().min(1),
};
const startOutput = z.object({ ...ackFields, parent_state_hash: z.string().nullable() }).strict();
// The four wire v6 states, or "" while the Run is open.
const terminalOutput = z.union([z.enum([...TERMINAL_STATES]), z.literal("")]);
const statusOutput = z.object({
  run_id: z.string().min(1), terminal: terminalOutput, last_seq: z.number().int().safe().min(-1),
}).strict();
const eventOutput = z.object({
  run_id: z.string().min(1), seq: z.number().int().safe().nonnegative(),
  kind: z.enum([...EVENT_KINDS]),
  payload: z.record(z.string(), z.json()),
}).strict();
const memberOutput = z.object({
  user_id: z.string().min(1), email: z.string().min(1), display_name: z.string().min(1),
  role: z.enum(["OWNER", "EDITOR", "VIEWER"]),
}).strict();
const projectOutput = z.object({
  id: z.string().min(1), name: z.string().min(1), org_id: z.string().min(1),
  workspace_id: z.string().min(1), role: z.enum(["OWNER", "EDITOR", "VIEWER"]),
  members: z.array(memberOutput),
  created_at: z.number().int().safe(), updated_at: z.number().int().safe(),
  engine: z.enum(["v5", "v6"]).optional(),
  delegation: z.enum(["on", "verifier", "off"]).optional(),
}).strict();
// The owner's RunRecord, field for field; identity, state and events are checked, usage is the owner's object as served.
const runOutput = z.object({
  run_id: z.string().min(1), project_id: z.string().min(1).optional(),
  state_hash: z.string().regex(/^[0-9a-f]{64}$/), result_hash: z.string(),
  requested_route_id: z.string().min(1).optional(), profile: z.string().optional(),
  stored_wire_version: z.union(STORED_WIRE_VERSIONS.map(version => z.literal(version))).optional(),
  terminal: terminalOutput,
  usage: z.record(z.string(), z.json()).nullable().optional(),
  accepted_at: z.number().int().safe().optional(),
  duration_seconds: z.number().int().safe().nonnegative().nullable().optional(),
  events: z.array(eventOutput),
}).strict().refine(value => value.terminal === ""
  ? value.result_hash === "" && value.events.at(-1)?.kind !== "terminal"
  : value.result_hash.length > 0 && value.events.at(-1)?.kind === "terminal", "Run terminal and result hash are not paired");

const artifactInput = z.object({
  project_id: z.string().min(1),
  cas_ref: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  run_id: z.string().min(1).optional(),
  artifact_path: z.string().min(1).optional(),
  output: z.string().min(1).optional(),
}).strict();
const artifactOutput = z.object({
  path: z.string().min(1), bytes: z.number().int().safe().nonnegative(),
  cas_ref: z.string().regex(/^sha256:[0-9a-f]{64}$/), content_type: z.string().min(1), verified: z.literal(true),
}).strict();
const materialInput = z.object({
  project_id: z.string().min(1), path: z.string().min(1),
  confirm_origin: z.string().min(1),
  expected_state_hash: z.string().min(1).nullable(),
}).strict();
const materialOutput = z.object({
  project_id: z.string().min(1), project_name: z.string().min(1), destination: z.string().min(1),
  filename: z.string().min(1), bytes: z.number().int().safe().positive(),
  cas_ref: z.string().min(1), acquisition_ref: z.string().min(1), offer_id: z.string().min(1),
  extract_count: z.number().int().safe().nonnegative(),
  selections: z.array(selectionInput).min(1),
}).strict();
// `GET /api/workflows` as served: the guided workflows, each an MCP prompt below. The envelope is exact; a workflow
// is not (unlike the tools' records): the definitions are data that grows, and a member added there must not make
// an installed CLI refuse the list.
const text = z.string().min(1);
const workflowListOutput = z.object({
  object: z.literal("list"), has_more: z.literal(false),
  data: z.array(z.object({
    id: text, label: text, name: text, description: text, prompt: text,
    arguments: z.array(z.object({ name: text, description: text, required: z.literal(true) })),
    files: z.object({ label: text, required: z.boolean(), formats: z.array(text) }).optional(),
    steps: z.object({ bring: text, get: text }),
  })),
}).strict();

function success(value) {
  return {
    content: [{ type: "text", text: canonicalJson(value) }],
    structuredContent: value,
  };
}

/** What a refusal a newer release fixes says to the agent, by what startAutoUpdate started (update.js). Mid-protocol this
 * server cannot start again: a newer release installs in the background, or, for an installation the CLI may not
 * replace, the person runs the one command that updates it. */
export function outdatedMessage(started) {
  const old = "This Vecteur CLI is older than the origin needs";
  return started.mode === "install"
    ? `${old}; a newer one is installing in the background. Restart the Vecteur MCP (in Claude Code: /mcp) or the agent to use it.`
    : `${old} and this installation does not update itself. Ask the user to run: ${started.command} ; then restart the Vecteur MCP (in Claude Code: /mcp) or the agent.`;
}

function failure(error, lifecycle = false) {
  const code = error instanceof CliError && /^[a-z][a-z0-9_]{0,63}$/.test(error.code)
    ? error.code : "internal_error";
  // A read-only (v5) Project and a retired door carry the owner's own sentence (validated by the client).
  // So does an ask refused for an unfilled workflow blank (the client kept only the server's sentence naming it).
  const message = error?.worded || OWNER_WORDED.includes(code) || (code === "secret_suspected" && error.message === SOURCE_NAME_REFUSAL)
    || (code === "field_invalid" && error.message.startsWith("The question still holds an unfilled blank: "))
    ? { message: error.message } : {};
  const started = UPDATE_FIXES.has(code) ? startAutoUpdate({ force: true }) : null;
  if (started) message.message = outdatedMessage(started);
  const details = Object.fromEntries((lifecycle ? ["run_id", "request_key", "parent_state_hash", "pending"] : ["run_id", "pending"])
    .filter(field => error instanceof CliError && Object.hasOwn(error, field))
    .map(field => [field, typeof error[field] === "string" ? redact(error[field]) : error[field]]));
  return {
    isError: true,
    content: [{ type: "text", text: canonicalJson({ error: { code, ...message, ...details } }) }],
  };
}

function tool(server, name, description, inputSchema, outputSchema, call, lifecycle = false) {
  server.registerTool(name, { description, inputSchema, outputSchema }, async (input, context) => {
    try {
      return success(await call(input, context));
    } catch (error) {
      return failure(error, lifecycle);
    }
  });
}

export async function createVecteurMcpServer(client = new VecteurClient(), shutdownSignal = undefined, { cardPoll = 2_000 } = {}) {
  const server = new McpServer({ name: "vecteur", version: "0.1.0" });
  // Each workflow is a prompt, read from the route at start (prompts are registered before connect). An
  // unreachable or older origin starts with no prompt, never a failure: the tools do not depend on it.
  const workflows = await client.workflows(shutdownSignal).catch(() => ({ data: [] }));
  for (const workflow of workflows.data) {
    server.registerPrompt(`vecteur_${workflow.id}`, {
      title: workflow.name, description: workflow.description,
      argsSchema: z.object(Object.fromEntries(workflow.arguments.map(item => [item.name, text.describe(item.description)]))),
    }, values => ({ messages: [{ role: "user", content: { type: "text", text: `${fillPrompt(workflow, item => values[item.name])}\n\n`
      + (workflow.files?.required ? "Attach the file first with vecteur_material_attach and pass its returned selections. " : "")
      + "Send this ask with vecteur_run_submit (or vecteur_run_start for a long run) in your project." } }] }));
  }
  // Upload is not admission. Pending material lives in the private local store beside the login,
  // so a restarted server still refuses a submit/start that omits it. It is kept until a submit/start
  // succeeds, including after refusals, unless the caller deliberately discards this Project's material.
  const origin = client.config.origin, file = join(dirname(credentialsPath()), "mcp-pending.json");
  const pendingStore = () => {
    const value = readStore(file) ?? { version: 1, pending: {} };
    if (value.version !== 1 || !value.pending || typeof value.pending !== "object") throw new CliError("store_unreadable", `${file} is not a pending-material store; bytes preserved`);
    return value;
  };
  const updatePending = change => withStoreLock(file, () => { const value = pendingStore(); change(value.pending); writeStore(file, value); });
  // Identical bytes under different names are distinct acquisitions. An exact re-attach refreshes that entry.
  const withMaterial = async (projectId, selections, discardPendingMaterial, call) => {
    const pending = Object.entries(pendingStore().pending).filter(([, value]) => value.origin === origin && value.projectId === projectId);
    const selected = new Set((selections ?? []).map(value => canonicalJson([value.source_handle.cas_ref, value.source_handle.acquisition_ref])));
    if (discardPendingMaterial) {
      if (pending.length) updatePending(store => { for (const [key] of pending) delete store[key]; });
    } else if (pending.some(([, value]) => !selected.has(canonicalJson([value.cas_ref, value.acquisition_ref])))) {
      // Name what is pending: a session that lost the selections re-attaches that file rather than discarding blind.
      throw Object.assign(new CliError("selection_required", "Pass the attached material's returned selections to submit or start"),
        { pending: pending.map(([, value]) => value.cas_ref) });
    }
    const result = await call();
    // The Run is admitted: a store failure now must not read as a refusal (a retry would admit a second Run).
    // A leftover entry fails closed on the next call, where the caller can re-attach or discard.
    if (!discardPendingMaterial && pending.length) try { updatePending(store => {
      for (const [key, value] of pending) if (store[key]?.nonce === value.nonce) delete store[key];
    }); } catch { /* fail closed: the entry stays pending */ }
    return result;
  };
  const signal = (context) => shutdownSignal
    ? AbortSignal.any([context.mcpReq.signal, shutdownSignal]) : context.mcpReq.signal;

  tool(server, "vecteur_project_get", "Get one PAT-bound Vecteur project.", projectInput, projectOutput,
    ({ project_id: projectId }, context) => client.projectGet(projectId, signal(context)));

  tool(server, "vecteur_run_submit",
    "Submit an ask and return its terminal record. Pass vecteur_material_attach's returned selections verbatim; omitting this Project's pending material refuses, also after a server restart (attach again for its selections). Set discard_pending_material=true to forget this Project's pending material and use only the supplied selections (or none). For long Runs use vecteur_run_start and poll vecteur_run_status.",
    submitInput, runOutput, async ({ project_id: projectId, ask, selections, discard_pending_material }, context) => {
      const progressToken = context.mcpReq._meta?.progressToken;
      const onEvent = progressToken === undefined ? null : (event) => context.mcpReq.notify({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: event.seq,                               // events are numbered from 1 (wire.js FIRST_EVENT_SEQ): the count delivered
            message: event.kind,
          },
        });
      return withMaterial(projectId, selections, discard_pending_material, () => client.runSubmit(projectId, ask, onEvent, signal(context), undefined, selections));
    });

  tool(server, "vecteur_run_get", "Get one Vecteur run record, including an open run.", runInput, runOutput,
    ({ run_id: runId }, context) => client.runGet(runId, signal(context)));

  tool(server, "vecteur_run_events", "Validate run events against its direct record.", runInput,
    runOutput, ({ run_id: runId }, context) => client.runEvents(runId, null, signal(context)));

  tool(server, "vecteur_run_start", "Admit without waiting. Pass attached material's returned selections verbatim; omitting this Project's pending material refuses, also after a server restart (attach again for its selections). Set discard_pending_material=true to forget this Project's pending material and use only the supplied selections (or none). Freeze request_key, ask and parent_state_hash (null for no head) for retries. Detaching never cancels.",
    startInput, startOutput, ({ project_id, ask, request_key, parent_state_hash, selections, discard_pending_material }, context) =>
      withMaterial(project_id, selections, discard_pending_material, () => client.runStart(project_id, ask, {
        requestKey: request_key, parentStateHash: parent_state_hash, selections, signal: signal(context),
      })), true);
  tool(server, "vecteur_run_status", "Poll one bounded Run record: its terminal state (completed, failed, cancelled, budget; empty while open) and last event sequence. A question from the agent is its answer; reply with a new ask.",
    runInput, statusOutput, ({ run_id }, context) => client.runStatus(run_id, signal(context)), true);

  const cwd = process.cwd();
  tool(server, "vecteur_artifact_get",
    "Download one run artifact into the server's working folder (never outside it), verified against its sha256 CAS id. Give cas_ref, or run_id with artifact_path. Never overwrites.",
    artifactInput, artifactOutput, ({ project_id: projectId, cas_ref: casRef, run_id: runId, artifact_path: artifactPath, output }, context) =>
      artifactToFolder(client, { projectId, casRef, runId, artifactPath, output, cwd, signal: signal(context) }));

  tool(server, "vecteur_material_attach",
    `Upload one local file and its cleaned base name to ${client.config.origin}. Pass the returned selections verbatim to vecteur_run_submit or vecteur_run_start for this Project; upload alone is not Run admission. Requires confirm_origin equal to that origin and expected_state_hash equal to the current head (null if none).`,
    materialInput, materialOutput, async ({ project_id: projectId, path, confirm_origin: confirmOrigin, expected_state_hash: expectedStateHash }, context) => {
      const result = await materialAttach(client, { projectId, path, confirmOrigin, expectedStateHash, cwd, signal: signal(context) });
      updatePending(store => {
        for (const { source_handle: { cas_ref, acquisition_ref } } of result.selections) {
          // Re-attaching recovers an entry written before named acquisitions.
          delete store[canonicalJson([origin, projectId, cas_ref])];
          store[canonicalJson([origin, projectId, cas_ref, acquisition_ref])] = {
            origin, projectId, cas_ref, acquisition_ref, nonce: randomUUID(),
          };
        }
      });
      return result;
    });

  tool(server, "vecteur_model_list", "List model choices in the Vecteur catalogue. MCP Runs use the service and organization default.",
    z.object({}).strict(), z.object({ models: z.array(z.object({
      route_id: z.string(), label: z.string(), level: z.string(),
    }).strict()) }).strict(), () => ({ models: MODEL_CHOICES.filter(row => !row.hidden) }));

  // This folder and its Project (the agent's working folder is this server's): /vecteur:ask and /vecteur:link (plugin/commands).
  const webUrl = id => `${origin}/dashboard/${encodeURIComponent(id)}`;
  const worded = (code, text) => Object.assign(new CliError(code, text), { worded: true });
  const folderOf = () => {
    const linked = linkedProject(cwd, process.env), id = linked?.origin === origin ? linked.projectId : null;
    return { path: cwd, name: basename(cwd), project_id: id, web_url: id && webUrl(id) };
  };
  const folderOutput = z.object({ path: text, name: z.string(), project_id: z.string().nullable(), web_url: z.string().nullable() }).strict();
  const linkOutput = z.object({ project_id: text, name: text, web_url: text, folder: folderOutput }).strict();
  tool(server, "vecteur_project_list", "List the Vecteur Projects this login may open, and this folder's own Project (folder.project_id, null when the folder is not linked).",
    z.object({}).strict(), z.object({ origin: text, folder: folderOutput, projects: z.array(z.object({
      id: text, name: text, role: z.enum(["OWNER", "EDITOR", "VIEWER"]), workspace_id: text, web_url: text }).strict()) }).strict(),
    async (_input, context) => ({ origin, folder: folderOf(), projects: (await client.projectList(signal(context)))
      .map(row => ({ id: row.id, name: row.name, role: row.role, workspace_id: row.workspace_id, web_url: webUrl(row.id) })) }));
  tool(server, "vecteur_project_create", "Create a Vecteur Project (in the only workspace, or the one named). It is not linked to this folder: vecteur_project_link does that.",
    z.object({ name: z.string().min(1).max(200), workspace: z.string().min(1).optional() }).strict(), projectOutput,
    async ({ name, workspace }, context) => client.projectCreate(name, resolveWorkspace(await client.accountMe(signal(context)), workspace), signal(context)));
  tool(server, "vecteur_project_link", "Link this folder to one Vecteur Project: `vecteur` in this folder then resumes it, and its Study is on the web at web_url.",
    z.object({ project_id: text }).strict(), linkOutput, async ({ project_id: projectId }, context) => {
      const project = await client.projectGet(projectId, signal(context));       // this login may open it, or the origin says why not
      const login = { origin, token: client.config.token, env: process.env, cwd };
      let registry = FolderRegistry.forCredential(login);
      if (!registry) {                     // a login this machine's folder store has not met: remember it (hashed), as sign-in does
        registry = new FolderRegistry({ origin, accountId: (await client.accountMe(signal(context))).id, cwd, env: process.env });
        registry.rememberLogin(client.config.token);
      }
      try { registry.bind(projectId); }
      catch (error) {
        if (!["home_binding_confirmation", "root_binding_confirmation"].includes(error.code)) throw error;
        throw worded(error.code, `${cwd} is a broad folder (its descendants would follow it); link a project folder inside it, or run vecteur there and /link to confirm it`);
      }
      return { project_id: project.id, name: project.name, web_url: webUrl(project.id), folder: folderOf() };
    });
  // The choices card (D-344) is made from one completed Vecteur Run; an origin without the route, or with it off, says so.
  const cardOutput = z.object({ available: z.boolean(), message: z.string().optional(), status: z.string().optional(),
    note: z.string().optional(), card: z.record(z.string(), z.json()).optional() }).strict();
  tool(server, "vecteur_choices_card", "The choices card of the last answer: at most five choices it rests on that the engineer did not give (choice, chosen, alternative, effect). Pass the conversation's asks and answers as text; pass project_id and run_id when the answer came from a Vecteur Run.",
    z.object({ conversation: z.string().min(1), project_id: text.optional(), run_id: text.optional() }).strict(), cardOutput,
    async ({ project_id: projectId, run_id: runId }, context) => {
      if (!projectId || !runId) return { available: false, message: "This Vecteur server does not make the choices card of an answer that did not come from a Vecteur Run yet; ask through /vecteur:ask and run /vecteur:choices after its answer." };
      const read = () => client.choices(projectId, runId, { signal: signal(context) });
      let value;
      try { value = await read(); }
      catch (error) {
        if (error.code === "route_not_found") return { available: false, message: "This Vecteur server does not offer the choices card yet." };
        if (error.code === "choices_off") return { available: false, message: "The choices card is off on this Vecteur server." };
        if (error.code !== "choices_unknown") throw error;
        await client.choices(projectId, runId, { start: true, signal: signal(context) });
        value = { status: "running" };
      }
      for (let tries = 0; value.status === "running" && tries < 45; tries++) {
        await new Promise(resolve => setTimeout(resolve, cardPoll));
        value = await read();
      }
      if (value.status === "running") return { available: true, status: "running", message: "The card is still being made; run /vecteur:choices again in a minute." };
      if (!value.record) return { available: true, status: value.status, message: `No card: ${value.reason ?? value.status}.` };
      const aside = value.record.set_aside, held = (aside?.shape ?? 0) + (aside?.chosen_not_in_answer ?? 0);
      return { available: true, status: value.status, card: value.record,
        ...(held ? { note: `${held} more item${held === 1 ? " was" : "s were"} set aside (not a choice, or not found in the answer).` } : {}) };
    });

  tool(server, "vecteur_workflow_list", "List the guided workflows (also served as this server's prompts): what to bring, what you get, and the ask with its {{blanks}}. Fill every blank, then send it with vecteur_run_submit.",
    z.object({}).strict(), workflowListOutput, (_input, context) => client.workflows(signal(context)));

  return server;
}

export function serveVecteurMcp() {
  const shutdown = new AbortController();
  const handle = serveStdio(() => createVecteurMcpServer(undefined, shutdown.signal), {
    onerror(error) {
      process.stderr.write(`mcp_transport_error: ${redact(error?.message ?? "MCP transport failed")}\n`);
    },
  });

  let closing;
  function close() {
    if (!closing) {
      shutdown.abort();
      closing = handle.close().catch((error) => {
        process.stderr.write(`mcp_close_error: ${redact(error?.message ?? "MCP close failed")}\n`);
        process.exitCode = 1;
      });
    }
    return closing;
  }

  process.stdin.once("end", () => { void close(); });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => { void close(); });
  }
}
