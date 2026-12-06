import { execFile } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import stringWidth from "string-width";

import { CliError } from "./errors.js";
import { agentArgv, agentState, firstTime, onPath } from "./door.js";
import { OBSERVE_NOTICE, banner, claudeInside, refreshStatus } from "./inside.js";
import { notedSince } from "./observe.js";
import { VENDORS, executingServer } from "./vendors.js";
import { DEFAULT_THEME, reportedTheme, style } from "./tui/view.js";

/**
 * `vecteur tabs`: one branded header row over the real agent terminals, each in its own pseudo-terminal. We host the
 * agents, never re-render them: each tab's bytes feed a headless xterm that holds its screen, and the active tab's screen
 * is painted below the header, so a full-screen agent cannot reach row 1 and a tab comes back exactly as it was left.
 * One key, Ctrl+Space, opens a one-line menu in the header (a letter per tab, q quits, Esc cancels); pressed twice it
 * goes back to the previous tab. Every other byte goes to the active tab untouched. Linux and macOS.
 * Why Ctrl+Space: it is one byte (NUL) on every keyboard layout, tmux passes it (no default root binding) and Claude Code
 * 2.1.337 binds nothing to it. Alt+digit did not reach the frame on a French layout (the 1 key is `&` without Shift, so
 * Alt+1 arrives as ESC &) and GNOME Terminal takes Alt+1..0 for its own tabs; Ctrl+\ and Ctrl+] are AltGr chords there.
 * Codex 0.174 uses Ctrl+Space only to start a selection in its transcript: the menu's Space sends it to the tab.
 * Alt+digit is no alias either: ESC then a digit in one read is also Esc and a digit typed fast (tmux, SSH lag), the way
 * Claude Code's permission prompts are answered, and those bytes are the agent's. No function keys: Codex binds F2 to F4
 * and F8.
 */
const TABS = [{ id: "vecteur", label: "Vecteur", letter: "v" }, { id: "claude", label: "Claude", letter: "c" },
  { id: "codex", label: "Codex", letter: "x" }];
