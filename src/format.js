import { runBlocks, runArtifacts, runTasks, taskSummary, artifactRows, blockText } from "./blocks.js";
import { MODEL_CHOICES, PLAN_WORDS, STOP_ACTION_HREFS, TERMINAL_STATES } from "./contract.js";
import { STOP_WORDS } from "./stop-words.js";
import { CliError } from "./errors.js";
import { projectName } from "./statusline.js";

/** Terminal presentation only; exact copy and JSON paths retain the original bytes. */
export const terminalText = value => String(value ?? "").replace(/[\x00-\x08\x0b\x0c\x0d\x0e-\x1f\x7f-\x9f]/g,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).replace(/\t/g, "    ");

/** A bounded unified whole-file hunk. This is a review display, never an executable patch. */
export function localFileDiff(before, after, from, to) {
  const decode = bytes => new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  let a, b;
  try { a=decode(before); b=decode(after); }
  catch { return `${terminalText(from)} → ${terminalText(to)}: binary or non-UTF-8 diff unavailable`; }
  const lines = text => text ? text.match(/[^\n]*\n|[^\n]+$/g) : [];
  const left=lines(a), right=lines(b);
  if (a===b) return `${terminalText(from)} → ${terminalText(to)}: already identical`;
  const out=[`--- ${terminalText(from)}`,`+++ ${terminalText(to)}`,`@@ -${left.length?1:0},${left.length} +${right.length?1:0},${right.length} @@`];
  let size=0, count=0;
  for (const [prefix, rows] of [['-',left],['+',right]]) for(const line of rows) {
    const rendered=prefix+terminalText(line.replace(/\n$/,''));
    if (++count>200 || size+rendered.length>16000) return out.join('\n')+'\n… diff truncated (200 lines / 16000 characters)';
    size+=rendered.length;out.push(rendered);
    if(!line.endsWith('\n'))out.push('\\ No newline at end of file');
  }
  return out.join('\n');
}

export function proposalReview(rel, snapshot, bytes) {
  return [snapshot.classification === 'local changed' ? `you changed ${terminalText(rel)} since Vecteur read it; your edit is kept`
    : snapshot.classification === 'first sync' ? 'Vecteur has no earlier version of this file from you' : snapshot.classification,
    snapshot.baseline ? snapshot.baseBytes ? localFileDiff(snapshot.baseBytes,snapshot.bytes ?? Buffer.alloc(0),'base','local now') : 'base → local now: base diff unavailable (hash-based status retained)' : '',
    localFileDiff(snapshot.bytes ?? Buffer.alloc(0),bytes,'local now','proposed')].filter(Boolean).join('\n');
}

export function adoptionHint(proposal, original) {
  const quote = value => "'"+value.replaceAll("'", "'\\''")+"'";
  return `Review and adopt in your editor, or:\nmv -i -- ${quote(proposal)} ${quote(original)}`;
}

export function canonicalJson(value) {
  validateNumbers(value);
  return `${JSON.stringify(sortValue(value))}\n`;
}

