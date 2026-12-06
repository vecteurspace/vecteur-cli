import { progress, plainLine, terminalText, terminalBlockLines } from "./format.js";
import { EVENT_KINDS } from "./contract.js";

function elapsedSeconds(run, now) {
  if (!run) return null;
  const accepted = run.accepted_at;
  // Both owner duration and live age start at admission, never at local follow/restart.
  // Live age uses the client wall clock; invalid/future anchors are unavailable.
  const seconds = run.terminal ? run.duration_seconds
    : Number.isSafeInteger(accepted) && accepted >= 0 && accepted <= now / 1000
      ? Math.floor(now / 1000 - accepted) : null;
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
}

function elapsed(run, now) {
  if (!run) return null;
  const seconds = elapsedSeconds(run, now);
  if (seconds === null) return "Elapsed unavailable";
  const pad = value => String(value).padStart(2, "0");
  return "Elapsed " + (seconds >= 3600 ? `${Math.floor(seconds / 3600)}:` : "")
    + `${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/** The wire owns the facts; this is the turn as a reader sees it. */
export function runView(run, now = Date.now()) {
  const events = run?.events ?? [];
  let progressLine = "Waiting for Vecteur";
  for (const event of events) { const line = progress(event); if (line) progressLine = line.trim(); }
  return {
    subject: run ? { kind: "vecteur_run", id: run.run_id } : null,
    answer: events.findLast(event => event.kind === "synthesis")?.payload.markdown ?? "",
    artifacts: runArtifacts(events), progress: progressLine, terminal: run?.terminal ?? "",
    blocks: runBlocks(run), tasks: runTasks(events), elapsed: elapsed(run, now), seconds: elapsedSeconds(run, now),
  };
}

/** The agent's own task list as its latest `tasks` event left it (each event holds the whole list), else none. */
export function runTasks(events = []) {
  return events.reduce((last, event) => event.kind === "tasks" && (!last || event.seq >= last.seq) ? event : last, null)?.payload.items ?? [];
}

/** How far the list is, the web's words (TurnTasks.vue): `Task list: 1 of 3 done`, and while the turn runs, the task in
 * progress, by its present-continuous wording when the agent gave one. */
export function taskSummary(items, running = false) {
  const done = items.filter(item => item.status === "completed").length;
  const now = running ? items.find(item => item.status === "in_progress") : undefined;
  return `Task list: ${done} of ${items.length} done${now ? ` · ${now.active || now.subject}` : ""}`;
}

/** Current revision per path. */
export function runArtifacts(events = []) {
  const rows = new Map();
  for (const event of events) if (event.kind === "artifact") {
    const prior = rows.get(event.payload.path);
    if (!prior || event.payload.revision >= prior.revision) rows.set(event.payload.path, event.payload);
  }
  return [...rows.values()];
}

export function artifactRows(artifacts) {
  const first = new Map();
  return artifacts.map((artifact, index) => {
    const number = index + 1, sameBytesAs = first.get(artifact.cas_ref) ?? null;
    if (!sameBytesAs) first.set(artifact.cas_ref, number);
    return { artifact, number, sameBytesAs };
  });
}

/** Pure, replay-safe projection: one block per tool call (with its result once it arrived), one per note (an
 * assistant text that is not the answer), one per sub-agent or backgrounded command (its latest state), one for the
 * terminal, and one for any event kind this build does not know.
 * A block is committed once nothing before it is still running. */
/** The line under a message the engineer added, as the web says it (frontend/src/run/steering.ts). */
export const messageLine = (block, closed) => block.joined ? "Added while it worked" : closed ? "The run ended before using it" : "Waiting for the agent to reach it";

export function runBlocks(run) {
  if (!run) return [];
  const events = [...(run.events ?? [])].sort((a, b) => a.seq - b.seq);
  const closed = events.some(event => event.kind === "terminal");
  const byCall = new Map(), byItem = new Map(), blocks = [];
  for (const event of events) {
    const payload = event.payload;
    if (event.kind === "tool_call") {
      if (byCall.has(payload.call_id)) continue; // a reconnect may replay a prefix
      const block = { kind: "tool", key: `${run.run_id}:${payload.call_id}`, seq: event.seq, call: payload, result: null };
      byCall.set(payload.call_id, block); blocks.push(block);
    } else if (event.kind === "tool_result") {
      const block = byCall.get(payload.call_id);
      if (block && !block.result) block.result = payload;
    } else if (event.kind === "assistant_delta") {
      if (typeof payload?.text === "string" && payload.text.trim()) blocks.push({ kind: "note", key: `${run.run_id}:note:${event.seq}`, seq: event.seq, text: payload.text });
    } else if (event.kind === "message") {
      // The engineer's own words added mid-turn: one block, its line moved when the agent reached it (never guessed).
      const known = blocks.find(block => block.kind === "message" && block.id === payload.id);
      if (payload.state === "joined") { if (known) known.joined = true; }
      else if (!known) blocks.push({ kind: "message", key: `${run.run_id}:message:${payload.id}`, seq: event.seq, id: payload.id, text: payload.text, joined: false });
    } else if (event.kind === "background") {
      const known = byItem.get(payload.id);              // each event holds the item whole: the latest wins, in place
      if (known) known.item = payload;
      else { const block = { kind: "background", key: `${run.run_id}:background:${payload.id}`, seq: event.seq, item: payload };
        byItem.set(payload.id, block); blocks.push(block); }
    } else if (event.kind === "terminal") {
      blocks.push({ kind: "terminal", key: `${run.run_id}:terminal`, seq: event.seq, state: payload.state,
        lines: terminalBlockLines({ ...run, terminal: payload.state }) });
    } else if (!EVENT_KINDS.includes(event.kind)) {
      blocks.push({ kind: "unknown", key: `${run.run_id}:unknown:${event.seq}`, seq: event.seq, eventKind: String(event.kind) });
    }
  }
  let waiting = false, number = 0;
  for (const block of blocks) {
    // A message waits for the agent to reach it: printed once, so only when its line is final.
    waiting ||= (block.kind === "tool" && !block.result || block.kind === "background" && block.item.state === "running"
      || block.kind === "message" && !block.joined) && !closed;
    block.committed = !waiting;
    if (block.kind === "message") block.closed = closed;
    block.number = ++number;
  }
  return blocks;
}

const TOOL_LABEL = tool => String(tool).charAt(0).toUpperCase() + String(tool).slice(1);

/** `{tool, title, status, rows}`; `full` adds the call's input and the result excerpt. */
export function blockContent(block, { full = false } = {}) {
  if (block.kind === "terminal") return { title: `Terminal: ${block.state}`, rows: block.lines, status: block.state };
  if (block.kind === "background") {
    const { item } = block;
    const status = item.type === "shell" && item.state === "running" ? "still running" : item.state;
    const rows = [];
    if (item.type === "agent" && Number.isInteger(item.tools)) rows.push(`${item.tools} ${item.tools === 1 ? "tool" : "tools"}`);
    if (item.state === "running" && item.activity) rows.push(item.activity);
    if (item.unexpected) rows.push("not allowed by this Project's setting");
    // The verifier's reply is its words, never a status of the study (the study's check holds those).
    if (item.result && (full || item.state === "failed")) rows.push(item.state === "failed" ? item.result : `Reply (not a status): ${item.result}`);
    return { tool: item.type === "shell" ? "Command" : `Agent ${item.name}`, title: item.title, status, rows };
  }
  if (block.kind === "note") return { title: "Note", rows: [block.text], status: "ok" };
  if (block.kind === "message") return { title: "Your message", rows: [block.text, messageLine(block, block.closed)], status: block.joined ? "ok" : block.closed ? "unused" : "waiting" };
  if (block.kind === "unknown") return { title: `Unknown event kind: ${block.eventKind}`, rows: ["This CLI cannot read it; next: vecteur update"], status: "unknown" };
  const { call, result } = block;
  const status = result ? (result.ok ? "ok" : "failed") : block.committed ? "no result recorded" : "running";
  const rows = [];
  if (full) {
    rows.push(`Call: ${call.call_id}`, `Input: ${JSON.stringify(call.input)}`);
    if (result) rows.push(`${status} · ${result.bytes} B`, `Output excerpt:\n${result.excerpt || "(empty)"}`);
  } else if (result && !result.ok) {
    // A failed call's last line is usually its cause.
    const cause = result.excerpt.split("\n").filter(line => line.trim()).at(-1);
    if (cause) rows.push(cause);
  }
  return { tool: TOOL_LABEL(call.tool), title: call.title, status, rows };
}

/** Human text for plain/dumb and /details: one line per call, never JSON or terminal escape sequences. */
export function blockText(block, options = {}) {
  const content = blockContent(block, options);
  const head = `[${content.status}] ${content.tool ? content.tool + " " : ""}${content.title}`;
  const rows = content.rows.map(terminalText);
  return `${plainLine(head)}${rows.length ? ": " + rows.join("\n  ") : ""}`;
}
