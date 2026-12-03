/**
 * `vecteur status`: the text twin of the page (A6 §5.2, EXPERIENCE §3 rule 5), printed from the engine's one project
 * document (`ve status --json`) in fewer than 20 lines of 80 columns. It computes nothing the page does not: every
 * line is a field of the document or a lookup joining two (a requirement to its study's title, a pending change to
 * the design row it moves). An absent field is silent. `--json` passes the engine's document through untouched.
 *
 * The words are the page's (`frontend/src/page/labels.ts` and `doc.ts`; tests/status.test.js holds them equal), so
 * the terminal, the page and the Desktop say the same thing. The machinery words of A6 §12 never appear here.
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";

import { CliError } from "./errors.js";

/** The page's word table (A6 §5.1), the part the terminal paints. */
export const LABELS = {
  verdict: { meets: "Meets", fails: "Fails", unknown: "Not evaluated", "not evaluated": "Not evaluated" },
  state: { up_to_date: "Up to date", out_of_date: "Out of date", draft: "Draft" },
  copy: { this_computer: "This computer", shared: "The team's shared project", yours: "Yours, not shared yet",
    theirs: "From the team, not taken yet", both: "Both changed" },
};

/** A6 §12, the list for the product's own text (whole words, any case); a flag (`--json`) or a choice list
 * (`text|json|stream-json`) is a spelling to type, not prose. */
export const BANNED = ["hash", "sha", "sha256", "digest", "state id", "state_id", "schema", "ve.state", "revision", "revisions",
  "checkout", "run id", "runs", "replay", "replays", "replayed", "recomputed", "rule-checked", "unverified", "vouched", "lane",
  "lanes", "feed", "feeds", "wave", "waves", "seat", "seats", "slot", "slots", "kind", "held", "recorded", "not recorded",
  "claimed", "door", "trigger", "lineage", "session id", "git", "commit", "push", "pull", "merge", "upstream", "a sync",
  "stale", "pending", "freeze", "cache", "token", "tokens", "JSON", "TOML"];
/** Journey I: an identifier (snake_case), a revision object, a hex id (a user, a commit), the engine's own date notes. */
const PATTERNS = [/\br\d+\b/i, /\b\d+ (states|runs|replays|checks)\b/i, /\b\w+\.(json|toml|csv|py|md|txt|xlsx|jsonl)\b/i,
  /\b[a-z0-9]+_[a-z0-9_]+\b/i, /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/i, /\(the team act\)/i, /\bchecked here\b/i];
/** The banned words and patterns found in a text (empty when it is clean); `--flags` are removed first. */
export function machineryWords(text) {
  const prose = text.replace(/^[a-z]+(?:_[a-z]+)+: /gm, "")   // an error's code for scripts (`take_refused: …`) heads its line
    .replace(/(^|\s)--?[a-z][\w-]*/gi, "$1").replace(/\S*\|\S*/g, "");   // flags and a|b choices are spellings
  const found = BANNED.filter(word => new RegExp(`(^|[^\\w.-])${word.replace(/[.]/g, "\\.")}($|[^\\w-])`, "i").test(prose));
  return [...found, ...PATTERNS.filter(p => p.test(prose)).map(String)];
}