function keyOrder(left, right) {
  const a = Array.from(left, (character) => character.codePointAt(0));
  const b = Array.from(right, (character) => character.codePointAt(0));
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function validateNumbers(value) {
  if (typeof value === "number" && (!Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new TypeError("canonical JSON contains an unsafe number");
  }
  if (Array.isArray(value)) value.forEach(validateNumbers);
  else if (value && typeof value === "object") Object.values(value).forEach(validateNumbers);
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort(keyOrder).map((key) => [key, sortValue(value[key])]),
    );
  }
  return value;
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

export function safeArtifactName(artifact) {
  const leaf = artifact.path.replaceAll("\\", "/").split("/").at(-1);
  if (!leaf || leaf === "." || leaf === ".." || leaf.startsWith("-") || leaf.startsWith(".")) {
    return `artifact-${artifact.cas_ref.slice("sha256:".length, "sha256:".length + 12)}`;
  }
  return leaf;
}

/** The closed turn: its state, its typed defect and its answer (the last `synthesis`). An unknown state is refused by name. */
function terminalPresentation(value) {
  const last = value.events.at(-1);
  if (last?.kind !== "terminal") throw new CliError("terminal_invalid", "Run record has no final terminal event");
  const state = last.payload?.state;
  if (!TERMINAL_STATES.includes(state)) {
    throw new CliError("terminal_state_unknown", `Run ended in a state this CLI does not know (${plainLine(state).slice(0, 40)}); next: vecteur update`);
  }
  if (state !== value.terminal) throw new CliError("terminal_mismatch", "Run terminal event disagrees with its record");
  return { state, defect: last.payload.defect, answer: value.events.findLast(event => event.kind === "synthesis")?.payload.markdown };
}

/** A template with every `{name}` filled, or null when one is not: a half-filled sentence is never printed. */
function fillWords(template, values) {
  let missing = false;
  const said = template.replace(/\{(\w+)\}/g, (_, name) => { if (values[name] === undefined) missing = true; return values[name] ?? ""; });
  return missing ? null : said;
}

/** The stop card of a `budget` terminal. The wire carries no stop object: the words are the generic limit's
 * (`stop-words.js`), and what this reader may do about it is the server's offer; without it no plan is named. */
function stopLines(value, terminal, offer, origin = "") {
  const choice = MODEL_CHOICES.find(row => row.route_id === value.requested_route_id && row.route_id !== "auto");
  const words = { model: choice?.label ?? "The model", price: PLAN_WORDS.pro_price };
  const computed = value.events.some(event => event.kind === "tool_result" && event.payload.ok);
  const result = terminal.answer ? STOP_WORDS.result.authored : computed ? STOP_WORDS.result.computed : STOP_WORDS.result.nothing;
  const lines = [STOP_WORDS.heading.limit, `${fillWords(STOP_WORDS.reason.limit, words) ?? ""} ${result}`.trim()];
  for (const id of offer?.actions ?? []) {
    if (id === "upgrade_plan") lines.push(`${PLAN_WORDS.pro_action}: ${origin}${STOP_ACTION_HREFS.upgrade_plan}`,
      ...[fillWords(STOP_WORDS.action_line.upgrade_plan, words)].filter(Boolean).map(line => `  ${line}`));
    if (id === "contact_sales") lines.push(`${PLAN_WORDS.enterprise_action}: ${origin}${STOP_ACTION_HREFS.contact_sales}`, `  ${STOP_WORDS.action_line.contact_sales}`);
    if (id === "continue_with_model" && offer.continuation) lines.push(`${fillWords(STOP_WORDS.continue_with, { model: offer.continuation.label })}: /model, then ask a follow-up`);
  }
  if (!offer || offer.actions.includes("see_usage")) lines.push(`${STOP_WORDS.see_usage}: ${origin}${STOP_ACTION_HREFS.see_usage}`, STOP_WORDS.usage_note);
  return lines.map(plainLine);
}

/** The typed tail of a closed turn, shared by the terminal block and the transcript. */
export function terminalBlockLines(value) {
  const terminal = terminalPresentation(value);
  return [`Terminal: ${terminal.state}`, ...(terminal.defect ? [`Cause: ${plainLine(terminal.defect)}`] : [])];
}

/** The server owns amounts and coverage. This function never computes a currency value. */
export function turnFooter(run, cost) {
  const seconds = run?.duration_seconds;
  const duration = Number.isSafeInteger(seconds) && seconds >= 0 ? `${seconds}s` : "duration unavailable";
  const amount = cost?.display?.scope_used ?? cost?.display?.used ?? "no exact amount available";
  const coverage = cost?.coverage ? ` (${cost.coverage} coverage)` : "";
  return plainLine(`✻ ${run?.terminal || "open"} · ${duration} · ${amount}${coverage} this UTC month · /usage`);
}

/** One projection of a Run record; plain text and the rich terminal both render these sections. */
export function runSections(value, { projectId, stopOffer, origin } = {}) {
  const terminal = value.terminal === "" ? null : terminalPresentation(value);
  const project = projectId ? ` --project ${shellQuote(projectId)}` : "";
  const tail = [`Run: ${plainLine(value.run_id)}`, ...(terminal ? terminalBlockLines(value) : [])];
  for (const event of value.events) {
    // A review's verdict word is the reviewer's, never a reading of a number: /verify prints the reading (src/verify.js).
    if (event.kind === "review") tail.push(`Verify record: vecteur artifact get ${shellQuote(event.payload.cas_ref)}${project}`);
    if (event.kind === "study") tail.push(`Study record: vecteur artifact get ${shellQuote(event.payload.cas_ref)}${project}`);
    if (event.kind === "system") tail.push(`System record · vecteur artifact get ${shellQuote(event.payload.cas_ref)}${project}`);
    if (event.kind === "system.change") tail.push(`System · ${plainLine(event.payload.card.text)}`, `vecteur system look${project}`);
  }
  return { blocks: runBlocks(value), tasks: runTasks(value.events), state: terminal?.state ?? "", answer: terminal?.answer, duration_seconds: value.duration_seconds,
    artifacts: artifactRows(runArtifacts(value.events)).map(row => ({ ...row,
      command: `vecteur artifact get ${shellQuote(row.artifact.cas_ref)} --output ${shellQuote(safeArtifactName(row.artifact))}${project}` })),
    tail, stop: terminal?.state === "budget" ? stopLines(value, terminal, stopOffer, origin) : [] };
}

export function humanRun(value, { projectId, cost, stopOffer, origin, shownKeys = new Set() } = {}) {
  return humanRunSections(runSections(value, { projectId, stopOffer, origin }), { cost, shownKeys });
}

/** A turn in plain text: the working trace (one line per tool call), the answer, the files, the terminal state and,
 * at a limit, the stop card. Rows already printed live are not repeated. */
export function humanRunSections(run, { cost, shownKeys = new Set() } = {}) {
  const lines = [];
  const trace = run.blocks.filter(block => !["terminal", "note"].includes(block.kind) && !shownKeys.has(block.key));
  if (trace.length) lines.push("Working:", ...trace.map(block => `  ${blockText(block)}`), "");
  if (run.tasks?.length) lines.push(plainLine(taskSummary(run.tasks)), "");
  if (run.answer) lines.push(run.answer, "");
  else if (run.state) lines.push("No answer was published for this Run.", "");
  if (run.artifacts.length) {
    lines.push("Files:");
    for (const { artifact, command, number, sameBytesAs } of run.artifacts) {
      lines.push(`  ${terminalText(artifact.path)} (${plainLine(artifact.kind)}, ${artifact.bytes} B) · /download ${number}${sameBytesAs ? ` · same bytes as ${sameBytesAs}` : ""}`, `    ${terminalText(command)}`);
    }
    lines.push("");
  }
  lines.push(...run.tail);
  if (run.stop.length) lines.push("", ...run.stop);
  if (cost) lines.push("", humanCost(cost).trimEnd());
  return `${lines.join("\n")}\n`;
}

export function humanCost(value) {
  const scope = value.coverage === "complete" ? ` · ${value.binding_scope.scope.type}` : "";
  const lines = [
    `Requested spend · ${value.scope.type} (UTC month): ${value.display.scope_used ?? "Unavailable"}`,
    `Cost${scope} (UTC month, ${value.coverage} coverage):`,
  ];
  for (const [label, amount] of [
    ["Used", value.display.used], ["Limit", value.display.limit], ["Remaining", value.display.remaining],
  ]) {
    if (amount !== null) lines.push(`  ${label}: ${amount}`);
  }
  if (value.display.used === null) lines.push("  No exact amount is available.");
  else if (value.binding_scope.kind === "unlimited") lines.push("  No configured ceiling.");
  return `${lines.join("\n")}\n`;
}

export function human(value, options = {}) {
  if (value && typeof value === "object" && typeof value.run_id === "string") {
    return humanRun(value, options);
  }
  if (value && typeof value === "object" && typeof value.name === "string") {      // a Project's name: any member sets it
    return `${projectName(value.name, Infinity)} (${value.id})\n`;
  }
  return canonicalJson(value);
}

/** One live line per event worth a line: a tool call as it starts, a failed result, a file as it lands. */
export function progress(event) {
  const payload = event?.payload;
  if (event?.kind === "tool_call") return `${String(payload.tool).charAt(0).toUpperCase()}${String(payload.tool).slice(1)}: ${plainLine(payload.title)}\n`;
  if (event?.kind === "tool_result" && !payload.ok) return `  failed: ${plainLine(payload.excerpt.split("\n").filter(line => line.trim()).at(-1) ?? "no output")}\n`;
  if (event?.kind === "artifact") return `File ready: ${plainLine(payload.path)}\n`;
  return "";
}

export function plainLine(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
}

/** A workflow's prompt with each `{{name}}` replaced in ONE pass by a function: a value is never re-read as a blank or as `$&`. */
export function fillPrompt(workflow, valueOf) {
  return workflow.prompt.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (blank, name) => {
    const argument = workflow.arguments.find(item => item.name === name);
    return argument ? valueOf(argument) : blank;
  });
}

