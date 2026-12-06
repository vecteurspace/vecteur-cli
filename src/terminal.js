import { ComposerInput } from "./input.js";
import { command, completions, SHORTCUTS } from "./commands.js";
import { Session } from "./session.js";
import { terminalText as safe, humanRunSections } from "./format.js";
import { blockText } from "./blocks.js";
import { preferences } from "./preferences.js";
import { openBrowser } from "./browser.js";
import { UPDATE_FIXES, autoUpdateNote, updateInTerminal } from "./update.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const CONFIRM_MS = 2_500;
/**
 * The only stdout writer. It never clears the screen/scrollback or enters alternate screen.
 * The live region follows the transcript directly, as Claude Code's does: everything from its
 * first row down is live, so one erase-below from there removes exactly it. A frame with a
 * `cursor` leaves the terminal's own cursor visible in the input and remembers how far below
 * the first live row it parked it; a frame without one parks the cursor (hidden) at column 1 of
 * the first live row. Frames wait for the answer to a position query (or 300 ms), which also
 * moves the live region off a line another program left unfinished.
 */
export class TerminalWriter {
  constructor(stdout, plain) {
    this.stdout = stdout; this.plain = plain; this.drawn = false; this.frame = null;
    this.awaiting = 0; this.appended = false; this.parked = 0;
  }
  erase() {
    if (!this.drawn) return "";
    const up = this.parked; this.drawn = false; this.parked = 0;
    return up < 0 ? "\r\x1b[J" : `\x1b[?25l${up ? `\x1b[${up}A` : ""}\r\x1b[J`;
  }
  clearLive() { this.frame = null; const bytes = this.erase(); if (bytes) this.stdout.write(bytes); }
  progress(view) {
    const subject = view.run?.subject?.id;
    if (subject !== this.subject) { this.subject = subject; this.lastProgress = null; }
    if (!subject || view.run.terminal) return;
    if (view.run.progress && view.run.progress !== this.lastProgress) {
      this.append(safe(`${view.run.progress} · ${view.run.elapsed ?? "Elapsed unavailable"}`)); this.lastProgress = view.run.progress;
    }
  }
  /** Scrollback text, then the given live frame in the same write: the composer never blinks out. */
  append(text, frame = null) {
    const body = text.replace(/\n+$/, "");
    let bytes = `${this.erase()}${body}\n`;
    if (this.awaiting) this.appended = true;
    if (frame) { this.frame = frame; bytes += this.render(); }
    this.stdout.write(bytes);
  }
  draw(frame) {
    if (this.plain) return;
    this.frame = typeof frame === "string" ? { top: [], bottom: frame.replace(/\n+$/, "").split("\n") } : frame;
    // One write per frame: erase and redraw land together, so the spinner never flickers.
    const bytes = this.render();
    if (bytes) this.stdout.write(bytes);
  }
  render() {
    if (this.plain || !this.frame || this.awaiting) return "";
    const rows = this.stdout.rows ?? 24;
    const body = [...this.frame.top, ...this.frame.bottom].slice(-Math.max(1, rows - 1));
    const erase = this.erase(); this.drawn = true;
    // The cursor row counts from the end: the bottom rows end the body, whatever the top lost to the height.
    const cursor = this.frame.cursor, row = cursor ? body.length - this.frame.bottom.length + cursor.row : -1;
    if (row < 0 || row >= body.length) {
      const up = body.length - 1; this.parked = -1;
      return `${erase}${body.join("\n")}${up ? `\x1b[${up}A` : ""}\r`;
    }
    const up = body.length - 1 - row; this.parked = row;
    return `${erase}${body.join("\n")}${up ? `\x1b[${up}A` : ""}\r${cursor.column ? `\x1b[${cursor.column}C` : ""}\x1b[?25h`;
  }
  /** Ask the terminal where the cursor is; frames wait for the answer (or 300 ms). */
  locate(query = "") {
    if (this.plain) return;
    this.awaiting++; this.appended = false;
    this.stdout.write(`${query}\x1b[6n`);
    clearTimeout(this.locateTimer);
    this.locateTimer = setTimeout(() => { this.awaiting = 0; this.onLocated?.(); }, 300);
  }
  located(row, column) {
    if (!this.awaiting || --this.awaiting) return;
    clearTimeout(this.locateTimer);
    // Another program left the cursor mid-line: start the live region on the next row.
    if (column > 1 && !this.appended) this.stdout.write("\r\n");
    this.onLocated?.();
  }
  resized(plain) {
    // Reflow moved the old frame but not the parked cursor: erase below it, then re-locate.
    const bytes = this.erase();
    this.frame = null; this.plain = plain;
    if (bytes) this.stdout.write(bytes);
  }
  close() { clearTimeout(this.locateTimer); this.awaiting = 0; }
}

export async function startTerminal(options = {}, { stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
  let prefs;
  try { prefs = preferences(env); } catch (error) {
    if (!options.plain) throw error;
    prefs = { plain: true, reducedMotion: true };
  }
  let rich = stdout.isTTY === true && !options.plain && !prefs.plain && env.TERM !== "dumb";
  let pasteMode = false;
  const syncPasteMode = () => {
    if (pasteMode === rich) return;
    pasteMode = rich;
    stdout.write(pasteMode ? "\x1b[?2004h" : "\x1b[?2004l");
  };
  const color = !options.noColor && env.NO_COLOR === undefined;
  const layout = await import("./tui/view.js");
  // Claude Code's colours, in truecolor where the terminal says it has it; a reported light background adapts them.
  const truecolor = ["truecolor", "24bit"].includes(env.COLORTERM);
  const initialTheme = color ? layout.claudeTheme({ truecolor }) : false;
  let theme = initialTheme; const reported = {};
  const isPlain = () => !rich || ((stdout.columns ?? 80) < 40 || (stdout.rows ?? 24) < 8);
  const writer = new TerminalWriter(stdout, isPlain());
  const session = new Session({ ...options, env, answers: stdin.isTTY === true });
  const input = new ComposerInput();
  session.terminalFlags = [...(options.plain ? ["--plain"] : []), ...(options.noColor ? ["--no-color"] : [])];
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const { version } = pkg, channel = pkg.vecteur?.channel;
  let suppressed = false, activePrompt = null, selected = 0, paletteSelected = 0, paletteDismissed = false;
  let lastPlainStatus = "", lastPlainIdentity = "", plainDraft = "", frameTimer, clockTimer, cancelAt = 0, cancelRun, exitAt = 0;
  let snapshot = null, localPicker = null, loginAction = 0, tick = 0, echoed = false, cancelKey = "Esc", confirmTimer;
  // The footer's dim update line (src/update.js), read now and every 10 s; only a start through the door has one.
  let updateNote = null, updateTried = false, noteTimer;
  // The key that asked to stop the open Run, while its confirmation stands (2.5 s, as before the Claude Code look).
  const stopConfirm = () => cancelAt && session.run?.open && session.run.run_id === cancelRun && Date.now() - cancelAt < CONFIRM_MS ? cancelKey : null;
  // While a vendor owns the TTY (handoff) Vecteur writes nothing: frames, clocks, streamed
  // blocks and messages wait, and are flushed once when the vendor exits.
  let vendorOwnsTerminal = false, resizedDuringHandoff = false; const heldMessages = [];
  // Immutable event blocks commit once.
  const streamed = { run: null, keys: new Set() };
  // The identity header is live until the first transcript block, then committed once.
  let headerLive = true, cursorHidden = false;
  const directory = () => session.cwd === homedir() || session.cwd.startsWith(homedir() + "/") ? "~" + session.cwd.slice(homedir().length) : session.cwd;
  const history = []; let historyIndex = 0, historyDraft = "", historyAccount;
  const syncInput = (value, cursor = value === input.text ? input.cursor : value.length) => { suppressed = true; input.set(value); input.cursor = cursor; suppressed = false; };
  const focusChanged = () => {
    input.focusEpoch++; cancelAt = 0;
    // Number/Enter typeahead from a dismissed numbered prompt is never a new ask.
    if (/^[\d,\s]*$/.test(input.pending)) input.pending = "";
  };
  const palette = () => !paletteDismissed && !session.prompt && !session.loginChallenge && !localPicker
    && /^\/[^\s/]*$/.test(input.text) ? completions(input.text, session) : [];
  const choices = () => {
    const prompt = session.prompt ?? localPicker;
    if (!prompt || prompt.typed) return [];
    if (!input.text || /^[\d, ]+$/.test(input.text)) return prompt.options;
    return prompt.options.filter(item => item.label.toLowerCase().includes(input.text.toLowerCase()));
  };
  const frameView = () => ({ ...session.view(), version, channel, header: headerLive, directory: directory(),
    focus: localPicker ?? session.prompt, choices: choices(), selected, depth: session.depth,
    // Claude Code labels the input's top rule while it holds a recalled entry, and drops the label once it is edited.
    history: historyIndex < history.length && input.text === history[historyIndex] ? { index: history.length - historyIndex, total: history.length } : null,
    palette: palette(), paletteSelected, loginAction, stopConfirm: stopConfirm(), updateNote });
  const live = () => layout.richLayout(frameView(), input.text, input.cursor,
    { columns: stdout.columns ?? 80, rows: stdout.rows ?? 24, color: theme, tick: prefs.reducedMotion ? null : tick });
  const draw = () => {
    clearTimeout(frameTimer); frameTimer = null;
    if (vendorOwnsTerminal) return;
    if (!session.closed && !writer.plain) writer.draw(live());
  };
  // The real cursor stays hidden in rich mode (the composer draws its own caret) and always
  // returns on exit, error, plain fallback and vendor handoff.
  const showCursor = visible => {
    if (env.TERM === "dumb" || !stdout.isTTY || visible !== cursorHidden) return;
    cursorHidden = !visible; stdout.write(visible ? "\x1b[0m\x1b[?25h" : "\x1b[?25l");
  };
  const restoreCursor = () => showCursor(true);
  const commitHeader = () => {
    if (writer.plain || !headerLive) return;
    headerLive = false; writer.append(layout.richHeader(frameView(), stdout.columns ?? 80, theme).join("\n"));
  };
  // Transcript blocks (asks, answers, steps, usage) commit the header above them; notices printed
  // before the first ask stay above the live identity, which keeps owning the current facts.
  const print = (text, transcript = true) => {
    if (transcript) commitHeader();
    writer.append(text, writer.plain || session.closed || vendorOwnsTerminal ? null : live());
  };
  writer.onLocated = () => {
    input.expectReports = false;
    if (theme && reported.bg && theme === initialTheme) theme = layout.reportedTheme(reported, truecolor);
    draw();
  };
  const locate = (query = "") => { if (!writer.plain) { input.expectReports ||= !!query; writer.locate(query); } };
  const schedule = () => { if (!frameTimer && !vendorOwnsTerminal) frameTimer = setTimeout(() => { frameTimer = null; draw(); }, 40); };
  const printPlainPrompt = prompt => writer.append(safe(`${prompt.card ?? prompt.title}\n${prompt.options.map((row, i) => `${i + 1}. ${row.label}`).join("\n")}\nEnter a choice; Esc returns to your draft.`));
  const noteUpdate = () => {
    if (!options.launch || updateNote || session.closed) return;
    updateNote = autoUpdateNote({ env, entry: options.launch.entry, root: options.launch.root }); if (updateNote) draw();
  };
  // An error a newer release fixes: update and start this command again, at most once (src/update.js); else the usual report.
  const report = session.report.bind(session);
  session.report = error => {
    if (updateTried || !options.launch || !UPDATE_FIXES.has(error?.code)) { report(error); return; }
    updateTried = true;
    void updateInTerminal(session, error, options.launch).then(handled => { if (!handled) report(error); }, () => report(error));
  };
  // Rich mode commits the transcript's items (reads and searches folded into groups); plain mode one line per call.
  const commitBlocks = (runId, blocks) => {
    if (streamed.run !== runId) { streamed.run = runId; streamed.keys = new Set(); }
    for (const block of writer.plain ? blocks.filter(block => block.kind !== "note") : layout.displayItems(blocks)) {
      if (!block.committed || block.kind === "terminal" || streamed.keys.has(block.key)) continue;
      print(writer.plain ? blockText(block) : layout.richMessage({ kind: "block", block }, stdout.columns ?? 80, theme));
      streamed.keys.add(block.key);
    }
  };
  session.on("change", view => {
    if (vendorOwnsTerminal) return;
    const ticking = !writer.plain && !view.offline && session.run?.open;
    if (ticking && !clockTimer) clockTimer = setInterval(() => { tick++; draw(); }, prefs.reducedMotion ? 1000 : 120);
    if (!ticking) { clearInterval(clockTimer); clockTimer = null; }
    const run = session.run;
    if (run?.open && Array.isArray(run.events)) commitBlocks(run.run_id, view.run.blocks);
    if (process.connected && process.send && env.VECTEUR_UPDATE_SESSION && session.release?.compatible
        && session.registry && (!view.busy || view.prompt)) {
      const nonce = env.VECTEUR_UPDATE_SESSION; delete env.VECTEUR_UPDATE_SESSION;
      process.send({ type: "vecteur-ready", nonce, version, contract: session.release.contract, origin: session.origin }, () => {});
    }
    const accountKey = `${view.account?.id ?? "unsigned"}:${view.project?.id ?? "unbound"}`;
    if (historyAccount !== accountKey) {
      if (historyAccount !== undefined && !view.prompt) { localPicker = null; focusChanged(); syncInput(view.draft); }
      history.length = 0; historyIndex = 0; historyDraft = ""; historyAccount = accountKey; input.undo = []; input.killed = ""; snapshot = null; }
    if (writer.plain) {
      writer.progress(view);
      const identity = `${view.account?.email ?? "Not signed in"} · ${view.projectLabel}\n${view.folder}\n${view.model} · ${view.location}`;
      if (identity !== lastPlainIdentity) { writer.append(safe(identity)); lastPlainIdentity = identity; }
    }
    if (view.prompt !== activePrompt) {
      if (view.prompt && !activePrompt) snapshot = { text: input.text.startsWith("/") ? session.draft : input.text, cursor: input.cursor, undo: input.undo, killed: input.killed };
      activePrompt = view.prompt; selected = 0; focusChanged();
      if (activePrompt) {
        input.undo = []; input.killed = ""; syncInput("");
        if (writer.plain) printPlainPrompt(activePrompt);
        else if (activePrompt.card) print(layout.richMessage({ kind: "notice", text: `${activePrompt.card}\n${activePrompt.options.map((row,i)=>`${i+1}. ${row.label}`).join("\n")}` }, stdout.columns ?? 80, theme), false);
      } else {
        const restored = snapshot && snapshot.text === session.draft ? snapshot : { text: session.draft, cursor: session.draft.length };
        syncInput(restored.text, Math.min(restored.cursor, restored.text.length)); input.undo = restored.undo ?? []; input.killed = restored.killed ?? ""; snapshot = null;
      }
    }
    if (writer.plain && view.status !== lastPlainStatus) {
      writer.append(safe(view.status)); lastPlainStatus = view.status; plainDraft = "";
    }
    schedule();
  });
  session.on("preferences", value => {
    prefs = value; rich = stdout.isTTY === true && !options.plain && !prefs.plain && env.TERM !== "dumb";
    syncPasteMode();
    writer.resized(isPlain()); showCursor(writer.plain); locate(); session.change(); draw();
  });
  session.on("message", message => {
    if (vendorOwnsTerminal) { heldMessages.push(message); return; }
    // Flush the terminal prefix too: unmatched calls close only in the final direct record.
    if (message.kind === "answer" && message.sections?.blocks) commitBlocks(message.runId, message.sections.blocks);
    const shownKeys = new Set(message.runId === streamed.run ? streamed.keys : []);
    // A command's output follows its echo directly, under the elbow, as in Claude Code.
    const text = writer.plain ? message.kind === "answer" && message.sections
      ? safe(humanRunSections(message.sections, { shownKeys })) : safe(message.text)
      : layout.richMessage(message, stdout.columns ?? 80, theme, { shownKeys, attached: echoed });
    echoed = false;
    print(text, ["user", "answer", "turn-footer"].includes(message.kind));
    plainDraft = "";
  });
  session.on("copy", answer => {
    if (vendorOwnsTerminal) return;
    if (writer.plain || env.TERM === "dumb") { session.message("Use /copy <file path> to save the exact answer bytes."); return; }
    writer.clearLive(); stdout.write(`\x1b]52;c;${Buffer.from(answer).toString("base64")}\x07`);
    session.message("Copy requested through the terminal clipboard; use /copy <path> if it is disabled.");
  });
  input.on("change", value => {
    if (suppressed) return;
    if (!session.prompt && !localPicker && !value.startsWith("/")) session.setDraft(value);
    if (writer.plain) {
      if (value.startsWith(plainDraft)) stdout.write(safe(value.slice(plainDraft.length)));
      else stdout.write(`\n> ${safe(value)}`);
      plainDraft = value;
    }
    paletteDismissed = false; paletteSelected = 0; selected = 0; schedule();
  });
  const restoreLocal = text => {
    localPicker = null; focusChanged();
    const restored = text ?? historyDraft; syncInput(restored);
    if (!restored.startsWith("/")) session.setDraft(restored);
    draw();
  };
  const execute = async text => {
    if (localPicker) {
      const match = /^[1-9]\d*$/.test(text.trim()) ? localPicker.options[Number(text) - 1] : choices()[selected];
      if (match) restoreLocal(match.value); else session.message("Enter one of the numbered choices.");
      return;
    }
    if (session.prompt) {
      const prompt = session.prompt;
      if (!prompt.typed && !prompt.multiple && !/^[1-9]\d*$/.test(text.trim())) {
        const item = choices()[selected]; if (!item) return;
        text = String(prompt.options.indexOf(item) + 1);
      }
      session.answerPrompt(text); return;
    }
    if (!text.trim()) return;
    const suggestions = palette();
    if (suggestions.length) {
      const exact = suggestions.find(row => `/${row.name}` === text);
      const row = exact ?? suggestions[paletteSelected];
      if (row.disabled) { session.message(row.disabled); return; }
      if (!exact && row.argument) { syncInput(`/${row.name} `); focusChanged(); draw(); return; }
      text = `/${row.name}`;
    }
    history.push(text); if (history.length > 50) history.shift(); historyIndex = history.length;
    if (writer.plain) stdout.write("\n");
    if (text.startsWith("/")) {
      // The command is echoed into the transcript as Claude Code echoes it; its output follows under the elbow.
      if (!writer.plain) { print(layout.richMessage({ kind: "user", text }, stdout.columns ?? 80, theme)); echoed = true; }
      syncInput(session.draft);
      if (text === "/clear") input.checkpoint();
    }
    focusChanged(); paletteDismissed = true;
    try { await command(session, text); if (!session.prompt && !session.closed) syncInput(session.draft); }
    catch (error) { session.report(error); }
    draw();
  };
  // Native-terminal handoff (stage 2, narrower than integrated mode): the vendor owns this TTY
  // until it exits; the cloud Run, draft and session survive untouched.
  session.on("handoff", async vendor => {
    if (vendorOwnsTerminal) return;
    vendorOwnsTerminal = true;
    clearTimeout(frameTimer); frameTimer = null; clearInterval(clockTimer); clockTimer = null;
    stdin.off("data", onData); stdin.setRawMode(false); stdin.pause();
    process.off("SIGINT", onSignal);
    writer.clearLive(); commitHeader(); showCursor(true); if (pasteMode) stdout.write("\x1b[?2004l");
    const { VENDORS, executingServer, runVendor, vendorArgv } = await import("./vendors.js");
    writer.append(`Opening your ${VENDORS[vendor]} terminal with Vecteur attached for this session only. Exit it to return.`);
    let note;
    // The child's identity is the session's CURRENT one: a re-login removed any startup token.
    try { note = `${VENDORS[vendor]} exited (${await runVendor(vendorArgv(vendor, "handoff", executingServer()), { ...session.env, VECTEUR_BASE_URL: session.origin })}). Back in Vecteur.`; }
    catch (error) { note = `${error.code ?? "vendor_failed"}: ${error.message}`; }
    finally {
      vendorOwnsTerminal = false;
      process.once("SIGINT", onSignal);
      if (pasteMode) stdout.write("\x1b[?2004h");
      stdin.setRawMode(true); stdin.resume(); stdin.on("data", onData);
    }
    // The vendor's output is history now; find where it left the cursor before drawing again.
    writer.resized(isPlain()); showCursor(writer.plain); locate();
    if (resizedDuringHandoff) { resizedDuringHandoff = false; onResize(); }
    for (const message of heldMessages.splice(0)) session.emit("message", message);
    session.message(note); session.change();
  });
  input.on("submit", text => { void execute(text); });
  input.on("notice", text => session.message(text));
  input.on("history", direction => {
    if (historyIndex === history.length) historyDraft = input.text;
    historyIndex = Math.max(0, Math.min(history.length, historyIndex + direction));
    input.set(history[historyIndex] ?? historyDraft);
  });
  input.on("search", () => {
    if (session.prompt || session.loginChallenge) return;
    historyDraft = input.text; localPicker = { title: "Search this session's input history", options: [...history].reverse().map(text => ({ label: text, value: text })) };
    selected = 0; focusChanged(); syncInput(""); if (writer.plain) printPlainPrompt(localPicker); draw();
  });
  input.on("complete", () => {
    const mention = /(?:^|\s)@([^\s]*)$/.exec(input.text.slice(0,input.cursor));
    if (mention && !session.prompt) {
      const completionText=input.text, completionCursor=input.cursor;
      void session.completeFiles(mention[1]).then(paths => {
        if(input.text!==completionText || input.cursor!==completionCursor)return;
        if (paths.length === 1) { input.replace(input.cursor-mention[1].length,input.cursor,paths[0]); draw(); }
        else if (paths.length) session.message(paths.map(p=>'@'+p).join('\n'));
      }).catch(error=>session.report(error));
      return;
    }
    const row = palette()[paletteSelected]; if (row) { syncInput(`/${row.name}${row.argument ? " " : ""}`); draw(); }
  });
  const cancel = (key = "Esc") => {
    if (session.prompt) { session.cancelPrompt(); return; }
    if (localPicker) { restoreLocal(); return; }
    if (session.loginController && session.busy) { session.workOffline(); focusChanged(); return; }
    if (palette().length) { paletteDismissed = true; focusChanged(); draw(); return; }
    if (!session.run?.open) { session.status = "Draft kept · Ctrl+D exits"; session.change(); return; }
    // A Run stops on a second press within 2.5 s: the first only asks, in the footer, so an accidental Esc costs nothing.
    clearTimeout(confirmTimer);
    if (stopConfirm()) {
      cancelAt = 0; draw();
      void session.cancel().catch(error => session.report(error));
      return;
    }
    cancelRun = session.run.run_id; cancelAt = Date.now(); cancelKey = key;
    if (writer.plain) { session.status = `Press ${key} again to stop this run; completed work stays`; session.change(); }
    confirmTimer = setTimeout(draw, CONFIRM_MS); draw();
  };
  input.on("cancel", () => cancel());
  input.on("interrupt", () => {
    if (session.prompt || localPicker || session.loginChallenge) { cancel(); return; }
    if (input.text) { input.replace(0, input.text.length); session.status = "Draft cleared · Ctrl+_ restores"; session.change(); }
    else if (session.run?.open) cancel("Ctrl+C");
    else if (Date.now() - exitAt < 2_000) session.close();
    else { exitAt = Date.now(); session.status = "Press Ctrl+C again to exit; draft saved"; session.change(); }
  });
  input.handleKey = key => {
    const rows = choices(), list = palette();
    if (["\x1b[A", "\x1b[B"].includes(key) && (session.prompt && !session.prompt.typed || localPicker || list.length)) {
      const delta = key === "\x1b[A" ? -1 : 1;
      if (list.length) paletteSelected = (paletteSelected + delta + list.length) % list.length;
      else selected = rows.length ? (selected + delta + rows.length) % rows.length : 0;
      draw(); return true;
    }
    if (key === " " && session.prompt?.multiple) {
      const item = rows[selected], index = session.prompt.options.indexOf(item) + 1;
      const values = new Set(input.text.trim().split(/[, ]+/).filter(Boolean));
      if (values.has(String(index))) values.delete(String(index)); else values.add(String(index));
      syncInput([...values].join(",")); draw(); return true;
    }
    if (key === "?" && !input.text && !session.prompt) { session.message(SHORTCUTS); return true; }
    if (session.loginChallenge && ["\t", "\x1b[Z"].includes(key)) {
      loginAction = (loginAction + (key === "\t" ? 1 : 2)) % 3; draw(); return true;
    }
    if (session.loginChallenge && key === "\r" && !input.text) {
      if (loginAction === 0) void openBrowser(session.loginChallenge.verification_uri_complete);
      else if (loginAction === 1) session.emit("copy", session.loginChallenge.verification_uri_complete);
      else session.workOffline();
      focusChanged(); return true;
    }
    return false;
  };
  input.on("details", () => { if (!session.prompt) void execute("/details"); });
  input.on("redraw", () => { writer.clearLive(); locate(); draw(); });
  input.on("report", report => {
    const position = /^\x1b\[(\d+);(\d+)R$/.exec(report);
    if (position) { writer.located(Number(position[1]), Number(position[2])); return; }
    const value = /^\x1b\]1([01]);rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(report);
    if (value) reported[value[1] === "0" ? "fg" : "bg"] = value.slice(2).map(hex => Math.round(parseInt(hex, 16) / (16 ** hex.length - 1) * 255));
  });
  input.on("exit", () => { try { session.close(); } catch (error) { session.report(error); } });
  const onData = chunk => {
    input.feed(chunk, { unbracketed: !pasteMode });
  };
  const onResize = () => {
    // The vendor owns the TTY: not one byte; the new geometry is applied once on restore.
    if (vendorOwnsTerminal) { resizedDuringHandoff = true; return; }
    const plain = isPlain(), changed = plain !== writer.plain;
    writer.resized(plain); lastPlainIdentity = ""; showCursor(plain); locate();
    if (changed) print(plain ? "Plain view — terminal is small; all actions remain available." : "Rich view restored.", false);
    session.change(); draw();
  };
  const onSignal = () => { try { session.close(); } catch {} };
  const done = new Promise(resolve => session.once("close", resolve));
  stdin.setRawMode(true); stdin.resume(); stdin.on("data", onData); stdout.on("resize", onResize);
  process.once("SIGTERM", onSignal); process.once("SIGHUP", onSignal); process.once("SIGINT", onSignal);
  syncPasteMode();
  process.on("exit", restoreCursor);
  if (writer.plain) writer.append(`Vecteur ${version}${channel === "preview" ? " · Preview" : ""} · ${safe(session.origin)}`);
  else { showCursor(false); locate(color ? "\x1b]10;?\x1b\\\x1b]11;?\x1b\\" : ""); }
  draw();
  // `vecteur "<prompt>"` arrives as the draft (Enter sends it); nobody logged in starts at the browser sign-in (A5 F9a).
  void session.initialize(options.signIn ? { login: true } : {}).then(() => { if (!input.text) syncInput(options.prompt ?? session.draft); draw(); }).catch(error => session.report(error));
  noteUpdate(); noteTimer = setInterval(noteUpdate, 10_000);
  try { await done; }
  finally {
    clearTimeout(frameTimer); clearTimeout(confirmTimer); clearInterval(clockTimer); clearInterval(noteTimer); input.close(); stdin.off("data", onData); stdout.off("resize", onResize);
    process.off("SIGTERM", onSignal); process.off("SIGHUP", onSignal); process.off("SIGINT", onSignal);
    writer.clearLive(); writer.close(); commitHeader(); showCursor(true); process.off("exit", restoreCursor);
    if (pasteMode) stdout.write("\x1b[?2004l");
    stdin.setRawMode(false); stdin.pause();
    stdout.write(session.restart ? "Restarting Vecteur…\n" : session.run?.open ? "Detached. The cloud Run continues; run vecteur here to follow it.\n" : "Session closed.\n");
  }
  if (session.restart) {
    const { restartUpdate } = await import("./update.js");
    process.exitCode = await restartUpdate(session.restart);
  }
}