const SWITCH = "Ctrl+Space", NO_AGENT = "install Claude Code or Codex to add its tab";
const PASTE_ON = "\x1b[200~", PASTE_OFF = "\x1b[201~";
// Ctrl+Space as NUL (VTE, xterm, tmux), as CSI-u (kitty, foot, WezTerm, tmux 3.5 extended-keys-format csi-u) and as
// modifyOtherKeys (xterm with modifyOtherKeys, tmux extended-keys).
const KEYS = /\x1b\[200~|\x1b\[201~|\x1b\[(\d+)(?::\d*)*;(\d+)(?::\d+)?u|\x1b\[27;(\d+);(\d+)~|\x00/g;
const ctrlOnly = modifier => ((Number(modifier) - 1) & ~(64 | 128)) === 4;         // Caps Lock and Num Lock ignored
const extended = (code, modifier) => ctrlOnly(modifier) && Number(code) === 32 ? "switch" : null;

/** Splits terminal input into the frame's one key (`switch`) and the bytes for the active tab; bracketed paste passes
 * whole. */
export function keyDecoder() {
  let pasting = false;
  return chunk => {
    const out = [];
    const data = text => { if (!text) return; if (out.at(-1)?.data !== undefined) out.at(-1).data += text; else out.push({ data: text }); };
    let from = 0, m;
    KEYS.lastIndex = 0;
    while ((m = KEYS.exec(chunk))) {
      if (m[0] === PASTE_ON || m[0] === PASTE_OFF) { pasting = m[0] === PASTE_ON; continue; }
      if (pasting) continue;
      const key = m[0] === "\x00" ? "switch" : m[1] !== undefined ? extended(m[1], m[2]) : extended(m[4], m[3]);
      if (!key) continue;
      data(chunk.slice(from, m.index)); out.push({ key }); from = m.index + m[0].length;
    }
    data(chunk.slice(from));
    return out;
  };
}

// One painted row of a headless xterm buffer: its cells and attributes, trailing default blanks erased.
const colour = (parts, rgb, palette, value, base, bright, extended) => {
  if (rgb) parts.push(`${extended};2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}`);
  else if (palette) parts.push(value < 8 ? base + value : value < 16 ? bright + value - 8 : `${extended};5;${value}`);
};
function sgr(cell) {
  const parts = [];
  [[cell.isBold(), 1], [cell.isDim(), 2], [cell.isItalic(), 3], [cell.isUnderline(), 4], [cell.isBlink(), 5], [cell.isInverse(), 7],
    [cell.isInvisible(), 8], [cell.isStrikethrough(), 9], [cell.isOverline?.(), 53]].forEach(([on, code]) => on && parts.push(code));
  colour(parts, cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor(), 30, 90, 38);
  colour(parts, cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor(), 40, 100, 48);
  return parts.join(";");
}
export function renderRow(line, columns, cell) {
  if (!line) return "\x1b[0m\x1b[K";
  let end = Math.min(columns, line.length);
  for (; end > 0; end--) {
    const c = line.getCell(end - 1, cell);
    if ((c.getChars() && c.getChars() !== " ") || !c.isAttributeDefault()) break;
  }
  let out = "", open = "";
  for (let x = 0; x < end; x++) {
    const c = line.getCell(x, cell);
    if (!c || c.getWidth() === 0) continue;
    const code = sgr(c);
    if (code !== open) { out += `\x1b[0${code ? `;${code}` : ""}m`; open = code; }
    out += c.getChars() || " ";
  }
  return `${out}\x1b[0m\x1b[K`;
}

// Notify-only session hooks, the desktop's contract (desktop/main/hooks.js): Claude Code reads one --settings file, Codex one
// -c notify. A hook appends one word to a private file and exits 0, so it can neither block nor alter a turn.
const hookCommand = word => `[ -d "$VE_SIGNAL_DIR" ] && printf '%s\\n' ${word} 2>/dev/null >>"$VE_SIGNAL_DIR/signal"; exit 0`;
const TESTED = { claude: /^2\.1\.\d+/, codex: /^0\.1[6-9]\d\.\d+/ };
const version = (bin, env) => new Promise(resolve => execFile(bin, ["--version"], { env, timeout: 10_000 },
  (error, out) => resolve(error ? null : (String(out).match(/\d+\.\d+\.\d+/) ?? [null])[0])));
async function hooks(agent, signals, env, extra = {}) {
  if (!TESTED[agent].test(await version(agent, env) ?? "")) return Object.keys(extra).length ? ["--settings", JSON.stringify(extra)] : [];
  if (agent === "claude") {
    const settings = join(signals, "settings.json");
    writeFileSync(settings, JSON.stringify({ ...extra, hooks: { ...extra.hooks,
      Notification: [{ hooks: [{ type: "command", command: hookCommand("notify"), timeout: 5 }] }],
      Stop: [{ hooks: [{ type: "command", command: hookCommand("stop"), timeout: 5 }] }] } }), { mode: 0o600 });
    return ["--settings", settings];
  }
  // The person's own Codex notify program is never replaced: without the hook the tab only says running or exited.
  try { if (/^\s*notify\s*=/m.test(readFileSync(join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "config.toml"), "utf8"))) return []; }
  catch { /* no configuration */ }
  return ["-c", `notify=${JSON.stringify(["/bin/sh", "-c", hookCommand("stop"), "vecteur-notify"])}`];
}

const RESTORE = "\x1b[?2026l\x1b[0m\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b>\x1b[?25h\x1b[?1049l";
const MOUSE = { x10: 9, vt200: 1000, drag: 1002, any: 1003 };

/** The terminal's own colours (OSC 10/11) for the header and for the tabs that ask; bytes typed meanwhile are kept. */
async function askPalette(stdin, stdout) {
  let text = "";
  stdout.write("\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b[c");
  await new Promise(resolve => {
    const done = () => { clearTimeout(timer); stdin.off("data", on); resolve(); };
    const on = chunk => { text += chunk; if (/\x1b\[\?[\d;]*c/.test(text)) done(); };
    const timer = setTimeout(done, 500);
    stdin.on("data", on);
  });
  const reported = {};
  for (const m of text.matchAll(/\x1b\]1([01]);rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/gi)) {
    reported[m[1] === "0" ? "fg" : "bg"] = m.slice(2).map(hex => Math.round(parseInt(hex, 16) / (16 ** hex.length - 1) * 255));
  }
  return { reported, typed: text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[\?[\d;]*c/g, "") };
}

export async function tabs({ cwd = process.cwd(), env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  if (!["linux", "darwin"].includes(process.platform)) throw new CliError("door_unavailable", `vecteur tabs runs on Linux and macOS; on ${process.platform} run vecteur`);
  if (!stdin.isTTY || !stdout.isTTY) throw new CliError("terminal_required", "vecteur tabs needs a terminal");
  const require = createRequire(import.meta.url);
  const pty = require("@lydell/node-pty"), { Terminal } = require("@xterm/headless");
  const tabs = TABS.filter(tab => tab.id === "vecteur" || onPath(tab.id, env))
    .map(tab => ({ ...tab, state: "idle", code: null, unread: false, waiting: false, proc: null, term: null, offset: 0 }));
  const folder = basename(cwd) || cwd;
  let columns = stdout.columns || 80, rows = stdout.rows || 24, active = null, previous = null, menu = false, confirming = false;
  let closing = false, restored = false, ended = null, cache = [], headerShown = "", timer = null, signals = null, finish;
  let signalled = false, since = Math.floor(Date.now() / 1000);      // the frame closed on a signal; when it opened
  // Once per machine (the doors store), two lines over the top of the first tab say the key, for 4 s or until a key.
  let hint = firstTime(env, "tabs"), hintTimer = null;
  const done = new Promise(resolve => { finish = resolve; });
  const body = () => Math.max(1, rows - 1);
  const outer = { paste: false, ckm: false, kpam: false, mouse: "none", focus: false };
  const cell = new Terminal({ cols: 1, rows: 1, allowProposedApi: true }).buffer.active.getNullCell();

  stdin.setRawMode(true); stdin.setEncoding("utf8"); stdin.resume();
  const { reported, typed } = await askPalette(stdin, stdout);
  const color = env.NO_COLOR === undefined;
  const theme = !color ? null : reported.fg && reported.bg ? reportedTheme(reported, ["truecolor", "24bit"].includes(env.COLORTERM)) : DEFAULT_THEME;
  const paint = (text, role) => style(text, theme?.[role], theme);
  const oscColour = rgb => `rgb:${rgb.map(v => (v * 257).toString(16).padStart(4, "0")).join("/")}`;

  // Restored on every way out: quit, a signal, a crash, process exit.
  const restore = () => {
    if (restored) return; restored = true;
    try { writeSync(stdout.fd ?? 1, RESTORE); } catch { /* terminal gone */ }
    try { stdin.setRawMode(false); } catch { /* terminal gone */ }
    if (signals) try { rmSync(signals, { recursive: true, force: true }); } catch { /* left in the temporary folder */ }
  };
  const kill = signal => tabs.forEach(tab => { if (tab.proc) { try { process.kill(-tab.proc.pid, signal); } catch { try { tab.proc.kill(signal); } catch { /* gone */ } } } });
  const onSignal = () => { signalled = true; quit(true); };
  const onCrash = error => { kill("SIGKILL"); restore(); process.stderr.write(`vecteur tabs stopped: ${error?.stack ?? error}\n`); process.exit(1); };
  const onExit = () => { kill("SIGHUP"); restore(); };
  process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal); process.on("SIGHUP", onSignal);
  process.on("uncaughtException", onCrash); process.on("exit", onExit);

  const mark = tab => tab.state === "idle" ? ` ${paint("○", "secondary")}` : tab.state === "starting" ? ` ${paint("…", "secondary")}`
    : tab.state === "exited" ? ` ${paint(`exit ${tab.code}`, tab.code === 0 ? "secondary" : "error")}`
    : ` ${tab.waiting ? paint("◆", "warning") : paint("●", "success")}`;
  const plainMark = tab => tab.state === "idle" ? " ○" : tab.state === "starting" ? " …" : tab.state === "exited" ? ` exit ${tab.code}` : tab.waiting ? " ◆" : " ●";
  /** Where Ctrl+Space pressed twice goes: the previous tab, else the next one. */
  const toggleTarget = () => previous && previous !== active ? previous : tabs.length > 1 ? tabs[(tabs.indexOf(active) + 1) % tabs.length] : null;
  // The header says the key in words at rest, turns into the menu after it, and into the quit question after q.
  function header() {
    // At rest, with room, the brand names the agent shown: `▼ Vecteur × Codex` (Codex's alternate screen covers the banner).
    const agent = active && active.id !== "vecteur" ? ` × ${VENDORS[active.id]}` : "";
    const brandOf = compact => `${paint("▼", "mark")} ${paint("Vecteur", "strong")}${compact || menu || confirming ? "" : agent}`;
    const item = (text, shown = text, current = false) => ({ text: ` ${text} `, shown: current ? `\x1b[7m ${shown} \x1b[27m` : ` ${shown} ` });
    const fit = compact => {
      let items;
      if (confirming) {
        const live = tabs.filter(tab => tab.proc).length, question = `Quit and stop ${live} running agent${live === 1 ? "" : "s"}? y / n`;
        items = [item(question, paint(question, "warning"))];
      } else if (menu) {
        const back = toggleTarget(), again = back && `${SWITCH} again: ${back.label}`;
        items = [item("Switch:", paint("Switch:", "strong")),
          ...tabs.map(tab => item(`${tab.letter} ${tab.label}`, `${paint(tab.letter, "strong")} ${tab.label}`, tab === active)),
          item("q Quit", `${paint("q", "strong")} Quit`), item("Esc cancel", paint("Esc cancel", "secondary")),
          ...(again && !compact ? [item(again, paint(again, "secondary"))] : [])];
      } else {
        const keys = compact ? SWITCH : `${SWITCH}: switch · quit`;
        items = [item(keys, paint(keys, "secondary")), ...tabs.map(tab => item(`${tab.label}${plainMark(tab)}${tab.unread ? " +" : ""}`,
          `${tab === active ? paint(tab.label, "strong") : tab.label}${mark(tab)}${tab.unread ? ` ${paint("+", "warning")}` : ""}`, tab === active)),
        ...(tabs.length === 1 && !compact ? [item(NO_AGENT, paint(NO_AGENT, "secondary"))] : [])];
      }
      const brand = brandOf(compact);
      return { width: 1 + stringWidth(brand.replace(/\x1b\[[0-9;]*m/g, "")) + 1 + items.reduce((n, p) => n + stringWidth(p.text), 0) + items.length - 1,
        line: ` ${brand} ${items.map(p => p.shown).join(" ")}` };
    };
    let { width, line } = fit(false);
    if (width > columns) ({ width, line } = fit(true));
    const room = columns - width - 1;
    if (room >= stringWidth(folder) + 2) { line += " ".repeat(room - stringWidth(folder)) + paint(folder, "secondary"); width = columns - 1; }
    if (width > columns) line = line.replace(/\x1b\[[0-9;]*m/g, "").slice(0, columns);   // a very narrow terminal: plain and cut
    const padded = line + " ".repeat(Math.max(0, columns - Math.min(width, columns)));
    return theme?.band ? style(padded, theme.band, theme) : padded;
  }

  function frame(force = false) {
    clearTimeout(timer); timer = null;
    if (restored) return;
    let out = "\x1b[?2026h\x1b[?25l";
    const line = header();
    if (force || line !== headerShown) { out += `\x1b[1;1H\x1b[0m${line}\x1b[0m\x1b[K`; headerShown = line; }
    const tab = active, term = tab.term, buffer = term?.buffer.active;
    const note = hint ? [`Switch tabs: ${SWITCH}, then ${tabs.map(row => `${row.letter} ${row.label}`).join(" · ")}. ${SWITCH} twice: back to the last tab.`,
      `Quit: ${SWITCH}, then q. The header keeps this key; this note shows once.`] : [];
    for (let y = 0; y < body(); y++) {
      const row = y < note.length ? `\x1b[0m${style(` ${note[y]}`.slice(0, columns).padEnd(columns), [theme?.band, theme?.strong].filter(Boolean).join(";"), theme)}\x1b[0m\x1b[K`
        : buffer ? renderRow(buffer.getLine(buffer.viewportY + y), columns, cell) : "\x1b[0m\x1b[K";
      if (force || cache[y] !== row) { out += `\x1b[${y + 2};1H${row}`; cache[y] = row; }
    }
    // The outer terminal takes the active tab's input modes, so its keys, paste and mouse arrive as the tab asked.
    const modes = tab.proc ? term.modes : null;
    const want = { paste: !!modes?.bracketedPasteMode, ckm: !!modes?.applicationCursorKeysMode, kpam: !!modes?.applicationKeypadMode,
      mouse: modes?.mouseTrackingMode ?? "none", focus: !!modes?.sendFocusMode };
    const set = (on, code) => `\x1b[?${code}${on ? "h" : "l"}`;
    if (want.paste !== outer.paste) out += set(want.paste, 2004);
    if (want.ckm !== outer.ckm) out += set(want.ckm, 1);
    if (want.kpam !== outer.kpam) out += want.kpam ? "\x1b=" : "\x1b>";
    if (want.focus !== outer.focus) out += set(want.focus, 1004);
    if (want.mouse !== outer.mouse) out += (outer.mouse !== "none" ? set(false, MOUSE[outer.mouse]) : "") + (want.mouse !== "none" ? set(true, MOUSE[want.mouse]) + set(true, 1006) : set(false, 1006));
    Object.assign(outer, want);
    const hidden = !tab.proc || term._core?.coreService?.isCursorHidden || buffer.viewportY !== buffer.baseY;
    if (!hidden) out += `\x1b[${buffer.cursorY + 2};${Math.min(buffer.cursorX, columns - 1) + 1}H\x1b[?25h`;
    stdout.write(`${out}\x1b[?2026l`);
  }
  const schedule = () => { if (!timer) timer = setTimeout(frame, 8); };

  /** How a tab starts. The agent as bare `vecteur --agent` starts it (door.js): its own binary and login, the Vecteur MCP
   * attached; the probes behind that (plugin, MCP, version) run when the frame opens, the agent itself on first visit. */
  async function prepare(tab) {
    // Through the launcher that started the frame, so the tab is an installation an update can replace.
    if (tab.id === "vecteur") return { argv: [process.execPath, resolve(process.argv[1] ?? executingServer().args[0]), "--cloud"], childEnv: { ...env, VECTEUR_TABS: "1" } };
    signals ??= mkdtempSync(join(env.XDG_RUNTIME_DIR || tmpdir(), "vecteur-tabs-"));
    const dir = join(signals, tab.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, "signal"), "", { mode: 0o600 });
    const state = await agentState(tab.id, cwd, env);
    // Vecteur inside the Claude tab as inside bare `vecteur` (inside.js): the plugin folder, and the status line in the
    // session's one settings file beside its hooks.
    const inside = tab.id === "claude" ? claudeInside(cwd, env, state.version) : { argv: [], settings: {} };
    const hook = await hooks(tab.id, dir, env, inside.settings);
    if (inside.settings.statusLine) void refreshStatus(cwd, env).catch(() => {});
    tab.signal = join(dir, "signal");
    return { argv: [...agentArgv(tab.id, {}, state.mcp ? null : executingServer()), ...inside.argv, ...hook],
      childEnv: { ...env, VE_SIGNAL_DIR: dir } };
  }

  async function start(tab) {
    tab.state = "starting"; tab.code = null; tab.waiting = false; schedule();
    tab.term ??= new Terminal({ cols: columns, rows: body(), scrollback: 5000, allowProposedApi: true });
    // The agent's tab opens under Vecteur's banner, as bare `vecteur` opens it (inside.js); the agent draws its own below.
    if (tab.id !== "vecteur") tab.term.write(`${banner(tab.id, { cwd, env, columns, color: !!theme }).replace(/\n/g, "\r\n")}\r\n\r\n`);
    let argv, childEnv;
    try {
      ({ argv, childEnv } = await (tab.prepared ??= prepare(tab)));
      if (tab.signal) tab.offset = statSync(tab.signal).size;        // a restarted agent starts with no old signal
    } catch (error) {
      tab.prepared = null;
      tab.state = "exited"; tab.code = 1; tab.term.write(`\r\n${tab.label} could not start: ${error.message}\r\n`, schedule); return;
    }
    if (closing) { tab.state = "idle"; return; }
    if (!tab.wired) {
      tab.wired = true;
      tab.term.onData(reply => tab.proc?.write(reply));          // the emulator answers the agent's terminal queries
      tab.term.onBell(() => stdout.write("\x07"));
      for (const n of [10, 11]) {
        tab.term.parser.registerOscHandler(n, data => {
          const rgb = reported[n === 10 ? "fg" : "bg"];
          if (data === "?" && rgb) tab.proc?.write(`\x1b]${n};${oscColour(rgb)}\x1b\\`);
          return true;
        });
      }
    }
    try {
      tab.proc = pty.spawn(argv[0], argv.slice(1), { name: "xterm-256color", cols: columns, rows: body(), cwd, env: childEnv });
    } catch (error) {
      tab.state = "exited"; tab.code = 127; tab.term.write(`\r\n${argv[0]} could not start: ${error.message}\r\n`); schedule(); return;
    }
    tab.state = "running";
    const proc = tab.proc;
    if (tab.pending) { proc.write(tab.pending); tab.pending = ""; }
    proc.onData(data => {
      tab.term.write(data, () => { if (tab === active) schedule(); });
      if (tab !== active && !tab.unread) { tab.unread = true; schedule(); }
    });
    proc.onExit(({ exitCode, signal }) => {
      if (tab.proc !== proc) return;
      tab.proc = null; tab.state = "exited"; tab.code = exitCode || (signal ? 128 + signal : 0); tab.waiting = false;
      tab.term.write(`\r\n\x1b[0m[${tab.label} exited ${tab.code}${closing ? "" : "; Enter starts it again"}]\r\n`, schedule);
      if (closing) { if (tabs.every(t => !t.proc)) finish(); return; }
      // The agent ended by itself (/exit, Ctrl+D): the last one closes the frame; otherwise the person is taken back.
      const live = tabs.filter(t => t.proc || t.state === "starting");
      if (!live.length) { closing = true; ended = tab; menu = confirming = false; finish(); return; }
      if (tab === active) show(live.includes(previous) ? previous : live[0]);
    });
    schedule();
  }

  // "Waiting for you" only from what is certain: the agent's own Stop / Notification hook (desktop/main/hooks.js).
  const poll = setInterval(() => {
    for (const tab of tabs) {
      if (!tab.signal || !tab.proc) continue;
      let size; try { size = statSync(tab.signal).size; } catch { continue; }
      if (size <= tab.offset) continue;
      const fd = openSync(tab.signal, "r"), buf = Buffer.alloc(Math.min(size - tab.offset, 4096));
      readSync(fd, buf, 0, buf.length, tab.offset); closeSync(fd); tab.offset += buf.length;
      if (/\b(stop|notify)\b/.test(buf.toString("utf8"))) { tab.waiting = true; schedule(); }
    }
  }, 300);

  tabs.forEach(tab => { if (tab.id !== "vecteur") tab.prepared = prepare(tab); tab.prepared?.catch(() => {}); });
  function show(tab) {
    if (active !== tab) { if (active) previous = active; active = tab; tab.unread = false; cache = []; }
    if (tab.state === "idle") void start(tab);
    frame(true);
  }

  // SGR mouse reports move up one row for the tab; a click on the header row is the frame's, not the tab's.
  const mouse = data => outer.mouse === "none" ? data : data.replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (all, b, x, y, end) => {
    if (Number(y) === 1) return "";
    if (active.term._core?.coreMouseService?.activeEncoding === "DEFAULT") {
      const [cb, cx, cy] = [Number(b), Number(x), Number(y) - 1];
      return end === "m" || cx > 95 || cy > 95 ? "" : `\x1b[M${String.fromCharCode(32 + cb, 32 + cx, 32 + cy)}`;
    }
    return `\x1b[<${b};${x};${Number(y) - 1}${end}`;
  });

  const quit = (force = false) => {
    if (closing) return;
    const running = tabs.filter(tab => tab.proc);
    if (running.length && !force && !confirming) { confirming = true; frame(); return; }
    closing = true; confirming = false;
    if (!running.length) return finish();
    kill("SIGHUP");
    setTimeout(() => { kill("SIGKILL"); finish(); }, 3000).unref();
  };

  const endHint = () => { if (!hint) return; hint = false; clearTimeout(hintTimer); cache = []; schedule(); };
  if (hint) hintTimer = setTimeout(endHint, 4000);

  const decode = keyDecoder();
  const send = data => {
    if (active.proc) { active.waiting = false; active.proc.write(mouse(data)); schedule(); }
    else if (active.state === "starting") active.pending = (active.pending ?? "") + data;
    else if (active.state === "exited" && data.includes("\r")) { active.term.reset(); cache = []; void start(active); }
  };
  // The menu reads one key: a tab's letter shows it, q quits, Ctrl+Space again goes back to the previous tab, Space sends
  // the agent's own Ctrl+Space; Esc or any other key only closes it. What was typed after the letter is read on.
  const choose = action => {
    menu = false;
    if (action.key) { const back = toggleTarget(); if (back) show(back); else frame(); return ""; }
    const letter = action.data[0].toLowerCase(), tab = tabs.find(row => row.letter === letter);
    if (tab) show(tab);
    else if (letter === "q") quit();
    else if (letter === " ") { frame(); send("\x00"); }
    else { frame(); return ""; }
    return action.data.slice(1);
  };
  const onData = chunk => {
    const actions = decode(chunk);
    while (actions.length) {
      const action = actions.shift();
      if (closing) return;
      endHint();
      if (confirming) {
        confirming = false;
        if (action.key === undefined && /^[yY]/.test(action.data)) { quit(true); return; }
        frame(); continue;
      }
      if (menu) { const rest = choose(action); if (rest) actions.unshift({ data: rest }); continue; }
      if (action.key) { menu = true; frame(); continue; }
      send(action.data);
    }
  };
  const onResize = () => {
    columns = stdout.columns || columns; rows = stdout.rows || rows;
    for (const tab of tabs) { tab.term?.resize(columns, body()); try { tab.proc?.resize(columns, body()); } catch { /* exiting */ } }
    cache = []; stdout.write("\x1b[2J"); frame(true);
  };

  stdout.write("\x1b[?1049h\x1b[2J");
  stdin.on("data", onData); stdout.on("resize", onResize);
  show(tabs.find(tab => tab.id === "claude") ?? tabs.find(tab => tab.id === "codex") ?? tabs[0]);
  if (typed) onData(typed);
  try { await done; }
  finally {
    clearInterval(poll); clearTimeout(timer); clearTimeout(hintTimer);
    stdin.off("data", onData); stdout.off("resize", onResize); stdin.pause();
    process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); process.off("SIGHUP", onSignal);
    process.off("uncaughtException", onCrash); process.off("exit", onExit);
    restore();
  }
  // The observer's notice, once on this computer, on the terminal's own screen once the frame has left it (an agent tab
  // repaints over anything written into it), when a Claude tab's session in this folder was noted; a frame closed by a
  // signal (a closed terminal) shows nothing.
  if (!signalled && notedSince(env, since, cwd) && firstTime(env, "observe")) stdout.write(`${OBSERVE_NOTICE}\n`);
  // The last agent ended by itself: the frame ends with its code, and says a failure in words.
  if (ended?.code) process.stderr.write(`${ended.label} exited ${ended.code}.\n`);
  return ended?.code ?? 0;
}