// ---------- the page's number and word forms (frontend/src/page/doc.ts) ----------
export function words(id) {
  const text = String(id).replace(/^.*\//, "").replace(/[_-]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}
export function num(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "string") return value;
  if (!Number.isFinite(value)) return "";
  const text = Number.isInteger(value) || Math.abs(value) >= 1000 ? String(Math.round(value))
    : Math.abs(value) >= 1 ? value.toFixed(2) : String(Number(value.toPrecision(3)));
  return text.replace(/^-/, "−");
}
export const withUnit = (value, unit) => { const text = num(value); return text && unit && unit !== "-" ? `${text} ${unit}` : text; };
export const missWord = sense => sense === "<=" || sense === "<" ? "over by" : sense === ">=" || sense === ">" ? "short by" : "off by";
const SENSE = { ">=": "≥", "<=": "≤", "==": "=", ">": ">", "<": "<" };
export function dateWord(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
const timeWord = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${dateWord(iso)}, ${d.toISOString().slice(11, 16)} UTC`; };
const stateWord = state => state ? LABELS.state[String(state).toLowerCase().replace(/[\s-]+/g, "_")] ?? "" : "";

/** The one filter for every line the CLI prints from a project's document or the engine (review B3): a control
 * character (C0, DEL, C1) or a bidirectional mark, override or isolate becomes a space, on a terminal and off it, so
 * nothing a cloned folder holds can move the cursor, set the title, reach the clipboard or reorder what is read. */
export const printable = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ");

/** The plain form for a pipe or a file: ASCII only (a name's accents dropped, the page's signs spelled). */
export function asciiOf(text) {
  return text.replace(/·/g, "-").replace(/→/g, "->").replace(/−/g, "-").replace(/≥/g, ">=").replace(/≤/g, "<=")
    .replace(/…/g, "...").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\x20-\x7e]/g, "?");
}
const fit = (line, width, more = "…") => [...line].length <= width ? line : [...line].slice(0, width - more.length).join("").trimEnd() + more;
function wrap(text, width, most) {
  const lines = [];
  let line = "";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.length <= most ? lines : [...lines.slice(0, most - 1), fit(lines.slice(most - 1).join(" "), width)];
}

// ---------- the document, read as the page reads it ----------
const isWorkspace = doc => doc?.kind === "workspace";
const studyDocs = doc => isWorkspace(doc) ? doc.studies ?? [] : [doc];
const studyOf = (doc, name) => studyDocs(doc).find(s => s.study?.name === name);
/** A study's name in words: its title, else its folder in words; the project of one is called by its own name. */
function studyLabel(doc, name) {
  if (!isWorkspace(doc) || name === ".") return projectTitle(doc);
  return studyOf(doc, name)?.study?.title || words(name ?? "");
}
export const projectTitle = doc => isWorkspace(doc) ? doc.title || doc.name : doc.study?.title || doc.study?.name || "";
function requirementsOf(doc) {
  const rows = isWorkspace(doc) ? doc.requirements ?? [] : (doc.requirements ?? []).map(r => ({ ...r, study: doc.study?.name, unit: undefined }));
  return [...rows].sort((a, b) => Number(b.verdict === "fails") - Number(a.verdict === "fails"));
}
/** The unit of the quantity a requirement judges: its own, else the unit of the result its study names (a lookup). */
function unitOf(doc, r) {
  if (r.unit !== undefined && r.unit !== null) return r.unit;
  const s = studyOf(doc, r.study), result = r.result ?? s?.requirements?.find(x => x.id === r.id)?.result;
  return s?.results?.find(x => x.id === result)?.unit ?? "";
}
const senseOf = (doc, r) => r.sense ?? studyOf(doc, r.study)?.requirements?.find(x => x.id === r.id)?.sense ?? "";
const designRow = (doc, key) => (doc.design ?? []).flatMap(g => g.rows ?? []).find(row => row.key === key);
/** "Baseline of 27 Nov 2026 · mission analysis · Elevation mask 5 → 10 deg" (the page's baselineName). */
function baselineLine(doc) {
  const b = doc.baseline;
  if (!b?.date) return "";
  const c = b.last_change, row = c ? designRow(doc, c.key) : undefined;
  const change = c ? `${row?.label ?? words(c.key)} ${num(c.old)} → ${withUnit(c.new, row?.unit)}` : "";
  return [`Baseline of ${dateWord(b.date)}`, isRawId(b.by) ? "" : b.by, change].filter(Boolean).join(" · ");
}
/** An account id a cloud take carries (32 hex, a UUID): never a person's name to paint. */
export const isRawId = text => /^[0-9a-f]{8}(-?[0-9a-f]{4}){3}-?[0-9a-f]{12}$|^[0-9a-f]{24,}$/i.test(String(text ?? ""));
function verdictLine(doc, rows) {
  const failing = rows.filter(r => r.verdict === "fails").length;
  const met = doc.verdict?.met ?? rows.filter(r => r.verdict === "meets").length, total = doc.verdict?.total ?? rows.length;
  if (!total) return "No requirement is set yet, so nothing is judged.";
  if (failing) return `${failing} of ${total} ${total === 1 ? "requirement fails" : "requirements fail"}.`;
  if (met === total) return total === 1 ? "1 of 1 requirement met." : `All ${total} requirements met.`;
  return `${met} of ${total} requirements met; ${total - met} not evaluated.`;
}
/** A pending item in the page's words: a change names the value it moves; the engine's own items, what they are. */
function itemTitle(doc, item) {
  if (item.kind === "change_request" || (item.value !== null && item.value !== undefined && item.kind !== "decision")) {
    const row = designRow(doc, item.about), what = row?.label ?? words(item.about ?? "");
    return item.value === null || item.value === undefined ? what : `${what} → ${withUnit(item.value, row?.unit)}`;
  }
  const where = item.study ? studyLabel(doc, item.study) : words(String(item.about ?? "").replace(/#.*$/, ""));
  return { decision: `A decision to review in ${where}`, conflict: `A value kept here differs from the team's in ${where}`,
    open: `Something to fix in ${where}` }[item.kind] ?? `A change to review in ${where}`;
}