/** The ask the engineer edits: each blank shown as its description in brackets, as the web shows it. */
export const scaffold = workflow => fillPrompt(workflow, argument => `[${argument.description}]`);

/** `bid_or_presales` -> `Bid or presales`, as the web says a role (`roleLabel`). */
const roleWords = role => { const words = plainLine(role).replace(/_/g, " ").replace(/\bai\b/g, "AI"); return words.charAt(0).toUpperCase() + words.slice(1); };

export function humanWorkflows(workflows) {
  return workflows.length ? workflows.map(w => `${plainLine(w.id)} · ${plainLine(w.name)} · ${plainLine(w.description)}\n`
    + (w.roles?.length ? `  Roles: ${w.roles.map(roleWords).join(", ")}\n` : "")
    + (w.kind === "system" ? `  Offered on: ${(w.places ?? []).map(p => p === "*" ? "any part" : plainLine(p)).join(", ")}\n` : "")).join("")
    : "No workflows.\n";
}

export function humanWorkflow(w, withScaffold = true) {
  return [`${plainLine(w.name)} (${plainLine(w.id)})`, `You give: ${plainLine(w.steps.bring)}`,
    ...(w.files ? [`Attach: ${plainLine(w.files.label)} · ${w.files.formats.map(f => plainLine(f).toUpperCase()).join(" ")}`
      + (w.files.required ? " · required" : "")] : []),
    `You get: ${plainLine(w.steps.get)}`, ...(withScaffold ? ["", terminalText(scaffold(w))] : []), ""].join("\n");
}

