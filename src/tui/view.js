import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import { parseMarkdown } from "../markdown.js";
import { blockContent, taskSummary } from "../blocks.js";
import { terminalText } from "../format.js";

/*
 * The body of the cloud terminal is drawn as Claude Code 2.1.337 draws its interactive terminal (dark theme),
 * element for element: glyphs, colours, indentation and blank-line spacing are the ones captured from the real
 * binary (~/Vecteur/runtime/v8/LOOK/ref, inventory in REFERENCE.md). Vecteur's own facts sit where Claude Code
 * puts its analogous ones: the three-line header, the footer under the input, the completion line after a turn.
 */
const PALETTE = Object.freeze({ text: [255, 255, 255], secondary: [153, 153, 153], rule: [136, 136, 136],
  success: [78, 186, 101], error: [255, 107, 128], code: [177, 185, 249], warning: [255, 193, 7],
  spinner: [215, 119, 87], shimmer: [235, 159, 127], mark: [105, 215, 239], band: [55, 55, 55] });

const channel = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
const cube = [0, 95, 135, 175, 215, 255];
function xterm256([r, g, b]) {
  const near = v => cube.reduce((best, c, i) => Math.abs(c - v) < Math.abs(cube[best] - v) ? i : best, 0);
  const [i, j, k] = [near(r), near(g), near(b)], rgb = [cube[i], cube[j], cube[k]];
  const level = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10))), grey = 8 + level * 10;
  const distance = c => (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2;
  return distance([grey, grey, grey]) < distance(rgb) ? 232 + level : 16 + 36 * i + 6 * j + k;
}

/** Colour roles as SGR parameters: truecolor as captured, else the nearest xterm-256 colour. A light background
 * (not captured: Claude Code's light theme is a setting) keeps every role but white text, which takes the
 * terminal's own foreground, and a light input band. */
export function claudeTheme({ truecolor = true, light = false } = {}) {
  const code = (rgb, layer = 38) => truecolor ? `${layer};2;${rgb.join(";")}` : `${layer};5;${xterm256(rgb)}`;
  const roles = Object.fromEntries(Object.entries(PALETTE).map(([role, rgb]) => [role, code(rgb, role === "band" ? 48 : 38)]));
  if (light) Object.assign(roles, { text: "", band: code([230, 230, 230], 48) });
  return Object.freeze({ ...roles, primary: "", strong: "1", dim: "2", em: "3", link: "4" });
}
export const DEFAULT_THEME = claudeTheme();
/** The theme for a terminal that reported its colours (OSC 10/11). */
export const reportedTheme = ({ bg }, truecolor) => claudeTheme({ truecolor, light: !!bg && luminance(bg) > 0.4 });
const themeOf = color => color === true ? DEFAULT_THEME : color || null;
const RESET = { 1: "22", 2: "22", 3: "23", 4: "24", 7: "27", 38: "39", 48: "49" };
// Targeted resets, never SGR 0: a role inside the input band must not clear the band.
export const style = (value, code, theme) => {
  if (!theme || !code || !value) return value;
  const close = []; const parts = code.split(";");
  for (let i = 0; i < parts.length; i++) {
    const n = Number(parts[i]);
    if (n === 38 || n === 48) { close.push(RESET[n]); i += parts[i + 1] === "5" ? 2 : 4; }
    else close.push(RESET[n] ?? ((n >= 30 && n <= 37) || (n >= 90 && n <= 97) ? "39" : "0"));
  }
  return `\x1b[${code}m${value}\x1b[${[...new Set(close)].join(";")}m`;
};
const paint = (value, role = "primary", theme) => style(value, theme?.[role], theme);
const bold = (value, role, theme) => style(value, theme ? ["1", theme[role]].filter(Boolean).join(";") : "", theme);

// The working indicator: Claude Code's glyphs, forward then back (captured at about 120 ms a frame).
const GLYPHS = ["·", "✢", "*", "✶", "✻", "✽"];
export const SPINNER = Object.freeze([...GLYPHS, ...[...GLYPHS].reverse()]);
// A turn's verb is chosen once per Run (stable across redraws and replays), present while working, past when done.
const VERBS = [["Brewing", "Brewed"], ["Churning", "Churned"], ["Cogitating", "Cogitated"], ["Computing", "Computed"],
  ["Crunching", "Crunched"], ["Deliberating", "Deliberated"], ["Mulling", "Mulled"], ["Pondering", "Pondered"],
  ["Ruminating", "Ruminated"], ["Simmering", "Simmered"], ["Working", "Worked"]];