/**
 * The text twin, as lines of at most `width` columns, fewer than 20 in all. `copy`: {yours, theirs} counts when a shared
 * place exists (else null: a solo project says nothing of copies). `reader`: who reads, as the host knows it.
 */
export function renderStatus(doc, { copy = null, reader = "", ascii = false, width = 80, most = 19 } = {}) {
  const head = [projectTitle(doc)];
  if (doc.purpose) head.push(...wrap(doc.purpose, width, 2));
  const baseline = baselineLine(doc);
  if (baseline) head.push(baseline);
  if (doc.copy?.unfinished) head.push(...wrap(doc.copy.unfinished, width, 2));   // ruling 36: one sentence, no lists
  else if (copy) {
    head.push([LABELS.copy.this_computer, `${LABELS.copy.yours} ${copy.yours ?? "?"}`,
      copy.theirs === null || copy.theirs === undefined ? "" : `${LABELS.copy.theirs} ${copy.theirs}`].filter(Boolean).join(" · "));
  }
  const rows = requirementsOf(doc), failing = rows.filter(r => r.verdict === "fails");
  const receipt = doc.receipt?.studies?.length ? doc.receipt : null;
  const late = new Set((receipt?.studies ?? []).filter(r => r.state === "not rerun yet").map(r => r.study));
  const verdict = [verdictLine(doc, rows)];
  if (doc.verdict?.on_current_baseline === false) verdict.push("Judged before the last baseline change: Out of date studies have not rerun on it.");
  const unchecked = (doc.unchecked ?? []).map(u => studyLabel(doc, u.study));
  if (unchecked.length) verdict.push(`Not checked on its present files: ${unchecked.join(", ")} · vecteur check`);

  // What needs you: the engine's one mapping (ruling 23), the same list the page reads (`reader.for_you`); a document
  // with no reader falls back on the name the host knows. Else one line saying who the others wait on.
  const pending = doc.pending ?? [], forYou = doc.reader?.for_you, acts = doc.reader?.acts_as ?? (reader ? [reader] : []);
  const mine = Array.isArray(forYou) ? pending.filter(p => forYou.includes(p.id))
    : reader ? pending.filter(p => p.to === reader || (p.actions ?? []).some(a => (a.people ?? []).includes(reader))) : [];
  const you = [];
  if (mine.length) {
    const item = mine[0];
    you.push(`For you · ${itemTitle(doc, item)}`);
    if (item.kind === "change_request" && item.why) you.push(...wrap(item.why, width - 2, 2).map(line => `  ${line}`));
    const variant = (doc.variants ?? []).find(v => v.set && item.about in v.set && v.set[item.about] === item.value);
    const person = item.from && !isRawId(item.from) && !["ve sync", "agent"].includes(item.from);   // the engine's own: no person
    const from = [person && `From ${item.from}`, variant && `the same change as the variant ${variant.name}`].filter(Boolean);
    if (from.length) you.push(`  ${from.join(" · ")}`);
    const can = (item.actions ?? []).some(a => a.verb === "approve" && (a.people ?? []).some(x => acts.includes(x)));
    you.push(`  ${can ? "Accept or Decline on the page" : "Open it on the page"}: vecteur open${mine.length > 1 ? ` · ${mine.length - 1} more for you` : ""}`);
  } else if (pending.length) {
    const to = [...new Set(pending.map(p => p.to).filter(to => to && !isRawId(to)))];
    you.push(pending.length === 1 ? `Waiting on ${to[0] ?? "nobody named"} · ${itemTitle(doc, pending[0])}`
      : `Waiting on others · ${pending.length}${to.length ? `: ${to.join(", ")}` : ""}`);
  }

  // The last receipt: what the background rerun moved (A6 §8.1), in engineering words.
  const rec = [];
  if (receipt) {
    rec.push(`${receipt.from === "check" ? "What the last check moved" : "Rerun in the background"} · ${timeWord(receipt.time)}`.replace(/ · $/, ""));
    for (const r of receipt.studies.slice(0, 2)) {
      // A requirement is (study, id): this study's row, else the one row of that id, never another study's (Y1).
      const req = id => { const same = rows.filter(x => x.id === id), row = same.find(x => x.study === r.study) ?? (same.length === 1 ? same[0] : undefined);
        return row?.label || row?.text || words(id); };
      const moved = [...(r.requirements ?? []).map(x => `${LABELS.verdict[x.new] ?? num(x.new)} (was ${LABELS.verdict[x.old] ?? num(x.old)}): ${req(x.id)}`),
        ...[...(r.inputs ?? []), ...(r.results ?? [])].map(x => `${designRow(doc, x.id)?.label ?? words(x.id)} ${num(x.old)} → ${num(x.new)}`)];
      const state = r.state === "not rerun yet" ? "not rerun yet" : r.state === "changing" ? "edited while it ran" : stateWord(r.state);
      rec.push(`  ${[studyLabel(doc, r.study), state, moved.slice(0, 2).join("; ")].filter(Boolean).join(" · ")}`);
    }
  }

  // Failing requirements, grouped by the study that evaluates them, as many as the 19 lines hold.
  const groups = [];
  for (const r of failing) {
    const g = groups.find(x => x.study === r.study) ?? (groups.push({ study: r.study, rows: [] }), groups.at(-1));
    g.rows.push(r);
  }
  const sections = [head, verdict, you, rec].filter(s => s.length);
  let room = most - sections.reduce((n, s) => n + s.length, 0) - (sections.length - 1);
  const shown = [];
  let left = failing.length;
  for (const g of groups) {
    if (room < 3 + (left > g.rows.length ? 1 : 0)) break;
    const state = late.has(g.study) ? "not rerun yet" : stateWord(g.rows.find(r => r.state)?.state);
    shown.push([`Evaluated by ${studyLabel(doc, g.study)}`, state].filter(Boolean).join(" · "));
    room -= 1;
    for (const r of g.rows) {
      if (room < 2 + (left > 1 ? 1 : 0)) break;
      const unit = unitOf(doc, r), sense = senseOf(doc, r);
      const value = r.value === null || r.value === undefined ? "not computed" : withUnit(r.value, unit);
      const limit = r.limit === null || r.limit === undefined ? "" : `required ${SENSE[sense] ?? ""} ${withUnit(r.limit, unit)}`.replace(/\s+/g, " ");
      const miss = r.margin === null || r.margin === undefined ? "" : `${missWord(sense)} ${withUnit(Math.abs(r.margin), unit)}`;
      shown.push(`  ${r.label || r.text || words(r.id)}`, `    ${[value, limit, miss].filter(Boolean).join(" · ")}`);
      room -= 2; left -= 1;
    }
  }
  if (left > 0) shown.push(`And ${left} more failing · vecteur open`);
  verdict.splice(1, 0, ...shown);

  const lines = sections.flatMap((s, i) => i ? ["", ...s] : s);
  return lines.map(printable).map(line => ascii ? fit(asciiOf(line), width, "...") : fit(line, width));
}

