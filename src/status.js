/**
 * The product's own word rules for text a person reads: the machinery words of A6 §12 (`machineryWords`, also run by the
 * vecteur-study-design skill's banned.mjs on any page) and the one filter for a line printed from a document or a
 * name the origin holds (`printable`). `vecteur status`, which this file printed, moved to the engine in v8.2 (row 2e).
 */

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

/** The one filter for every line the CLI prints from a project's document or the engine (review B3): a control
 * character (C0, DEL, C1) or a bidirectional mark, override or isolate becomes a space, on a terminal and off it, so
 * nothing a cloned folder holds can move the cursor, set the title, reach the clipboard or reorder what is read. */
export const printable = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ");
