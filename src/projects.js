import { STORAGE_GB } from "./contract.js";
import { CliError } from "./errors.js";
import { shellQuote, terminalText } from "./format.js";
import { projectName } from "./statusline.js";

/** Resolve only server-authorized objects. Ids take precedence over names. */
export function resolveNamed(rows, value, kind) {
  const byId = rows.find(row => row.id === value);
  if (byId) return byId;
  const matches = rows.filter(row => row.name === value);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new CliError(`${kind}_ambiguous`,
    `${value} matches multiple ${kind}s: ${matches.map(row => row.id).join(", ")}; use an id`);
  throw new CliError(`${kind}_not_found`,
    `${value} is not an authorized ${kind}; available: ${describe(rows)}`);
}

/** A name is the origin's text (any member sets a Project's): printed through the status line's rule, never raw. */
const describe = rows => rows.map(row => `${projectName(row.name, Infinity)} (${row.id})`).join(", ") || "none";

export function resolveWorkspace(account, value) {
  const rows = account.workspaces;
  if (value !== undefined) return resolveNamed(rows, value, "workspace").id;
  if (rows.length === 1) return rows[0].id;
  throw new CliError("workspace_required", `Choose --workspace <name-or-id>: ${describe(rows)}`);
}

export async function resolveRunProject(client, explicitId) {
  if (explicitId !== undefined) return explicitId;
  const selected = client.config.projectId;
  if (!selected) {
    // The origin is asked first, so a CLI it no longer serves says `client_outdated` and how to update, never only that no
    // Project is selected (ACC821 N3: 0.18.3's `vecteur -p`); any other failure of that read leaves the selection refusal.
    await client.projectList().catch(error => { if (error?.code === "client_outdated") throw error; });
    throw new CliError("project_selection_required",
      "Select a Project with `vecteur project use <name-or-id>` after persistent login, or pass --project <id>");
  }
  const projects = await client.projectList();
  if (!projects.some(project => project.id === selected)) {
    throw new CliError("project_not_found",
      `Selected Project ${selected} is no longer authorized; run \`vecteur project use <name-or-id>\``);
  }
  return selected;
}

/** `role` is the account's Organization role: a READER's allowance counts the Projects they read, never the
 * Organization's (the server withholds that, D-325), so the line says so instead of reading as the Organization's. */
export function humanProjects(value, role) {
  const rows = value.projects.map(project =>
    `${project.id === value.selected_project_id ? "*" : " "} ${projectName(project.name, Infinity)} (${project.id}) ${project.role}`);
  const allowance = value.active_projects;
  const allowanceLine = role === "READER"
    ? `Projects you read here: ${allowance.current} (a reader creates none)`
    : `Active projects: ${allowance.current} / ${allowance.maximum ?? "Contract limit"}`;
  const summary = value.storage.state === "unavailable" ? "Storage figure unavailable"
    : `Storage: ${storageBytes(value.storage.projects.reduce((sum, project) => sum + project.working_bytes + project.object_bytes, 0))} in visible projects · ${value.storage.state}`;
  return [...rows, allowanceLine, summary].join("\n") + "\n";
}

function storageBytes(bytes) {
  return bytes < STORAGE_GB ? `${bytes} B` : `${Number((bytes / STORAGE_GB).toFixed(2))} GB`;
}

/**
 * `project brief`, from `projectDraft`'s checked reply: the brief in its own words, escaped for the terminal (--json keeps
 * the bytes), then each original's name (the names rule above) and size with the read that fetches it by sha256 in this
 * Project. No command is made from a name; an unavailable original shows only that.
 */
export function humanBrief({ project_id: projectId, draft }) {
  if (draft === null) return `No saved brief in Project ${projectId}.\n`;
  const files = draft.files.flatMap(file => file === null ? ["  Original unavailable"] : [
    `  ${projectName(file.name, Infinity)} (${file.size} B)`,
    `    vecteur artifact get ${shellQuote(file.offer.source_handle.cas_ref)} --project ${shellQuote(projectId)}`]);
  return ["Original brief", draft.brief ? terminalText(draft.brief) : "No words were saved.", "", "Files:", ...files, ""].join("\n");
}
