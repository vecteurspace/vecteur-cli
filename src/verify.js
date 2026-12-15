/** Verify in the terminal (backlog v8.0 row 1f): the shipped independent review Run, started with `/verify`, and every
 * readable review of the study's sheet read as one state per deciding number: confirmed, differs, not verified.
 * A level of evidence, never a clearance. The rule is `./verify-rule.js`, GENERATED from the web's owner
 * (`frontend/src/run/verify-rule.ts`, `scripts/gen-contract.mjs`); this file only gathers and words. */
import { afterTurn, DISPUTED, readWords, setAsideSentence, sheetNumbers, verifyRule, verifySentence, VERIFY_TIMING } from "./verify-rule.js";

/** The words a review Run carries (runner/dock.json `review`, the web's dock words; tested equal). */
export const REVIEW_ASK = "Recompute independently: a second agent that did not write the study recomputes its deciding numbers with its own code. Nothing in the study changes.";
export const VERIFY_WORDS = Object.freeze({
  offer: "An agent that did not write this study recomputes its deciding numbers from its inputs. Nothing in the study changes.",
  note: "Confirmed means a second, independent computation agrees. It is not a clearance.",
  hint: "Verify: an agent that did not write this study recomputes its deciding numbers — /verify",
  carried: "It recomputes the sheet of turn {turn}; the latest turn wrote none.",
  timing: VERIFY_TIMING,
  stopped: "The last Verify stopped before it finished; the numbers it did not reach are not verified.",
  unread: "The last Verify ended without readable findings.",
  reason: "The second computation’s reason:",
  others: "Also computed, not bound to a number of the sheet (not verified):",
});

const withUnit = (figure, unit) => { const u = String(unit ?? "").trim(); return u && !/^(?:-|1|none)$/i.test(u) ? `${figure} ${u}` : String(figure); };

/** The words that name the sheet Verify recomputes when an earlier turn wrote it (a follow-up wrote none); else "". */
export const carriedSheetWords = record =>
  record?.sheet_of && record.sheet_of.turn < record.as_of_turn ? VERIFY_WORDS.carried.replace("{turn}", String(record.sheet_of.turn)) : "";

/** The rows of a study record's readable sheet (`sheet_of.turn`). */
export function sheetOf(record) {
  const turn = record?.sheet_of?.turn;
  if (!turn) return null;
  const own = rows => (Array.isArray(rows) ? rows : []).filter(row => row?.turn === undefined || row.turn === turn);
  return { deciding: own(record.deciding), requirements: own(record.requirements) };
}

/** Where a review Run sits: just after the newest writer turn before it that the record names (`turns[].run_id`). */
export function reviewAt(record, runs, runId) {
  const named = new Map((record?.turns ?? []).filter(turn => turn.run_id).map(turn => [turn.run_id, turn.n]));
  const index = runs.findIndex(row => row.response.run_id === runId);       // newest first
  for (const row of runs.slice(index + 1)) if (named.has(row.response.run_id)) return named.get(row.response.run_id) + 0.5;
  return 0.5;
}

/** The reading as the terminal prints it: one line per number, what differs first, every second figure with its turn,
 * the reviewer's reason on a number that differs, and the line that "confirmed" is not a clearance. */
export function verifyLines(sheet, reviews) {
  const numbers = sheetNumbers(sheet);
  const read = verifyRule(numbers, reviews);
  if (!read) return "";
  const label = key => {
    const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    return kind === "number" ? String(sheet.deciding.find(row => String(row.id) === id)?.label ?? id) : id;
  };
  const rows = [...read.rows].sort((a, b) => Number(b.state === "differs") - Number(a.state === "differs"));
  const lines = ["Verify"];
  for (const row of rows) {
    const number = numbers.find(item => item.key === row.key);
    const study = number.v.t ?? withUnit(number.v.n, number.v.unit);
    const seconds = row.seconds.map(item => `second computation ${afterTurn(item.at)} ${withUnit(item.figure, item.unit)}`);
    lines.push(`  ${label(row.key)}: ${row.state} (study ${study}${seconds.length ? `; ${seconds.join("; ")}` : ""})`);
    for (const item of row.seconds) if (item.note) lines.push(`    ${item.note}`);
    if (row.state === "differs") for (const item of row.seconds) if (item.state === "differs" && item.why.trim()) lines.push(`    ${VERIFY_WORDS.reason} ${item.why}`);
    if (row.state === "not verified") for (const reason of row.reasons) lines.push(`    ${reason}`);
  }
  if (read.others.length) lines.push(`  ${VERIFY_WORDS.others}`, ...read.others.map(item => `    ${item.quantity}${item.second === null ? "" : `: ${withUnit(item.second, item.unit)}`} (${afterTurn(item.at)})${item.differs ? readWords(withUnit(item.study, item.unit)) : ""}${item.disputes ? DISPUTED : ""}`));
  if (read.stopped) lines.push(VERIFY_WORDS.stopped);
  if (read.set_aside) lines.push(setAsideSentence(read.set_aside));
  lines.push(verifySentence(read.counts, read.others), VERIFY_WORDS.note);
  return lines.join("\n");
}

/** The time and cost of the last Verify of this Project, as the web says it (`RunPage.vue` reviewEstimate); before any,
 * its time limit and how it is charged (`VERIFY_TIMING`, the rule's owner). */
export function reviewEstimate(rows) {
  const last = rows.find(row => row.request?.review && row.response?.terminal && Number.isSafeInteger(row.response.duration_seconds) && row.response.duration_seconds > 0);
  if (!last) return VERIFY_TIMING;
  const seconds = last.response.duration_seconds;
  const time = seconds >= 60 ? `${Math.round(seconds / 60)} min` : `${seconds} s`;
  const estimate = last.response.usage?.estimated ? "an estimated " : "";
  const cost = last.customer_cost?.display ? `${estimate}${last.customer_cost.coverage === "incomplete" ? "≥ " : ""}${last.customer_cost.display}` : null;
  return `The last Verify here took ${time}${cost ? ` and cost ${cost}` : ""}.`;
}