/** A folder that is not a project: how to start, in three lines. */
export const START = [
  "This folder is not a Vecteur project yet. To start one:",
  "  vecteur           work here with your own agent (Claude Code or Codex)",
  "  vecteur sync <project> [dir]   take the team's project from Vecteur Cloud",
];

/** `ve <argv>` with its stdout collected (the document); stderr passes through. */
export function engineOutput(ve, argv, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(ve[0], [...ve.slice(1), ...argv], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out = [], err = [];
    child.stdout.on("data", chunk => out.push(chunk));
    child.stderr.on("data", chunk => err.push(chunk));
    child.once("error", error => reject(new CliError("engine_unavailable", `${ve[0]} could not start: ${error.code ?? "spawn failed"}`)));
    child.once("close", code => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

/** `vecteur check` (R10): the engine's check (`ve check --json`), said in the page's words: whether it passed, what to fix,
 * then the text twin; no status counts, no identifier where a label exists, no engine note. `--json` and `-v` are the engine's. */
export async function checked(ve, argv, { cwd, env, out = process.stdout }) {
  const ran = await engineOutput(ve, [...argv, "--json"], { cwd, env }), read = async r => { try { return JSON.parse(r.stdout.toString("utf8")); } catch { return null; } };
  const rep = await read(ran);
  if (!rep?.requirements) { out.write(ran.stdout); process.stderr.write(ran.stderr); return ran.code; }
  const doc = await read(await engineOutput(ve, ["status", "--json"], { cwd, env })), fails = (rep.failures ?? []).map(f => `  ${f.what}${f.fix ? ` · ${f.fix}` : ""}`);
  const lines = [rep.ok ? "Checked on this computer: every program reran, and the numbers below are its answer." : `The check did not pass: ${fails.length} to fix.`,
    ...fails, ...(doc ? ["", ...renderStatus(doc, { ascii: false })] : [])];
  out.write(lines.map(printable).map(line => out.isTTY ? line : asciiOf(line)).join("\n") + "\n");
  return ran.code;
}

/** `vecteur status [--json]` in cwd. */
export async function status(command = {}, { cwd = process.cwd(), env = process.env, out = process.stdout } = {}) {
  const door = await import("./door.js");
  const ascii = !out.isTTY;
  const say = lines => out.write(lines.map(printable).map(line => ascii ? asciiOf(line) : line).join("\n") + "\n");
  if (!door.studyKind(cwd)) {
    if (command.json) throw new CliError("not_a_project", "This folder is not a Vecteur project: there is no document to print");
    say(START);
    return 0;
  }
  const ve = await door.engineCommand(cwd, env);
  if (!ve) throw new CliError("engine_unavailable", door.NO_ENGINE);
  const engineEnv = door.safe(await door.engineEnv(cwd, env));
  const result = await engineOutput(ve, ["status", "--json"], { cwd, env: engineEnv });
  if (command.json) {                                  // the engine's document, byte for byte, and its exit code
    out.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code;
  }
  let doc;
  try { doc = result.code === 0 ? JSON.parse(result.stdout.toString("utf8")) : null; } catch { doc = null; }
  if (!doc) {   // the engine failing (not its exit 2, "no document yet"): its own error in one sentence, never "Draft" over it (C10)
    const said = `${result.stdout.toString("utf8")}\n${result.stderr}`, why = result.code !== 2 && /Traceback|Error\b/.test(said)
      ? said.split("\n").map(line => line.trim()).filter(Boolean).at(-1) : "";
    say(why ? [basename(cwd), `The engine could not read this project: ${why.replace(/^ve [a-z-]+: /, "").replace(/\.$/, "")}.`, "  vecteur check     run every study once and say what fails"]
      : [basename(cwd), "Draft · nothing here has been checked yet.", "  vecteur check     run every study once and judge its requirements"]);
    return why ? 1 : 0;
  }
  const { copyCounts } = await import("./sync.js");
  const copy = await copyCounts(cwd, doc, env);
  out.write(renderStatus(doc, { copy, reader: doc.reader?.name ?? env.VE_USER ?? "", ascii }).join("\n") + "\n");
  return 0;
}