/** A submitted option's label may describe an earlier input. Use its coordinates in Compare. */
function revisedName(study, rule) {
  if (rule.value === null) return study.inputs[rule.threshold].name;
  if (Object.hasOwn(study.inputs, rule.value)) return study.inputs[rule.value].name;
  const name = study.outputs[rule.value].name;
  if (rule.case || study.cases.length < 2 || study.limits.some(r => r.methods.length > 1 && r.methods.includes(rule.value))) return name;
  const distinct = new Set(study.cases.map(c => c.name.trim().toLowerCase().replace(/\s+/g," "))).size === study.cases.length;
  const places = study.cases.flatMap((c, i) => c.values.flatMap((key, j) =>
    key === rule.value ? [study.columns[j] + " · " + (distinct && !/\p{N}/u.test(c.name) ? c.name : "Case " + (i + 1))] : []));
  return places.length === 1 ? places[0] : name;
}

/** Present the signed result as received. Never infer a decision from rounded figures. */
export function humanSystem({ view, names }) {
  const who = key => plainLine(names[key] || key || "unassigned");
  const lines = ["Project revision " + view.head];
  const studies = Object.values(view.studies).sort((a, b) =>
    Number(b.id === view.held) - Number(a.id === view.held) || b.created - a.created);
  for (const study of studies) {
    const revised = Object.values(view.proposals).some(p => p.study === study.id && p.state === "accepted" && !p.delta.replacement);
    lines.push("", (revised ? "Revised design" : plainLine(study.title)) + (view.held === study.id ? " · kept" : " · study") + " · " + plainLine(study.id));
    if (revised) lines.push("  Original study · " + plainLine(study.title));
    if (study.comparison) lines.push("  " + plainLine(study.comparison));
    if (study.standing && study.standing !== study.comparison && !study.limits.some(r => (r.test ?? r.record)?.plan?.state === "confirmed"))
      lines.push((study.comparison ? "  Agent note · Unverified · " : "  ") + plainLine(study.standing));
    if (study.choice && !revised) lines.push("  Proposed option · " + plainLine(study.choice));
    for (const rule of study.limits) {
      const scale = /^([kMGT]) ?(?:USD|EUR|GBP|[$€£])(?=\/| per |$)/.exec(rule.unit)?.[1] ||
        /^(?:USD|EUR|GBP) (million|[kMGT])(?=\/| per |$)/.exec(rule.unit)?.[1];
      const usd = !scale && /^(USD|\$)(?![a-z])/i.test(rule.unit);
      const engineering = !scale && !/^(?:[kMGT]?(?:USD|EUR|GBP|[$€£])|fraction$|%)/.test(rule.unit);
      // Three figures with all integer places, as in the runner sentence and browser.
      // A limit is a setting, never an approximate measurement.
      const compact = (value, precision = 3) => {
        // Test headers must agree with the exact scenarios, including lower bounds.
        if (rule.test) return (usd ? "$" : "") + value.toLocaleString("en-US", { maximumSignificantDigits: 17 });
        if (scale) {
          // The CLI names the unit in the row heading. Keep cents when the price is below one unit.
          const power = 3 * " kMGT".indexOf(scale === "million" ? "M" : scale);
          const places = Math.abs(value) < 1 ? Math.max(power + 2, 2 - Math.floor(Math.log10(Math.abs(value) || 1))) : 5;
          return value.toLocaleString("en-US", places > 20 ? {maximumSignificantDigits:17} :
            {minimumFractionDigits:Number.isInteger(value) ? 0 : 2,maximumFractionDigits:places});
        }
        return (usd ? "$" : "") + value.toLocaleString("en-US", usd && (!value || Math.abs(value) >= 0.01)
          ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumSignificantDigits: engineering
            ? Math.min(17, Math.max(precision, 1 + Math.floor(Math.log10(Math.abs(value) || 1)))) : 7 });
      };
      const reading = rule.result ?? rule.proof_bound;
      // Match the browser's three significant figures of separation to the nearest
      // bound. One reading under two limits must not appear to be two different dates.
      const close = !engineering && reading != null && reading !== rule.bound && compact(reading) === compact(rule.bound);
      const display = value => {
        if (close) return (usd ? "$" : "") + String(value);
        if (!engineering || rule.test || !value) return compact(value);
        let precision = 3;
        for (const other of study.limits) {
          if (other.unit !== rule.unit || (other.result ?? other.proof_bound) !== value || other.bound == null) continue;
          const gap = Math.abs(value - other.bound);
          if (!gap) return compact(value, 17);
          precision = Math.max(precision, 3 + Math.floor(Math.log10(Math.abs(value))) - Math.floor(Math.log10(gap)));
        }
        return compact(value, precision);
      };
      const threshold = rule.bound == null ? null : engineering || scale ? rule.bound.toLocaleString("en-US", { maximumSignificantDigits: 17 }) : display(rule.bound);
      // The runner words the state and the review. Only numbers and names are added here.
      const result = [rule.state.reading && plainLine(rule.state.reading), reading != null && display(reading)].filter(Boolean).join(" ");
      const room = (rule.room ? compact(Math.abs(rule.room)) + " " : "") + rule.state.words;
      const basis = rule.test ?? rule.record;
      const check = (basis ? "Review · " : "") + rule.review.words + (rule.review.code === "current" ? " by " + who(rule.check.by) : "");
      const op = { gt: ">", lt: "<", ge: ">=", le: "<=", eq: "=" }[rule.cmp];
      const unit = ["", "1", "count"].includes(rule.unit) ? "" : " (" + plainLine(rule.unit) + ")";
      // A goal is a question asked of the same evidence, never a limit or a review. The service decides it; only its margin's sign is worded here.
      const request = rule.test?.request, inUnit = value => value + (unit && " " + plainLine(rule.unit));
      const exactly = r => request && r.status === "met" && r.room === 0 &&
        "Exactly on the " + inUnit(request.bound) + (request.bound === request.original ? " request" : " trial");
      const goal = r => [r.status.replace("_", " "), r.excess_floor != null && "at least " + inUnit(r.excess_floor) + " over",
        exactly(r) || r.room != null && inUnit(Math.abs(r.room)) + (r.room < 0 ? " over" : " room")].filter(Boolean).join(" · ");
      const label = (revised && !rule.record ? revisedName(study, rule) : rule.text) +
        (rule.case ? (revised ? " · Original case “" + rule.case + "”" : " · " + rule.case) : "");
      const reason = rule.gap ? " · " + plainLine(rule.gap) + " · " + who(rule.owner) : "";
      const plan = basis?.plan;
      const approval = plan?.by ? `confirmed by ${who(plan.by)} at revision ${plan.at}` :
        plan?.state === "revoked" ? "confirmation expired" : "proposed";
      if (rule.record) {
        const {id, method, criterion} = rule.record;
        lines.push("  " + plainLine(id) + " · " + plainLine(label) + " · " + room + reason + " · " + check);
        lines.push("    Plan " + approval + " · " + plainLine(method || "Method needed") + " · " + (criterion ? "Criterion · " + plainLine(criterion) : "Criterion needed"));
      } else {
        lines.push("  " + plainLine(label) + unit + "  " + result
          + (request ? " · issued limit " : " · limit ") + op + " " + threshold + " · " + room + reason + " · " + check);
      }
      if (rule.test) {
        const {id, subject, mode, line} = rule.test;
        if (request) {
          const count = plan && request.over != null && request.room != null && !request.issue
            ? request.over.toLocaleString("en-US") + " of " + plan.subjects.toLocaleString("en-US")
              + (plan.columns[0].toLowerCase() === "vessel" ? " vessels" : " IDs") + " over the request"
            : "";
          lines.push("    " + [`Request ${op} ${inUnit(request.bound)}` + (request.bound === request.original ? "" : ` (original ${inUnit(request.original)})`), goal(request),
            count, request.issue && plainLine(request.issue), request.quote && "“" + plainLine(request.quote) + "”"].filter(Boolean).join(" · "));
        }
        lines.push("    Test " + plainLine(id) + (line ? ` · ID ${subject} · ${plainLine(mode)} · line ${line}` : ""));
        if (plan) {
          const port = rule.value && study.inputs[rule.value];
          const record = port?.source ?? port?.citation;
          lines.push(`    Plan ${approval} · maximum ${plan.maximum} ${plainLine(rule.unit)} for each of ${plan.subjects} IDs`);
          if (record) lines.push("    " + plainLine(record.file) + (record.cell ? " · " + plainLine(record.cell) : "") + " · supplied at revision " + study.created);
          lines.push("    " + plan.columns.map(plainLine).join(" · "));
          if (plan.ids != null) lines.push(`    ${plan.ids} distinct IDs · ${plan.duplicates} repeated`);
          if (plan.observed != null && reading == null) lines.push(`    Observed ${plan.observed} ${plainLine(rule.unit)}`);
          if (plan.state === "confirmed") {
            if (!plan.scenarios) lines.push("    No separate mode readings for this revision.");
            for (const [i, row] of (plan.scenarios ?? []).entries()) {
              const unit = plainLine(rule.unit);
              const peak = row.observed == null ? "" : (row.room == null ? "≥ " : "") + row.observed + " " + unit;
              lines.push("    " + [i + 2, plainLine(plan.columns[i + 1]), row.status.replace("_", " "),
                `${row.ids}/${plan.subjects} IDs`, peak, row.room != null && `margin ${row.room} ${unit}`, row.request && "goal " + goal(row.request),
                row.subject && "ID " + row.subject, row.line && "line " + row.line, row.issue && plainLine(row.issue)]
                .filter(Boolean).join(" · "));
            }
            lines.push("    Customer validation open. Check what each column measures.");
          }
        }
      } else if ((rule.check || rule.origin?.file) && rule.result != null) {
        lines.push("    Comparison only. Service verification needs matching test evidence.");
      }
      for (const [key, tested] of Object.entries(basis?.conditions ?? {})) {
        const current = study.inputs[key], at = rule.record ? "applies at" : "tested at";
        lines.push(`    ${plainLine(current.name)} · ${at} ${tested.value} ${plainLine(tested.unit)} · now ${current.value} ${plainLine(current.unit)}`);
      }
      if (rule.register) {
        const {owner, method, criterion, related, level, stage, section} = rule.register;
        const label = /\.docx$/i.test(rule.origin?.file) ? " · requested owner " : " · workbook requests ";
        lines.push("    Assigned to " + who(rule.owner) + (owner ? label + plainLine(owner) : ""));
        lines.push("    Source · " + [method || "Method missing",criterion,level,stage,section || "Plan section missing",related].filter(Boolean).map(plainLine).join(" · "));
      }
      if (rule.scope) lines.push((revised ? "    Original scope · " : "    ") + plainLine(rule.scope));
      const source = rule.origin;
      if (source) {
        const label = revised || source.run !== study.run ? "Earlier request" : "Request";
        const sender = view.history?.find(h => h.kind === "run" && h.run === source.run)?.actor;
        const citation = source.quote || source.file + " · " + source.location + (rule.register && source.ref ? " · " + source.ref : "");
        lines.push("    " + label + " · " + plainLine(citation) + (sender ? " · sent by " + who(sender) : ""));
        const listed = source.requester;
        if (listed) lines.push("    Agent citation · " + [listed.file,listed.who,listed.name,listed.words,listed.text].map(plainLine).join(" · "));
      }
      // Quote the report. The runner supplies the verdict. The assessment note stays private.
      const {report, assessment} = rule.record ?? {};
      if (report) {
        // Resolve only within the cited register. A requested role confers no authority.
        const from = report.scope_from;
        const matches = from ? study.limits.filter(r => r.register?.id === from) : [];
        const [row] = matches;
        const entry = matches.length === 1 && source?.ref && row.origin?.ref === source.ref &&
          row.origin?.file === source.file && row.register.cells.scope && row.scope ? row : null;
        const scope = entry ? ["register " + from, entry.register.cells?.scope, entry.scope && "“" + entry.scope + "”"]
          : from != null ? ["register " + from + " not in this study"]
          : rule.record.plan?.state === "confirmed" && rule.record.method === "Analysis" ? ["member declaration"] : [];
        lines.push("    Report · “" + plainLine(report.finding) + "” · " + [report.file,report.location,report.ref].map(plainLine).join(" · "),
          "    Configuration · " + [report.configuration,report.cells?.configuration].filter(Boolean).map(plainLine).join(" · "),
          ...(scope.length ? ["    Scope · " + scope.filter(Boolean).map(plainLine).join(" · ")] : []),
          assessment?.outcome ? `    Owner assessment by ${who(assessment.by)} at revision ${assessment.at}` : "    No owner assessment");
      }
    }
    for (const [key, f] of Object.entries(study.outputs ?? {})) {
      if (f.value?.unavailable && !study.limits.some(r => r.value === key)) {
        lines.push("  " + plainLine(f.name) + " · Unavailable · " + plainLine(f.value.unavailable));
      }
    }
    for (const f of Object.values(study.inputs ?? {})) {
      if (f.citation) lines.push("  " + plainLine(f.name) + " · Agent read " + f.citation.value + " " + plainLine(f.unit)
        + " · " + plainLine(f.citation.file) + " · " + plainLine(f.why));
    }
    const gaps = new Set(study.gaps);
    for (const part of Object.values(study.parts ?? {})) if (part.gap) gaps.add(part.gap);
    for (const gap of gaps) lines.push((revised ? "  Originally open · " : "  Open · ") + plainLine(gap));
  }
  for (const p of Object.values(view.proposals)) {
    if (p.state !== "open") continue;
    lines.push("Awaiting " + p.needs.filter(k => !p.agreed.includes(k)).map(who).join(", ") + " · " + plainLine(p.why));
    if (p.comparison) lines.push("  " + plainLine(p.comparison));
  }
  for (const q of Object.values(view.questions)) {
    if (q.sent) continue;
    const label = q.answer ? "Reply saved" : q.followup ? "Optional follow-up" : "Question";
    lines.push(label + " · " + plainLine(q.question), "  " + plainLine(q.why));
    q.options.forEach((choice, i) => lines.push("  " + plainLine(choice.label)
      + (i === q.recommend ? " (recommended)" : "") + " · " + plainLine(choice.effect)));
  }
  return lines.join("\n") + "\n";
}