export const turnVerb = (id, past = false) => {
  let hash = 0; for (const char of String(id ?? "")) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return VERBS[hash % VERBS.length][past ? 1 : 0];
};
/** Claude Code's duration words: 4s, 1m 5s, 2h 3m. */
export function duration(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

const printableAscii = /^[\x20-\x7e]*$/;
const measure = value => printableAscii.test(value) ? value.length : stringWidth(value);
// Each wrapped row closes whatever style is still open and the next row reopens it: a role never
// rides a line feed into a row that is later dropped or drawn by someone else.
const CLOSE = { 1: "22", 2: "22", 3: "23", 4: "24", 7: "27" };
function seal(lines) {
  let open = [];
  return lines.map(line => {
    const head = open.length ? `\x1b[${open.join(";")}m` : "";
    for (const [, list] of line.matchAll(/\x1b\[([0-9;]*)m/g)) {
      const parts = list.split(";");
      for (let i = 0; i < parts.length; i++) {
        const n = Number(parts[i] || 0);
        if (n === 38 || n === 48) { const width = parts[i + 1] === "5" ? 3 : 5; open = open.filter(g => !g.startsWith(`${n};`)); open.push(parts.slice(i, i + width).join(";")); i += width - 1; }
        else if (n === 0) open = [];
        else if (n === 39 || n === 49) open = open.filter(g => !g.startsWith(n === 39 ? "38;" : "48;") && !(n === 39 ? /^(3[0-7]|9[0-7])$/ : /^(4[0-7]|10[0-7])$/).test(g));
        else if (["22", "23", "24", "27"].includes(String(n))) open = open.filter(g => CLOSE[g] !== String(n));
        else open.push(String(n));
      }
    }
    const tail = open.length ? `\x1b[${[...new Set(open.map(g => CLOSE[g] ?? (g.startsWith("48") || /^(4[0-7]|10[0-7])$/.test(g) ? "49" : "39")))].join(";")}m` : "";
    return head + line + tail;
  });
}
// Cached wraps own only immutable text rows; each caller receives a separate array.
const wrapped = new Map();
const wrap = (value, width, wordWrap = true) => {
  width = Math.max(1, width);
  const key = value.length <= 512 ? `${width}:${wordWrap}:${value}` : null;
  if (key && wrapped.has(key)) return [...wrapped.get(key)];
  const lines = !value.includes("\n") && measure(value) <= width ? [value]
    : seal(wrapAnsi(value, width, { hard: true, trim: false, wordWrap }).split("\n"));
  if (key) {
    if (wrapped.size === 128) wrapped.delete(wrapped.keys().next().value);
    wrapped.set(key, Object.freeze([...lines]));
  }
  return lines;
};
// Prose wraps at word boundaries and drops the break's leading space; the composer keeps every space.
const prose = (value, width) => seal(wrapAnsi(value, Math.max(1, width), { hard: true, trim: true }).split("\n"));
const pad = (value, width) => value + " ".repeat(Math.max(0, width - measure(value)));

// Display-cell truncation with an ellipsis; never more work than the visible width needs.
function trimEnd(value, max) {
  const safe = terminalText(value);
  if (measure(safe) <= max) return safe;
  const chars = [...safe].slice(0, Math.max(0, max));
  while (chars.length && measure(chars.join("")) > max - 1) chars.pop();
  return chars.join("") + "…";
}
function trimStart(value, max) {
  const safe = terminalText(value);
  if (measure(safe) <= max) return safe;
  const chars = [...safe].slice(-Math.max(1, max));
  while (chars.length && measure(chars.join("")) > max - 1) chars.shift();
  return "…" + chars.join("");
}

function inline(tokens, theme) {
  return tokens.map(token => {
    const href = token.href && /^https?:\/\//i.test(token.href) ? ` <${token.href}>` : "";
    const value = token.text + href;
    return token.kind === "strong" ? paint(value, "strong", theme)
      : token.kind === "em" ? paint(value, "em", theme)
        : token.kind === "code" ? paint(value, "code", theme)
          : token.kind === "link" ? paint(value, "link", theme) : value;
  }).join("");
}

const numeric = /^[-+−~≈<>≤≥±]?\s?\d[\d.,]*(?:\s?[^\s\d]\S*)?$/;
function table(block, width, theme) {
  const grid = [block.header, ...block.rows].map(row => row.map(cell => inline(cell, null)));
  const columns = Math.max(...grid.map(row => row.length));
  const widths = Array.from({ length: columns }, (_, i) => Math.max(1, ...grid.map(row => measure(row[i] ?? ""))));
  if (widths.reduce((a, b) => a + b, 0) + 3 * (columns - 1) > width) {
    // Too wide for the terminal: one record per row, never a clipped column.
    const lines = [];
    block.rows.forEach((row, index) => {
      lines.push(paint(`Record ${index + 1}`, "strong", theme));
      row.forEach((cell, column) => lines.push(...wrap(`${paint(grid[0]?.[column] || `Column ${column + 1}`, "secondary", theme)}  ${inline(cell, theme)}`, width)));
    });
    return lines;
  }
  const right = widths.map((_, i) => block.rows.length > 0 && block.rows.every(row => numeric.test(inline(row[i] ?? [], null).trim() || "0")));
  const cell = (value, i) => right[i] ? " ".repeat(Math.max(0, widths[i] - measure(value))) + value : pad(value, widths[i]);
  const bar = paint(" │ ", "rule", theme);
  return [paint(grid[0].map((value, i) => pad(value, widths[i])).join(" │ "), "strong", theme),
    paint(widths.map(w => "─".repeat(w)).join("─┼─"), "rule", theme),
    ...grid.slice(1).map(row => widths.map((_, i) => cell(row[i] ?? "", i)).join(bar))];
}

/** Shared web grammar, drawn as Claude Code draws an answer: `- ` and `1. ` list markers, code spans in the code
 * colour without backticks, fenced code as plain indented lines, one blank line between blocks. */
export function markdownView(source, width, color = true) {
  const theme = themeOf(color), lines = [];
  for (const block of parseMarkdown(terminalText(source))) {
    if (block.kind === "table") lines.push(...table(block, width, theme));
    else if (block.kind === "codeblock") lines.push(...wrap(block.text, width, false));
    else if (block.kind === "hr") lines.push(paint("─".repeat(Math.min(width, 48)), "rule", theme));
    else if (block.kind === "list") {
      const count = [0, 0];                       // the web grammar's items: one level of nesting, numbered per level
      block.items.forEach(item => {
        count[item.depth] += 1; if (!item.depth) count[1] = 0;
        const prefix = "  ".repeat(item.depth) + (item.ordered ? `${count[item.depth]}. ` : "- ");
        prose(inline(item.inline, theme), width - prefix.length).forEach((line, i) => lines.push((i ? " ".repeat(prefix.length) : prefix) + line));
      });
    } else {
      let value = inline(block.inline, theme);
      if (block.kind === "heading") value = paint(value, "strong", theme);
      if (block.kind === "quote") lines.push(...prose(value, width - 2).map(line => paint("│ ", "rule", theme) + line));
      else lines.push(...prose(value, width));
    }
    lines.push("");
  }
  while (lines.at(-1) === "") lines.pop();
  return lines.join("\n");
}

// The `⎿` elbow under a call: the first row carries it, the next rows align under its text.
// Captured bytes: the elbow and the input prompt end in a no-break space; the open path of a folded read does not.
const ELBOW = "  ⎿ \u00a0", UNDER = "     ", OPEN = "  ⎿  ";
const elbowRows = (rows, theme) => rows.map((row, i) => (i ? UNDER : paint(ELBOW, "secondary", theme)) + row);
// Claude Code counts the lines it holds; the wire holds an excerpt, so what was cut is said in bytes.
const kb = bytes => `${(bytes / 1024).toFixed(1)} KB`;
const MORE = (count, theme, cut = 0) => UNDER + paint(`… +${count} lines${cut ? ` and ${kb(cut)} more` : ""} (ctrl+o to expand)`, "dim", theme);
const str = value => typeof value === "string" && value.trim() ? value : null;

/** The call as Claude Code names it: `Bash(command)`, `Write(path)`, `Update(path)`, `Fetch(url)`, … The slot runs
 * Claude Code's own tools; the wire's `tool` kind and `input` say which one and with what. */
export function callForm(call) {
  const input = call.input && typeof call.input === "object" ? call.input : {};
  if (call.tool === "bash" || call.tool === "python") return { name: "Bash", args: str(input.command) ?? call.title };
  if (call.tool === "read") return { name: "Read", args: call.title };
  if (call.tool === "write") return { name: "Write", args: call.title };
  if (call.tool === "edit") return { name: "Update", args: call.title };
  if (call.tool === "search") return { name: "Search", args: str(input.pattern) ?? call.title };
  if (call.tool === "web") return str(input.url) ? { name: "Fetch", args: input.url } : { name: "Web Search", args: `"${str(input.query) ?? call.title}"` };
  if (call.tool === "skill") return { name: "Skill", args: str(input.skill) ?? call.title };
  return { name: call.title || String(call.tool), args: null };
}

// A shown command keeps two lines; the rest is folded into an ellipsis.
const argText = args => {
  const raw = String(args).replace(/\n+$/, "").split("\n").map(terminalText);
  return raw.slice(0, 2).join("\n") + (raw.length > 2 ? "…" : "");
};

function header(bullet, name, args, width, theme) {
  const text = `${paint(terminalText(name), "strong", theme)}${args === null ? "" : `(${argText(args)})`}`;
  return text.split("\n").flatMap((part, i) => wrap(part, width - 2).map((row, j) => (i || j ? "  " : `${bullet} `) + row));
}

// Output rows: three lines, then `… +N lines (ctrl+o to expand)`; a long line keeps at most two rows.
function outputRows(excerpt, width, role, theme, { cut = 0 } = {}) {
  const lines = excerpt.replace(/\n+$/, "").split("\n");
  const shown = lines.length > 3 ? lines.slice(0, 3) : lines;
  const rows = shown.flatMap(line => {
    const parts = wrap(terminalText(line), width - UNDER.length);
    return (parts.length > 2 ? [parts[0], trimEnd(parts[1], width - UNDER.length - 1) + "…"] : parts).map(part => paint(part, role, theme));
  });
  const out = elbowRows(rows, theme);
  if (lines.length > 3) out.push(MORE(lines.length - 3, theme, cut));
  else if (cut) out.push(UNDER + paint(`… +${kb(cut)} more (ctrl+o to expand)`, "dim", theme));
  return out;
}

function toolLines(block, width, theme, { tick = null } = {}) {
  const { call, result } = block;
  const running = !result && !block.committed;
  const bullet = !result ? paint(running && tick !== null && Math.floor(tick / 4) % 2 ? " " : "●", "secondary", theme)
    : paint("●", result.ok ? "success" : "error", theme);
  const { name, args } = callForm(call);
  const out = header(bullet, name, args, width, theme);
  if (!result) { out.push(paint(ELBOW + (running ? "Running…" : "No result recorded"), "secondary", theme)); return out; }
  const input = call.input && typeof call.input === "object" ? call.input : {};
  const excerpt = String(result.excerpt ?? "");
  const cut = Number.isSafeInteger(result.bytes) ? Math.max(0, result.bytes - Buffer.byteLength(excerpt)) : 0;
  if (!result.ok) {
    out.push(...outputRows(excerpt.trim() ? excerpt : "Error", width, "error", theme, { cut }));
  } else if (call.tool === "write" && typeof input.content === "string") {
    // The wire clips a call's input at 16 384 characters (with `…`): past that the count would be a guess.
    const clipped = input.content.length > 16384;
    const lines = input.content.replace(/\n$/, "").split("\n"), digits = String(lines.length).length + 1;
    out.push(paint(ELBOW, "secondary", theme) + (clipped ? `Wrote ${paint(terminalText(call.title), "strong", theme)}`
      : `Wrote ${paint(String(lines.length), "strong", theme)} line${lines.length === 1 ? "" : "s"} to ${paint(terminalText(call.title), "strong", theme)}`));
    lines.slice(0, 10).forEach((line, i) => out.push(...wrap(UNDER + paint(`${String(i + 1).padStart(digits)} `, "dim", theme) + terminalText(line), width).slice(0, 1)));
    if (lines.length > 10) out.push(clipped ? UNDER + paint("… more (ctrl+o to expand)", "dim", theme) : MORE(lines.length - 10, theme));
  } else if (call.tool === "edit") {
    out.push(paint(ELBOW, "secondary", theme) + `Updated ${paint(terminalText(call.title), "strong", theme)}`);
  } else if (!excerpt.trim()) {
    out.push(paint(ELBOW + "(No content)", "secondary", theme));
  } else out.push(...outputRows(excerpt, width, "primary", theme, { cut }));
  return out;
}

// Claude Code folds a plain `cat`/`head`/`tail` command into the reads (captured) and, by the same rule, a plain
// `grep`/`rg`/`find` into the searches; anything with a pipe, a list or a redirection stays a Bash call.
const READ_COMMAND = /^\s*(?:cat|head|tail)\s+[^|;&<>`$()\n]+$/, SEARCH_COMMAND = /^\s*(?:grep|egrep|rg|find)\s+[^|;&<>`$()\n]+$/;
const foldKind = block => {
  if (block.kind !== "tool") return null;
  if (block.call.tool === "read" || block.call.tool === "search") return block.call.tool;
  const command = block.call.tool === "bash" ? str(block.call.input?.command) : null;
  return command && READ_COMMAND.test(command) ? "read" : command && SEARCH_COMMAND.test(command) ? "search" : null;
};
const openPath = block => block.call.tool === "bash" ? `$ ${block.call.input.command}` : block.call.title;
/** Consecutive reads and searches fold into one line, as Claude Code folds them: `Read 2 files (ctrl+o to expand)`;
 * while one is open, `● Reading 1 file… (ctrl+o to expand)` with the open path under the elbow. */
function groupLines(item, width, theme, { tick = null } = {}) {
  const reads = item.members.filter(m => foldKind(m) === "read").length, searches = item.members.length - reads;
  const failed = item.members.filter(m => m.result && !m.result.ok).length;
  const open = item.members.find(m => !m.result && !m.committed);
  const hint = paint("(ctrl+o to expand)", "secondary", theme);
  if (open) {
    const blink = tick !== null && Math.floor(tick / 4) % 2 ? " " : "●";
    const doing = [searches ? `Searching for ${bold(String(searches), "primary", theme)} ${searches === 1 ? "pattern" : "patterns"}` : "",
      reads ? `${searches ? "reading" : "Reading"} ${bold(String(reads), "primary", theme)} ${reads === 1 ? "file" : "files"}` : ""].filter(Boolean).join(", ");
    return [...wrap(`${paint(blink, "secondary", theme)} ${doing}… ${hint}`, width), ...wrap(paint(OPEN + terminalText(openPath(open)), "secondary", theme), width).slice(0, 1)];
  }
  const count = (n, word, cap) => `${paint(`${cap ? word[0].toUpperCase() + word.slice(1) : word} `, "secondary", theme)}${bold(String(n), "secondary", theme)}`;
  const parts = [searches ? `${count(searches, "searched for", true)}${paint(searches === 1 ? " pattern" : " patterns", "secondary", theme)}` : "",
    reads ? `${count(reads, "read", !searches)}${paint(reads === 1 ? " file" : " files", "secondary", theme)}` : ""].filter(Boolean);
  const failure = failed ? `${paint(" · ", "secondary", theme)}${paint(`${failed} failed`, "error", theme)}` : "";
  return wrap(`  ${parts.join(paint(", ", "secondary", theme))}${failure}${paint(" (ctrl+o to expand)", "secondary", theme)}`, width);
}

function answerLines(text, width, theme, bullet = "text") {
  return markdownView(text, width - 2, theme).split("\n").map((line, i) => (i ? (line ? "  " : "") : paint("●", bullet, theme) + " ") + line);
}

/** The transcript items of a turn: tool calls, notes, sub-agents, with consecutive reads and searches folded into one
 * group. An item commits (prints once to scrollback) when its calls are done and something follows it. */
export function displayItems(blocks = []) {
  const closed = blocks.some(block => block.kind === "terminal"), items = [];
  for (const block of blocks) {
    if (block.kind === "terminal") continue;
    const folds = !!foldKind(block);
    const last = items.at(-1);
    if (folds && last?.kind === "group") last.members.push(block);
    else if (folds) items.push({ kind: "group", key: block.key, members: [block] });
    else items.push(block);
  }
  return items.map((item, index) => item.kind !== "group" ? item
    : { ...item, committed: item.members.every(m => m.committed) && (index < items.length - 1 || closed) });
}

/** One transcript item's rows, without the blank row that precedes it. */
export function richItem(item, columns = 80, color = true, options = {}) {
  const theme = themeOf(color), width = Math.max(20, columns);
  if (item.kind === "group") return groupLines(item, width, theme, options);
  if (item.kind === "tool") return toolLines(item, width, theme, options);
  if (item.kind === "note") return answerLines(item.text, width, theme);
  // A message the engineer added mid-turn: their own words as an ask is drawn, its line under them.
  if (item.kind === "message") return [...userRows(item.text, width, theme), paint(`  ${blockContent(item).rows[1]}`, "secondary", theme)];
  const c = blockContent(item);
  const ok = ["ok", "completed", "still running"].includes(c.status), running = ["running", "still running"].includes(c.status);
  const bullet = paint("●", running ? "secondary" : ok ? "success" : "error", theme);
  const name = item.kind === "background" ? item.item.type === "shell" ? "Bash" : "Agent" : c.title;
  const out = header(bullet, name, item.kind === "background" ? item.item.title : null, width, theme);
  const rows = item.kind === "background" ? [...(running ? [item.item.type === "shell" ? "Running in the background" : "Running…"] : []), ...c.rows] : c.rows;
  out.push(...elbowRows(rows.flatMap(row => wrap(terminalText(row).trim(), width - UNDER.length)).map(row => paint(row, "secondary", theme)), theme));
  return out;
}
/** The same item for callers that print one committed block. */
export const richBlock = (block, columns = 80, color = true) => richItem(block, columns, color).join("\n");

const execution = view => view.location && view.location !== "Vecteur cloud" ? view.location : "Cloud";
const customOrigin = view => view.origin && view.origin !== "https://vecteur.space" ? view.origin : "";
// Vecteur's mark in the slot where Claude Code draws its own: three rows, the text column at 11.
const MARK = ["▝▙   ▟▘", " ▝▙ ▟▘", "  ▝█▘"];

/** The header, as Claude Code's: mark, then name and version, model and route, folder. Live while the transcript is
 * empty, then committed once to scrollback. */
export function richHeader(view, columns = 80, color = true) {
  const theme = themeOf(color), width = Math.max(20, columns) - 11;
  const signed = !view.account ? " · Not signed in" : view.offline ? " · Offline" : "";
  const label = `v${view.version ?? ""}${view.channel === "preview" ? " · Preview" : ""}`;
  const origin = customOrigin(view), directory = view.directory ? terminalText(view.directory) : "";
  const rows = [`${paint("Vecteur", "strong", theme)} ${paint(trimEnd(label, width - 8), "secondary", theme)}`,
    paint(trimEnd(`${view.model} · ${execution(view)}${signed}`, width), "secondary", theme),
    directory && origin && measure(directory) + 3 + measure(origin) <= width
      ? `${paint(directory, "secondary", theme)}${paint(" · ", "secondary", theme)}${paint(terminalText(origin), "code", theme)}`
      : paint(trimStart(directory, width), "secondary", theme)];
  if (origin && !rows[2].includes(terminalText(origin))) rows.push(paint(trimEnd(origin, width), "code", theme));
  return besideMark(rows, color);
}
/** Vecteur's mark beside rows of text, the text at column 11: the header above, and the banner over the user's own
 * agent (inside.js). */
export const besideMark = (rows, color = true) => rows.map((row, i) => pad(paint(MARK[i] ?? "", "mark", themeOf(color)), 11) + row);

// The placeholder of an empty session: Claude Code's `Try "…"`, with a Vecteur ask.
const SUGGESTION = 'Try "compare orbit options for an Earth-observation mission"';
// Activity words the footer never repeats: the input and the working line already say them.
const QUIET = new Set(["Ready", "Running", "Starting", ""]);

// One terminal owns this cache. Cursor movement never rewraps unrelated paragraphs.
let composerText;
const composerLayouts = new Map();
/** The visible draft rows and where the cursor sits among them. */
function composerViewport(composer, cursor, width, height) {
  if (composerText !== composer) { composerLayouts.clear(); composerText = composer; }
  let composerLayout = composerLayouts.get(width);
  if (!composerLayout) {
    const paragraphs = [], lines = []; let offset = 0;
    for (const text of composer.split("\n")) {
      paragraphs.push({ text, offset, row: lines.length });
      lines.push(...wrap(terminalText(text), width, false)); offset += text.length + 1;
    }
    composerLayout = { paragraphs, lines };
    if (composerLayouts.size === 3) composerLayouts.delete(composerLayouts.keys().next().value);
    composerLayouts.set(width, composerLayout);
  }
  const { paragraphs, lines } = composerLayout;
  const paragraph = paragraphs.findLast(row => row.offset <= cursor) ?? paragraphs[0];
  const before = terminalText(paragraph.text.slice(0, cursor - paragraph.offset));
  // Wrapped with a marker on the cursor's own grapheme: the row and column the terminal cursor takes.
  const marked = wrap(before + "\u0000", width, false), cursorRow = paragraph.row + marked.length - 1;
  const column = measure(marked.at(-1).replace("\u0000", ""));
  const start = Math.max(0, cursorRow - height + 1);
  return { lines: lines.slice(start, start + height), cursor: { row: cursorRow - start, column: Math.min(column, width) },
    position: `Line ${paragraphs.indexOf(paragraph) + 1}/${paragraphs.length}`, scrolling: lines.length > height };
}

/** A rule across the window; a label sits dim in it, as Claude Code's `─── History 1/1 ───`. */
const rule = (columns, theme, label = "") => label
  ? `${paint("───", "rule", theme)} ${paint(trimEnd(label, columns - 8), "dim", theme)} ${paint("─".repeat(Math.max(0, columns - 5 - measure(trimEnd(label, columns - 8)))), "rule", theme)}`
  : paint("─".repeat(columns), "rule", theme);
/** Right-hand footer text folded between its ` · ` segments into rows that fit, never cut inside one. */
const foldRight = (text, room) => text.split(" · ").reduce((rows, segment) => {
  if (rows.length && measure(rows.at(-1)) + 3 + measure(segment) <= room) rows[rows.length - 1] += " · " + segment;
  else rows.push(trimEnd(segment, room));
  return rows;
}, []);
/** A footer row: left text from column 2, right text ending two columns before the edge. */
const footerRow = (left, right, columns, theme, leftRole = "secondary", rightRole = "secondary") => {
  const room = columns - 4;
  const l = trimEnd(left, room), r = right ? trimEnd(right, Math.max(0, room - measure(l) - 2)) : "";
  return `  ${paint(l, leftRole, theme)}${r ? " ".repeat(Math.max(2, room - measure(l) - measure(r))) + paint(r, rightRole, theme) : ""}`;
};

/** The agent's own task list under the working line, open while the turn runs (the web's TurnTasks): how far it is,
 * then one row per task, at most TASK_ROWS. Once the turn is settled the answer keeps the first row only. */
const TASK_BOX = { completed: "☒", in_progress: "◼", pending: "☐" }, TASK_ROWS = 8;
function taskRows(items, width, theme) {
  const rows = items.slice(0, TASK_ROWS).map(item => {
    const text = trimEnd(`${TASK_BOX[item.status]} ${terminalText(item.status === "in_progress" && item.active ? item.active : item.subject)}`, width - UNDER.length);
    return item.status === "completed" ? paint(text, "dim", theme) : item.status === "in_progress" ? bold(text, "primary", theme) : text;
  });
  if (items.length > TASK_ROWS) rows.push(paint(`… +${items.length - TASK_ROWS} more`, "dim", theme));
  return elbowRows([paint(trimEnd(taskSummary(items), width - UNDER.length), "secondary", theme), ...rows], theme);
}

/** The working line: glyph, the turn's verb with its moving highlight, then `(elapsed)`. */
function workingLine(view, theme, tick) {
  const glyph = tick === null ? "✻" : SPINNER[tick % SPINNER.length];
  const verb = `${turnVerb(view.run.subject?.id)}…`, at = tick === null ? -9 : tick % (verb.length + 6) - 3;
  const word = [...verb].map((char, i) => paint(char, Math.abs(i - at) <= 1 ? "shimmer" : "spinner", theme)).join("");
  const time = duration(view.run.seconds);
  return `${paint(glyph, "spinner", theme)} ${word}${time ? ` ${paint(`(${time})`, "secondary", theme)}` : ""}`;
}

/**
 * The live region, Claude Code's bottom: open items, the working line, the input between two rules, then the
 * footer (or the command list, or the choices). `top` holds the header while the transcript is empty. `cursor` is
 * where the terminal's own cursor goes: its row in `bottom` and its column.
 */
export function richLayout(view, composer, cursor, options = {}) {
  const { columns = 80, rows = 24, color = true, tick = null } = options;
  const theme = themeOf(color), W = Math.max(20, columns), budget = Math.max(1, rows - 3);
  const active = !!view.run?.subject && !view.run.terminal;
  const readOnly = view.project?.role === "VIEWER", signedOut = view.offline || !view.account;
  const prompt = view.focus ?? view.prompt;
  const choices = prompt && !prompt.typed ? view.choices ?? prompt.options : [];
  const selected = Math.min(view.selected ?? 0, Math.max(0, choices.length - 1));
  const palette = !prompt && !view.login ? view.palette ?? [] : [];
  const hint = prompt ? `${prompt.multiple ? "Space to toggle · " : ""}Enter to confirm · Esc to cancel`
    : view.login ? "Tab to switch · Enter to choose · Esc to work offline"
      : readOnly ? "Read-only Project · /project"
        : signedOut ? view.offline ? "Offline · /resume" : "/login to sign in"
          : active ? view.stopConfirm ? `Press ${view.stopConfirm} again to stop this run` : "esc to interrupt" : "? for shortcuts";
  const placeholder = prompt ? prompt.typed ? "Type your answer…" : "Filter or type a choice number…"
    : readOnly ? "Read-only Project — draft here…" : view.offline ? "Draft offline…"
      : !view.account ? "Sign in to send — draft here…" : view.header && !active ? SUGGESTION : "";
  const workspaces = view.account?.workspaces ?? [];
  const account = view.account ? (workspaces.find(row => row.id === view.project?.workspace_id) ?? workspaces[0])?.name ?? "Signed in"
    : view.offline ? "Offline" : "Not signed in";
  const projectLabel = view.projectLabel ?? view.project?.name ?? "New Project on first send";
  const depth = view.depth === "deep" ? "◐ deep · /deep" : view.depth === "quick" ? "○ quick · /deep" : "";
  // While the header is live it owns the route; afterwards the footer does.
  const context = [account, projectLabel === "New Project on first send" ? "New project" : projectLabel,
    ...(view.header ? [] : [view.model, execution(view)]), depth].filter(Boolean).join(" · ");
  // A closed Run's state and clock are the completion line's; the footer does not repeat them.
  const closedState = view.run?.terminal && String(view.status ?? "").startsWith(view.run.terminal);
  const notice = QUIET.has(view.status ?? "") || closedState ? "" : view.status;
  const draftLabel = [view.history ? `History ${view.history.index}/${view.history.total}` : ""].filter(Boolean).join(" · ");
  const promptGlyph = paint("❯\u00a0", active ? "secondary" : "primary", theme);

  if (rows < 12) {
    // Compact: one status row, the selected choice, the input, the hint; rules go first when height is short.
    const status = active ? workingLine(view, theme, tick) : paint(trimEnd(prompt?.title ?? (view.login ? `Approve code ${view.login.user_code} in your browser`
      : view.issue?.text ?? view.egress ?? notice ?? ""), W - 2), view.issue && !prompt ? "error" : "secondary", theme);
    const top = [status];
    if (choices.length) top.push(`  ${paint(`❯ ${trimEnd(`${prompt.options.indexOf(choices[selected]) + 1}. ${choices[selected].label}`, W - 6)}`, "code", theme)}`);
    else if (palette.length) top.push(`  ${paint(`❯ ${trimEnd(`/${palette[view.paletteSelected ?? 0]?.name ?? palette[0].name}`, W - 6)}`, "code", theme)}`);
    else if (view.login) top.push(`  ${paint(`❯ ${["Open browser", "Copy link", "Work offline"][view.loginAction ?? 0]}`, "code", theme)}`);
    const draft = composerViewport(composer, cursor, W - 2, 1);
    const input = `${promptGlyph}${composer ? draft.lines[0] ?? "" : paint(trimEnd(placeholder, W - 2), "dim", theme)}`;
    const footer = measure(hint) + measure(context) + 6 <= W && !active ? footerRow(hint, context, W, theme) : footerRow(foldRight(hint, W - 4)[0], "", W, theme);
    const more = foldRight(hint, W - 4).slice(1).map(row => footerRow(row, "", W, theme));
    // The open call keeps a row of its own above the working line.
    const call = active ? displayItems(view.run?.blocks ?? []).find(item => !item.committed) : null;
    if (call) top.unshift(richItem(call, W, theme, { tick })[0]);
    let lines = [...top, rule(W, theme), input, rule(W, theme), footer, ...more];
    if (lines.length > budget) lines = [...top, input, footer, ...more];
    if (lines.length > budget) lines = [...top.slice(-1), input, footer, ...more];
    lines = lines.slice(-budget);
    return { top: [], bottom: lines, cursor: { row: lines.indexOf(input), column: 2 + (composer ? draft.cursor.column : 0) } };
  }

  // Under the input: the command list, the choices, the sign-in actions, or the footer. The footer's context rows
  // are optional: they yield to the working line, the question, an issue and a file selection.
  const below = [], optional = [];
  const hintRows = foldRight(hint, W - 4).map(row => footerRow(row, "", W, theme));
  if (palette.length) {
    const current = Math.min(view.paletteSelected ?? 0, palette.length - 1);
    const count = Math.max(1, Math.min(20, palette.length, budget - 8));
    const offset = Math.max(0, current - count + 1);
    palette.slice(offset, offset + count).forEach((row, i) => {
      const chosen = i + offset === current;
      const text = `${chosen ? "❯" : " "} ${pad(`/${row.name}`, 28)}${row.disabled || row.description}`;
      below.push(`  ${paint(trimEnd(text, W - 4), chosen ? "code" : "secondary", theme)}`);
    });
    if (palette.length > offset + count) below.push(`    ${paint(`↓ ${palette.length - offset - count} more`, "secondary", theme)}`);
  } else if (choices.length || (prompt && !prompt.typed)) {
    const count = Math.max(1, Math.min(9, choices.length, budget - 8));
    const offset = Math.max(0, selected - count + 1);
    choices.slice(offset, offset + count).forEach((item, i) => {
      const index = prompt.options.indexOf(item) + 1, chosen = i + offset === selected;
      const checked = prompt.multiple ? `${composer.split(/[, ]+/).includes(String(index)) ? "[x]" : "[ ]"} ` : "";
      below.push(`  ${paint(trimEnd(`${chosen ? "❯" : " "} ${index}. ${checked}${terminalText(item.label)}`, W - 4), chosen ? "code" : "primary", theme)}`);
    });
    if (!choices.length) below.push(`  ${paint("No matching choices; clear the filter", "warning", theme)}`);
    if (choices.length > offset + count) below.push(`    ${paint(`↓ ${choices.length - offset - count} more`, "secondary", theme)}`);
    below.push("", ...hintRows);
  } else if (view.login) {
    ["Open browser", "Copy link", "Work offline"].forEach((text, i) =>
      below.push(`  ${paint(`${i === (view.loginAction ?? 0) ? "❯" : " "} ${text}`, i === (view.loginAction ?? 0) ? "code" : "primary", theme)}`));
    below.push("", ...hintRows);
  } else {
    // Right of the hint: a notice when there is one (Claude Code's own notices sit there), else the update line, dim, else
    // the context.
    const said = notice || view.updateNote || "";
    const role = view.issue && notice ? "error" : notice ? "secondary" : said ? "dim" : "secondary";
    const lines = foldRight(said || context, W - 4), target = said ? below : optional;
    if (hintRows.length === 1 && measure(hint) + measure(lines[0]) + 6 <= W) below.push(footerRow(hint, lines.shift(), W, theme, "secondary", role));
    else below.push(...hintRows);
    target.push(...lines.map(row => footerRow("", row, W, theme, "secondary", role)));
    if (notice && view.updateNote) below.push(footerRow("", view.updateNote, W, theme, "secondary", "dim"));   // never hidden by a notice
    if (said) optional.push(...foldRight(context, W - 4).map(row => footerRow("", row, W, theme)));
    if (!view.header && customOrigin(view)) optional.push(footerRow("", customOrigin(view), W, theme, "secondary", "code"));
  }

  // Above the input: open items, the working line, the question or sign-in code, an issue, a file selection.
  const above = [];
  // A short window drops the blank rows between items first; the input box and its footer keep theirs.
  const room = () => budget - below.length - above.length - 4;
  const add = (rowsToAdd, gap = rows >= 18) => {
    const fit = rowsToAdd.slice(0, Math.max(0, room() - (gap ? 1 : 0)));
    if (fit.length) above.push(...(gap ? [""] : []), ...fit);
  };
  const items = displayItems(view.run?.blocks ?? []).filter(item => !item.committed);
  if (active) for (const item of items) add(richItem(item, W, theme, { tick }));
  if (active) add([workingLine(view, theme, tick)]);
  if (active && view.run.tasks?.length) add(taskRows(view.run.tasks, W, theme), false);
  if (prompt) add(prompt.title.split("\n").flatMap(line => wrap(terminalText(line), W - 2)).slice(0, 3).map(line => paint(line, "strong", theme)));
  else if (view.login) add([paint(`Approve code ${view.login.user_code} in your browser`, "strong", theme),
    ...wrap(terminalText(view.login.verification_uri_complete), W - 2).slice(0, 2).map(line => paint(line, "code", theme))]);
  if (view.issue && !prompt) add(wrap(terminalText(view.issue.text + (view.issue.count > 1 ? ` (${view.issue.count} attempts)` : "")), W - 2)
    .slice(0, 3).map(line => paint(line, "error", theme)));
  if (view.attachments?.length) add(wrap(terminalText(view.egress ?? `${view.attachments.length} file(s) selected · uploaded only on send`), W - 2)
    .slice(0, 2).map(line => paint(line, "secondary", theme)));

  below.push(...optional.slice(0, Math.max(0, budget - above.length - below.length - 4)));
  const height = Math.max(1, Math.min(6, budget - above.length - below.length - 3));
  const draft = composerViewport(composer, cursor, W - 2, height);
  const input = composer ? draft.lines.map((line, i) => `${i ? "  " : promptGlyph}${line}`)
    : [`${promptGlyph}${placeholder ? paint(trimEnd(placeholder, W - 2), "dim", theme) : ""}`];
  const box = [rule(W, theme, draftLabel), ...input, rule(W, theme, draft.scrolling ? draft.position : "")];
  const bottom = [...above, "", ...box, ...below].slice(-budget);
  const at = bottom.length - below.length - box.length + 1 + (composer ? draft.cursor.row : 0);
  const result = { top: [], bottom, cursor: { row: at, column: 2 + (composer ? draft.cursor.column : 0) } };
  if (view.header) {
    const head = [...richHeader(view, columns, theme), ""];
    // No room for the identity: the footer owns the route and origin, as after the commit.
    if (head.length + bottom.length > rows - 1) return richLayout({ ...view, header: false }, composer, cursor, options);
    result.top = head;
  }
  return result;
}

/** The live area as one string (tests and plain captures), cursor not drawn. */
export function richFrame(view, composer, cursor, options = {}) {
  const { top, bottom } = richLayout(view, composer, cursor, options);
  return [...top, ...bottom].join("\n");
}

/** A submitted ask, as Claude Code paints it: `❯ ` and the text on the input band across the window, code spans in
 * the code colour without their backticks. */
function userRows(text, columns, theme) {
  const W = Math.max(20, columns);
  const painted = terminalText(text).split(/(`[^`\n]+`)/).map(part => /^`[^`\n]+`$/.test(part)
    ? paint(part.slice(1, -1), "code", theme) : paint(part, "text", theme)).join("");
  // Captured: the ask wraps one column short of the window, at word boundaries.
  const rows = prose(painted, W - 3).map((row, i) => `${i ? "  " : paint("❯ ", "secondary", theme)}${row}`);
  return rows.map(row => theme?.band ? style(pad(row, W), theme.band, theme) : row);
}

/** One scrollback block per message, each after one blank row: the ask, an item, the answer, a notice. */
export function richMessage(message, columns, color, { shownKeys = new Set(), attached = false } = {}) {
  const theme = themeOf(color), W = Math.max(20, columns);
  if (message.kind === "user") return "\n" + userRows(message.text, W, theme).join("\n");
  if (message.kind === "block") return "\n" + richItem(message.block, W, theme).join("\n");
  if (message.kind === "turn-footer") return "\n" + paint(completion(message), "secondary", theme);
  if (message.kind === "hint") return "\n" + paint(terminalText(message.text), "dim", theme);   // a quiet offer, once (/verify)
  if (message.kind !== "answer") {
    return (attached ? "" : "\n") + elbowRows(terminalText(message.text).split("\n").flatMap(line => wrap(line, W - UNDER.length))
      .map(line => paint(line, "secondary", theme)), theme).join("\n");
  }
  const run = message.sections;
  if (!run) return "\n" + answerLines(message.text, W, theme).join("\n");
  // The turn: items not already printed live, the answer, the delivered files, the Run's record and state.
  const out = [];
  for (const item of displayItems(run.blocks)) if (!shownKeys.has(item.key)) out.push("", ...richItem(item, W, theme));
  if (run.tasks?.length) out.push("", `  ${paint(trimEnd(terminalText(taskSummary(run.tasks)), W - 4), "secondary", theme)}`);
  out.push("", ...(run.answer ? answerLines(run.answer, W, theme)
    : [`${paint("●", "error", theme)} ${run.state ? "No answer was published for this Run." : "No answer yet."}`]));
  if (run.artifacts.length) {
    out.push("", `  ${paint("Delivered", "secondary", theme)} ${bold(String(run.artifacts.length), "secondary", theme)}${paint(` file${run.artifacts.length === 1 ? "" : "s"} (/download N)`, "secondary", theme)}`);
    out.push(...elbowRows(run.artifacts.flatMap(({ artifact, number, sameBytesAs }) =>
      prose(`${terminalText(artifact.path)} · ${terminalText(artifact.kind)} · ${artifact.bytes} B · /download ${number}${sameBytesAs ? ` · same bytes as ${sameBytesAs}` : ""}`, W - UNDER.length - 2)
        .map((part, i) => paint((i ? "  " : "") + part, "secondary", theme))), theme));
  }
  const tail = prose(terminalText(run.tail.join(" · ")), W - 2).map(part => "  " + paint(part, run.state === "completed" || !run.state ? "secondary" : "error", theme));
  out.push("", ...tail);
  if (run.stop.length) out.push("", ...run.stop.flatMap(line => prose(terminalText(line), W - 4).map(part => "  " + paint(part, "warning", theme))));
  return out.join("\n");
}

/** Claude Code's completion line, `✻ Cogitated for 11s · done 4:29 PM`, carrying the turn's cost where the server
 * gave one. */
function completion({ run, value, text }) {
  if (!run) return terminalText(text);
  const time = duration(run.duration_seconds) ?? "an unknown time";
  const head = !run.terminal || run.terminal === "completed" ? `${turnVerb(run.run_id, true)} for ${time}`
    : `${run.terminal[0].toUpperCase()}${run.terminal.slice(1)} after ${time}`;
  const end = Number.isSafeInteger(run.accepted_at) && Number.isSafeInteger(run.duration_seconds)
    ? new Date((run.accepted_at + run.duration_seconds) * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : null;
  const amount = value?.display?.scope_used ?? value?.display?.used;
  const coverage = value?.coverage && value.coverage !== "complete" ? ` (${value.coverage} coverage)` : "";
  return terminalText(["✻ " + head, end ? `done ${end}` : "", amount ? `${amount}${coverage} this UTC month · /usage` : "no exact amount available · /usage"]
    .filter(Boolean).join(" · "));
}
