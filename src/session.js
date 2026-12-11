import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { VecteurClient, CliError, configuration, delay, isTokenShaped, requestTimeout,
  resolveOrigin, shouldOpenBrowser, waitForDeviceAuthorization } from "./client.js";
import { readCredentials, writeCredentials, clearCredentials } from "./credentials.js";
import { FolderRegistry, UNSIGNED_ACCOUNT } from "./folders.js";
import { runView, artifactRows } from "./blocks.js";
import { downloadArtifact, exportRun } from "./download.js";
import { humanRun, runSections, turnFooter, terminalText, proposalReview, adoptionHint } from "./format.js";
import { withLocalLock, withAdmissionLock, qualify, currentGrant, createGrant, prepareConsent, checkConsent, endGrants, pinCheck, selectionMetadata,
  readConfined, recordUpload, discover, nameOffers, tombstoned, writeNewConfined,
  reconcileWrites, reconcileAdmissions, inspectTarget, observeTargetMetadata, observeTargets, proposals, proposalName, writeProposalConfined, downloadLocalArtifact } from './localfiles.js';
import { ARTIFACT_MEDIA_TYPES, MODEL_CHOICES } from "./contract.js";
import { OWNER_WORDED } from "./client.js";
import { attachmentName } from "./exchange.js";
import { openBrowser } from "./browser.js";
import { REVIEW_ASK, VERIFY_WORDS, carriedSheetWords, reviewAt, reviewEstimate, sheetOf, verifyLines } from "./verify.js";
import { CHOICES_WORDS, choicesLines, choicesRefusal, draftOf, placedUrls, unmade } from "./choices.js";

export const NEW_FOLDER = "New folder — send an ask or /link an existing Project";
const AUTH_ERRORS = new Set(["pat_expired", "pat_invalid", "pat_revoked"]);
const TRANSIENT = new Set(["request_failed", "request_timeout", "terminal_invalid"]);
const RECORD_MAX_BYTES = 4 * 1024 * 1024;   // a study or review record is small JSON; anything larger is not read

/** One cloud session, two real renderers. It owns no terminal, device or native-agent runtime. */
export class Session extends EventEmitter {
  constructor({ cwd = process.cwd(), env = process.env, origin, noBrowser = false, offline = false, model = null, answers = true, clientFactory = config => new VecteurClient(config) } = {}) {
    super();
    this.cwd = cwd; this.env = env; this.noBrowser = noBrowser; this.clientFactory = clientFactory;
    this.answers = answers;   // a person types here (a terminal, not a pipe): the turn may ask and wait (v8.1 row 1i)
    this.origin = resolveOrigin(env, undefined, origin);
    this.status = "Starting"; this.draft = ""; this.project = null; this.run = null; this.binding = null;
    this.attachments = []; this.model = model; this.depth = null; this.closed = false; this.busy = false;
    // The use case `/workflow <id>` started this draft from: the next admitted send names it (spec §4.4), then it is dropped.
    this.workflow = null;
    // Every text the product put in the prompt since the last send (a /choices follow-up, a /workflow scaffold): its URLs
    // go as `placed`, never as the person's (read door R6; the web composer's `placed`, frontend/src/run/compose.ts).
    this.placed = [];
    this.followController = null; this.prompt = null; this.generation = 0;
    this.lifecycle = new AbortController();
    this.offline = offline; this.loginGeneration = 0; this.promptGeneration = 0;
  }

  view(now = Date.now()) {
    const canEdit = this.project?.role !== "VIEWER";
    const activity = this.status;
    const projection = runView(this.run, now);
    const modelLabel = MODEL_CHOICES.find(row => row.route_id === (this.model ?? "auto"))?.label ?? this.model;
    const bound = this.binding?.state === "bound" && this.binding.projectId === this.project?.id;
    return { origin: this.origin, folder: bound ? relative(this.binding.folder.path, this.cwd) || "." : this.cwd,
      account: this.account, project: this.project,
      projectLabel: this.project?.name ?? (this.binding ? "Linked Project unavailable" : "New Project on first send"),
      status: activity + (canEdit ? "" : " · Read-only — Viewer") + (projection.terminal ? ` · ${projection.elapsed}` : ""), draft: this.draft, prompt: this.prompt, busy: this.busy,
      offline: this.offline, issue: this.issue, login: this.loginChallenge, release: this.release,
      // First use: signed in and online, the folder resolved to no binding/Project/Run, nothing pending.
      firstUse: !!this.account && !this.offline && !this.busy && !this.project && !this.run && this.status === NEW_FOLDER,
      attachments: this.attachments.map(item => ({ path: item.rel, size: item.size })),
      egress: this.attachments.length ? `Upload ${this.attachments.map(item => `${item.rel} (${item.size} B)`).join(", ")} to ${this.project?.name ?? "a new Project"} on ${this.origin}` : null,
      location: "Vecteur cloud", model: modelLabel,
      run: projection, available: { submit: !this.offline && !!this.account && canEdit && !this.busy && !this.run?.open,
        cancel: !this.offline && !!this.account && canEdit && !!this.run?.open } };
  }

  change() { if (!this.closed) this.emit("change", this.view()); }
  message(text, kind = "info", extra = {}) { if (!this.closed) this.emit("message", { ...extra, id: randomUUID(), kind, text }); }
  report(error) {
    if (["action_cancelled", "session_closed"].includes(error.code)) { this.status = "Cancelled — draft kept"; this.change(); return; }
    if (AUTH_ERRORS.has(error.code)) this.account = null;
    const recovery = AUTH_ERRORS.has(error.code) ? " — /login; draft and Run kept"
      : TRANSIENT.has(error.code) ? " — /resume; draft and submission identity kept"
        : ["device_expired", "device_denied"].includes(error.code) ? " — /login starts again; draft kept" : "";
    this.status = `${error.code ?? "session_error"}: ${error.message}${recovery}`;
    if (this.issue?.code === error.code) this.issue.count++;
    else this.issue = { code: error.code, text: this.status, count: 1 };
    this.change();
  }

  async choose(title, options, { typed = false, multiple = false, liveTitle, call } = {}) {
    if (this.prompt) throw new CliError("prompt_busy", "Answer the current question first");
    return new Promise((resolveChoice, reject) => {
      this.prompt = { id: ++this.promptGeneration, title: liveTitle ?? title, card: liveTitle ? title : undefined, options, typed, multiple,
        ...(call ? { call } : {}) };   // `call`: the agent's question this prompt answers (`question`), withdrawn when it closes
      this.resolvePrompt = answer => { this.prompt = null; this.resolvePrompt = null; this.rejectPrompt = null; this.change(); resolveChoice(answer); };
      this.rejectPrompt = reject;
      this.change();
    });
  }

  cancelPrompt() {
    const reject = this.rejectPrompt;
    this.prompt = null; this.resolvePrompt = null; this.rejectPrompt = null; this.change();
    reject?.(new CliError("action_cancelled", "Action cancelled; draft kept"));
  }

  cancelLogin() {
    this.loginGeneration++; this.loginController?.abort(); this.loginChallenge = null;
  }

  workOffline() {
    this.cancelLogin(); this.cancelPrompt(); this.followController?.abort(); this.generation++;
    this.offline = true; this.issue = null;
    if (!this.registry) {
      const saved = this.env.VECTEUR_TOKEN ? null : readCredentials(this.env);
      const token = this.signedOut ? null : this.env.VECTEUR_TOKEN ?? saved?.logins?.[this.origin]?.token;
      this.registry = token ? FolderRegistry.forCredential({ origin: this.origin, token, env: this.env, cwd: this.cwd }) : null;
      if (this.registry && !this.draft) this.restoreDraft();
      if (!this.registry) this.unsignedDraft();
    }
    this.status = this.run?.open ? "Offline draft — the cloud Run continues; /resume to reconnect" : "Offline draft — /login when ready";
    this.change();
  }

  answerPrompt(text) {
    if (!this.prompt) return false;
    const { options, typed, multiple } = this.prompt;
    if (multiple) {
      const indices = text.trim().split(/[\s,]+/).map(Number);
      if (indices.some(index => !Number.isInteger(index) || index < 1 || index > options.length)
          || new Set(indices).size !== indices.length) {
        this.message("Enter choice numbers separated by commas, for example 1,3."); return true;
      }
      this.resolvePrompt(indices.map(index => options[index - 1].value)); return true;
    }
    const selected = typed ? text : options[Number(text) - 1]?.value;
    if (selected === undefined) { this.message("Enter one of the numbered choices."); return true; }
    this.resolvePrompt(selected); return true;
  }

  async transition(action) {
    if (this.closed) throw new CliError("session_closed", "Session closed");
    if (this.busy || this.prompt) throw new CliError("session_busy", "Finish the current action first; your draft is kept");
    this.busy = true; this.change();
    try { return await action(); }
    finally { this.busy = false; this.change(); }
  }

  unsignedDraft({ restore = true } = {}) {
    if (this.registry) return;
    this.registry = new FolderRegistry({ origin: this.origin, accountId: UNSIGNED_ACCOUNT, cwd: this.cwd, env: this.env });
    if (this.draft || !restore) this.registry.newDraft();
    else this.restoreDraft();
  }

  initialize(options = {}) { return this.transition(async () => {
    try { return await this.initializeAccount(options); }
    finally { this.loginController = null; }
  }); }

  async initializeAccount({ login = false } = {}) {
    if (this.offline && !login) { this.workOffline(); return; }
    this.cancelLogin(); const generation = this.loginGeneration;
    const controller = new AbortController(); this.loginController = controller;
    const current = () => !this.closed && !this.offline && generation === this.loginGeneration && !controller.signal.aborted;
    this.offline = false; this.issue = null;
    const saved = this.env.VECTEUR_TOKEN ? null : readCredentials(this.env);
    let token = this.signedOut ? null : this.env.VECTEUR_TOKEN ?? saved?.logins?.[this.origin]?.token;
    let transferUnsigned = login;
    if (!isTokenShaped(token)) this.unsignedDraft();
    const publicClient = this.clientFactory({ origin: this.origin, timeout: Math.min(3_000, requestTimeout(this.env)) });
    this.status = "Checking connection"; this.change();
    try { this.release = await publicClient.readiness(controller.signal); }
    catch (error) {
      if (!current()) return;
      if (!this.registry) {
        this.registry = FolderRegistry.forCredential({ origin: this.origin, token, env: this.env, cwd: this.cwd });
        if (this.registry && this.draft) this.registry.newDraft();
        else if (this.registry) this.restoreDraft();
        else this.unsignedDraft({ restore: false });
      }
      throw error;
    }
    if (!current()) return;
    if (!this.release.compatible) throw new CliError("client_outdated",
      `This origin requires ${this.release.requiredVersion || this.release.cli ? `Vecteur CLI ${this.release.requiredVersion ?? this.release.cli.version}` : "a different CLI contract"}. /update checks this installation; /offline keeps your draft.`);
    if (login || !isTokenShaped(token)) {
      this.status = "Sign in to Vecteur"; this.change();
      const action = login ? "login" : await this.choose(`Sign in to ${this.origin}?`, [
        { label: "Sign in through your browser", value: "login" }, { label: "Keep drafting offline", value: "offline" },
      ]);
      if (!current()) return;
      if (action !== "login") { this.workOffline(); return; }
      transferUnsigned = true; this.followController?.abort(); this.generation++; this.account = null;
      try {
        const grant = await publicClient.deviceMint(controller.signal);
        if (!current()) return;
        this.loginChallenge = grant; this.status = "Waiting for browser approval — Esc works offline"; this.change();
        this.message(`Sign in: ${grant.verification_uri_complete}\nCode: ${grant.user_code}`);
        if (shouldOpenBrowser(this.noBrowser, this.env)) {
          void openBrowser(grant.verification_uri_complete).then(ok => {
            if (current() && !ok) { this.status = "Browser could not open — use the approval URL above"; this.change(); }
          });
        }
        const result = await waitForDeviceAuthorization(publicClient, grant, { signal: controller.signal });
        if (!current()) return;
        const previous = saved?.logins?.[this.origin]?.token;
        if (previous) {
          try { await this.clientFactory({ origin: this.origin, token: previous, timeout: requestTimeout(this.env) }).credentialSelfRevoke(controller.signal); }
          catch (error) { if (!AUTH_ERRORS.has(error.code)) throw error; }
          if (!current()) return;
        }
        writeCredentials({ origin: this.origin, token: result.token }, this.env);
        this.env = { ...this.env }; delete this.env.VECTEUR_TOKEN;
        token = result.token; this.signedOut = false;
        this.client = this.clientFactory({ origin: this.origin, token: result.token, timeout: requestTimeout(this.env) });
      } catch (error) { if (!current()) return; throw error; }
      finally { if (generation === this.loginGeneration) { this.loginChallenge = null; this.status = "Loading account"; this.change(); } }
    } else {
      this.followController?.abort(); this.generation++; this.account = null; this.client = this.clientFactory(configuration(this.env, saved, this.origin));
    }
    const previousAccount = this.registry?.accountId ?? this.account?.id;
    let account;
    try { account = await this.client.accountMe(controller.signal); }
    catch (error) {
      if (!current()) return;
      // This cache restores only an account-scoped draft, never authorization or Project data.
      if (!this.registry && (TRANSIENT.has(error.code) || AUTH_ERRORS.has(error.code))) {
        this.registry = FolderRegistry.forCredential({ origin: this.origin, token, env: this.env, cwd: this.cwd });
        if (this.draft && this.registry) this.registry.newDraft();
        else if (this.registry) this.restoreDraft();
        else this.unsignedDraft({ restore: false });
      }
      this.account = null;
      this.status = `${error.code}: offline or unavailable — draft kept; /resume to reconnect`;
      this.change(); throw error;
    }
    if (!current()) return;
    if (account.id === UNSIGNED_ACCOUNT) throw new CliError("account_invalid", "Reserved local draft identity cannot authenticate");
    const unsigned = previousAccount === UNSIGNED_ACCOUNT ? this.registry : null;
    if (previousAccount && previousAccount !== account.id && !(unsigned && transferUnsigned)) {
      clearTimeout(this.draftTimer); this.registry?.saveDraft(this.draft, this.workflow); this.draft = "";
      this.followController?.abort(); this.generation++; this.run = null; this.project = null; this.binding = null; this.attachments = [];
      this.model = null; this.depth = null; this.projectName = null; this.lastPrintedRun = null; this.workflow = null; this.placed = [];
    }
    this.account = account;
    this.activeCredential = { kind: this.env.VECTEUR_TOKEN ? 'environment' : 'stored', token };
    const newRegistry = !this.registry || this.registry.accountId !== account.id;
    if (newRegistry) this.registry = new FolderRegistry({ origin: this.origin, accountId: account.id, cwd: this.cwd, env: this.env });
    if (newRegistry && this.draft) {
      if (unsigned && transferUnsigned) unsigned.transferDraftTo(this.registry, this.draft, this.workflow);
      else this.registry.newDraft();
    }
    this.registry.rememberLogin(token);
    this.client.localEnv = this.env;
    try {
      qualify();
      const reports = await withLocalLock(() => reconcileWrites(this.env), this.env);
      for (const report of reports) if (report.remains.length) this.message(`Local save recovery: ${JSON.stringify(report)}`);
    } catch (error) { if (error.code !== 'platform_unqualified') throw error; }

    this.cwd = this.registry.folder.path;
    if (!this.draft) {
      const drafts = this.registry.state().drafts;
      if (newRegistry && new Set(drafts.map(row => row.text)).size > 1) {
        const id = await this.choose("Recover a saved draft", drafts.map(row => ({
          label: `${new Date(row.at).toISOString()} · ${row.text.slice(0, 100)}`, value: row.id,
        })));
        if (!current()) return;
        this.restoreDraft(id);
      } else this.restoreDraft();
    }
    this.change(); // Publish the account/draft boundary before any more asynchronous reads.
    const projects = await this.client.projectList(controller.signal);
    if (!current()) return;
    this.projects = projects;
    const binding = this.registry.binding(); this.binding = binding;
    this.provenance = "binding";
    if (binding && binding.state !== "bound") {
      this.status = "Folder identity changed — /unlink before relinking"; this.change(); return;
    }
    if (binding) {
      this.project = this.projects.find(project => project.id === binding.projectId) ?? null;
      if (!this.project) { this.status = "Linked Project unavailable — /project or /unlink"; this.change(); return; }
    }
    this.status = this.project ? "Ready" : NEW_FOLDER;
    const pending = this.registry.state();
    if (pending.pendingRun || pending.pendingCreate) {
      this.followController?.abort(); this.generation++; this.run = null;
      if (pending.pendingRun) this.project = this.projects.find(row => row.id === pending.pendingRun.projectId) ?? null;
      this.status = "Submission interrupted — /resume reconciles the same request";
      this.change(); return;
    }
    this.change();
    if (this.project) await this.scanLocalTargets();
    await this.loadNewest();
  }

  /** The newest turn of the study: a recomputation run after it shows and saves nothing of its own (parents use the true head). */
  async newestTurn(projectId) {
    const newest = await this.client.projectNewestRun(projectId);
    return newest?.review ? this.client.projectNewestWriterRun(projectId) : newest;
  }

  async loadNewest() {
    if (this.project) {
      this.followController?.abort(); const generation = ++this.generation;
      const newest = await this.newestTurn(this.project.id);
      if (this.closed || generation !== this.generation) return;
      if (newest) {
        this.run = { ...newest, open: !newest.terminal };
        if (newest.run_id !== this.lastPrintedRun && newest.ask !== undefined) this.message(newest.ask, "user");
        if (this.run.open) {
          this.status = "Running";
          this.change(); void this.follow().catch(error => this.report(error));
        }
        else { this.status = newest.terminal; if (await this.announceRun()) { await this.announceFooter(this.project.id); await this.afterRun(this.run); this.offerDeep(); } this.change(); await this.offerSaves(); }
      } else { this.run = null; this.change(); }
    }
  }

  async announceRun() {
    const run = this.run;
    if (!run?.terminal || this.lastPrintedRun === run.run_id) return false;
    // At a limit the server says what this reader may do; a failed read names no plan and never fails the Run.
    const stopOffer = run.terminal === "budget" ? await this.client.stopOffer(run.run_id) : undefined;
    if (this.run !== run || this.closed) return false;
    const options = { stopOffer, origin: this.origin };
    this.message(humanRun(run, options), "answer", { runId: run.run_id, sections: runSections(run, options) });
    this.lastPrintedRun = run.run_id;
    return true;
  }

  async announceFooter(projectId) {
    const run = this.run;
    let cost;
    try { cost = await this.client.customerCost(projectId); }
    catch { /* A missing cost read is explicitly unavailable, never a guessed amount. */ }
    if (this.run === run && !this.closed) this.message(turnFooter(run, cost), "turn-footer", { run, value: cost });
  }

  /** Deep engineering per ask (D-342): after a completed quick answer of the writer, on a plan that includes Deep, one
   *  short line names /deep, once per session, as the web's one-line offer does; what Deep does and costs is the
   *  server's sentence, which /deep prints when it turns Deep on. Nothing reaches the agent. */
  offerDeep() {
    const run = this.run, deep = this.deepCapability();
    if (this.deepOffered || this.closed || !run || run.terminal !== "completed" || run.review || run.depth === "deep" || this.depth === "deep"
      || deep?.state !== "available") return;
    this.deepOffered = true;
    this.message("Quick answer. /deep turns Deep on for your next asks.");
  }

  deepCapability() { return this.account?.capabilities?.find(row => row.id === "deep_engineering" && row.affordance === "composer-preference"); }

  recoverDraft() {
    return this.transition(async () => {
      if (!this.registry) throw new CliError("login_required", "Use /login before recovering saved drafts");
      clearTimeout(this.draftTimer); this.registry.saveDraft(this.draft, this.workflow);
      const drafts = this.registry.state().drafts;
      if (!drafts.length) { this.message("No saved drafts."); return; }
      const id = await this.choose("Recover a saved draft", drafts.map(row => ({
        label: `${new Date(row.at).toISOString()} · ${row.text.slice(0, 100)}`, value: row.id,
      })));
      this.restoreDraft(id); this.change();
    });
  }

  /** The saved draft, or the one chosen by `id`, with the use case it was started from (ACC87 F2). */
  restoreDraft(id) {
    this.draft = id ? this.registry.selectDraft(id) : this.registry.state().draft;
    this.workflow = this.registry.state().workflow;
  }

  /** A draft the product wrote, not the person: in the prompt, and its URLs marked as placed. */
  draftPlaced(text) {
    if (!this.placed.includes(text)) this.placed.push(text);
    this.setDraft(text);
  }

  setDraft(text) {
    this.draft = text;
    clearTimeout(this.draftTimer);
    if (this.registry) this.draftTimer = setTimeout(() => {
      try { this.registry.saveDraft(this.draft, this.workflow); } catch (error) { this.report(error); }
    }, 200);
    this.change();
  }

  async ensureProject(consent = undefined) {
    if (!this.account) throw new CliError("login_required", "Sign in with /login; your draft is kept");
    if (this.project) return this.project;
    if (this.registry.binding()) throw new CliError("binding_unavailable", "Resolve the existing binding with /project or /unlink");
    if (this.registry.broadRoot() && !this.registry.state().pendingCreate) {
      const answer = await this.choose(`Starting here links this ${this.registry.broadRoot()} and its descendants. Type ${this.cwd} to confirm, or leave blank to cancel.`, [], { typed: true });
      if (answer !== this.cwd) throw new CliError("binding_cancelled", "Broad directory binding was not confirmed");
    }
    let workspace = this.account.workspaces[0]?.id;
    if (!workspace) throw new CliError("workspace_unavailable", "Create a Workspace in the web app first");
    if (this.account.workspaces.length > 1 && !this.registry.state().pendingCreate) {
      workspace = await this.choose("Choose the Workspace for this Project", this.account.workspaces.map(row => ({ label: row.name, value: row.id })));
    }
    const pending = this.registry.reserveCreation(this.projectName ?? basename(this.cwd), workspace);
    const project = pending.projectId ? await this.client.projectGet(pending.projectId)
      : await this.client.projectCreate(pending.name, pending.workspaceId, undefined, pending.key);
    if (!pending.projectId) await withAdmissionLock(() => {
      if(consent)checkConsent(this.localPin(),consent.epoch,this.env);
      this.registry.completeCreation(pending.key, project.id);
      if(consent)consent.epoch=prepareConsent(this.localPin(),this.env);
    },this.env);
    this.project = project; this.binding = this.registry.binding(); this.provenance = "binding";
    return project;
  }

  async submit(text = this.draft) {
    if (this.busy) throw new CliError("session_busy", "The current submission is still being reconciled");
    if (!text.trim()) return;
    if (this.offline || !this.account) {
      this.setDraft(text);
      const action = await this.choose("Sign in to send this ask. Your draft will not be sent automatically.", [
        { label: "Continue in browser", value: "login" }, { label: "Keep drafting offline", value: "offline" },
      ]);
      if (action === "login") await this.initialize({ login: true }); else this.workOffline();
      return;
    }
    if (this.run?.open) {
      // v8.1 row 1i slice 3: a person typing here adds the text to the running turn when the runner takes messages for
      // it (its own turn, RUNNER_STEER on); otherwise, one turn at a time: the draft waits for the turn to end.
      this.setDraft(text);
      if (this.answers && !this.prompt) {
        try {
          await this.client.runMessage(this.run.run_id, text.trim());
          this.setDraft(""); this.status = "Message sent — waiting for the agent to reach it"; this.change();
          return;
        } catch (error) {
          const kept = { steer_limit: "The Run has not reached your last message yet — draft kept; send it once it has",
            question_open: "The Run is waiting for your answer to its question — answer it first; draft kept" }[error.code];
          if (kept) { this.status = kept; this.change(); return; }
          if (!["run_not_steerable", "run_not_yours"].includes(error.code)) throw error;
        }
      }
      this.status = "This Run is still working — draft kept; send it when the Run ends"; this.change();
      return;
    }
    this.setDraft(text);
    const blank = this.blanks?.find(known => text.includes(known));
    if (blank) { this.status = `Replace ${blank} with your own value, then send`; this.change(); return; }   // the server refuses it too, later
    this.registry?.saveDraft(text, this.workflow);
    const draftRef = structuredClone(this.registry?.draftRef ?? null);
    this.busy = true; this.status = "Submitting"; this.change();
    try {
      if (this.registry?.state().pendingRun) throw new CliError("submission_pending", "Use /resume to resolve the interrupted submission; your new draft is kept");
      if (this.project?.role === 'VIEWER') throw new CliError('role_forbidden', 'Editor access is required to ask Vecteur');
      if (await this.offerAttachments(text) === false) { this.status = 'Draft kept — named files not offered'; return; }
      const consentAccount=this.account.id;
      const destination = { origin: this.origin, id: this.project?.id, name: this.project?.name ?? this.projectName ?? basename(this.cwd) };
      let consent = false;
      if (this.attachments.length) {
        const grant = this.project && currentGrant(this.localPin(), this.env);
        if (!grant) {
          const epoch=await withLocalLock(()=>prepareConsent(this.localPin(),this.env),this.env);
          if(await this.confirmFiles(destination))consent={epoch};
          if (!consent) { this.status = 'Draft kept — files not uploaded'; return; }
        }
      }
      const project = await this.ensureProject(consent || undefined);
      if (project.role === "VIEWER") throw new CliError("role_forbidden", "Editor access is required to ask Vecteur");
      if (this.attachments.length && consent && (destination.origin !== this.origin || (destination.id ? destination.id !== project.id : destination.name !== project.name))) {
        if (!await this.confirmFiles({ origin: this.origin, id: project.id, name: project.name })) return;
      }
      await withAdmissionLock(async () => {
        const newest = await this.client.projectNewestRun(project.id);
        const checkDestination=()=>{
          if(this.project?.id!==project.id || this.origin!==destination.origin || this.account?.id!==consentAccount) throw new CliError('grant_changed','Upload destination changed; draft kept');
        };
        checkDestination();
        if (newest && !newest.terminal) {
          this.run = { ...newest, open: true };
          throw new CliError("run_busy", "Another terminal has an open Run. Following it; your draft is kept.");
        }
        const selections = [];
        let grant;
        if (this.attachments.length) {
          grant = currentGrant(this.localPin(), this.env);
          if (!grant) { if (!consent) throw new CliError('grant_changed', 'Permission changed; confirm files again'); grant = createGrant(this.localPin(), this.env, consent.epoch); }
        }
        const named = this.attachments.map(item => ({ item, sourceName: attachmentName(item.rel) }));
        for (const { item, sourceName } of named) {
          checkDestination();
          pinCheck(grant, this.localPin(), this.env);
          if (item.generation !== undefined && item.generation !== grant.generation) throw new CliError('grant_changed', 'Selection withdrawn; select it again');
          const file = readConfined(grant, item.rel, this.env, { selected: item });
          pinCheck(grant, this.localPin(), this.env);
          this.message(`Upload ${file.rel} (${file.size} B) to ${project.name} on ${this.origin}`);
          item.source = await this.client.inputAdd(project.id, file.bytes, file.media, { sourceName });
          checkDestination();
          recordUpload(grant, file, item.source, this.env);
          const offer = item.source.offer ?? await this.client.inputOffer(project.id, item.source);
          if (!offer.extracts.length) throw new CliError("extraction_unavailable", "This file has no selectable extracts");
          selections.push({ source_handle: { cas_ref: item.source.cas_ref, acquisition_ref: item.source.acquisition_ref },
            offer_id: offer.id, selected_extract_ids: offer.extracts.map(extract => extract.id).sort(), method: "exact-extract" });
        }
        selections.sort((a, b) => a.source_handle.cas_ref.localeCompare(b.source_handle.cas_ref)
          || a.source_handle.acquisition_ref.localeCompare(b.source_handle.acquisition_ref));
        const body = { ask: text, attachments: selections.map(item => item.source_handle),
          parent_state_hash: newest?.state_hash ?? null, ui_context: { layout: 'folder' },
          ...(selections.length ? { selections } : {}), ...(this.model ? { model_choice: this.model } : {}), ...(this.depth ? { depth: this.depth } : {}),
          ...(this.workflow ? { workflow: this.workflow } : {}),
          ...(placedUrls(this.placed, text).length ? { placed: placedUrls(this.placed, text) } : {}),
          ...(this.answers ? { interactive: true } : {}) };   // v8.1 row 1i: a person here answers the turn's questions (pipes, print mode and MCP never)
        return this.admitPendingLocked(this.registry.reserveRun(project.id, body, draftRef));
      }, this.env);
      void this.follow().catch(error => this.report(error));
    } catch(error) {
      if(['state_busy','state_fork'].includes(error.code)) await this.loadNewest();
      else if(error.code==='run_busy' && this.run?.open) void this.follow().catch(error=>this.report(error));
      throw error;
    } finally { this.busy = false; this.change(); }
  }

  async admitPending(pending) {
    try { await withAdmissionLock(() => this.admitPendingLocked(pending), this.env); }
    catch(error) { if(['state_busy','state_fork'].includes(error.code)) await this.loadNewest(); throw error; }
    void this.follow().catch(error=>this.report(error));
  }

  async admitPendingLocked(pending) {
    if (this.project?.id !== pending.projectId) {
      const project = await this.client.projectGet(pending.projectId);
      this.followController?.abort(); this.generation++; this.run = null; this.project = project; this.change();
    }
    let ack;
    try { ack = await this.client.runAdmit(pending.projectId, pending.body, pending.key); }
    catch (error) {
      const worded = OWNER_WORDED.includes(error.code);
      if (["state_busy", "state_fork"].includes(error.code) || error.admission === "refused" || worded) {
        this.registry.rejectRunAdmission(pending.key);
      }
      if (["state_busy", "state_fork"].includes(error.code)) {
        throw new CliError(error.code, "Submission refused; draft kept. Review the latest Run and explicitly send again.");
      }
      // A read-only (v5) Project or a retired door: the owner's own sentence, nothing admitted, draft kept.
      if (worded) throw new CliError(error.code, `${error.message} Nothing was admitted; draft kept.`);
      // The owner marked this key as never admittable (nothing dispatched): release only this
      // reservation and keep the draft. Any other failure stays pending for /resume.
      if (error.admission === "refused") throw new CliError(error.code, "Submission refused before it ran; draft kept. Fix it and send again.");
      throw error;
    }
    this.registry.finishRunAdmission(pending.key);
    if (this.draft === pending.body.ask) { clearTimeout(this.draftTimer); this.draft = ""; }
    this.attachments = []; this.workflow = null; this.placed = [];
    this.message(pending.body.ask, "user");
    this.run = { ...ack, ask: pending.body.ask, ...(pending.body.depth ? { depth: pending.body.depth } : {}), events: [], terminal: "", open: true };
    this.status = "Running"; this.change();
  }

  async resume() {
    if (this.offline) { this.offline = false; return this.initialize(); }
    if (this.busy) throw new CliError("session_busy", "This submission is already being reconciled");
    if (!this.account || !this.registry) return this.initialize();
    await withAdmissionLock(() => reconcileAdmissions(this.client, this.origin, this.env), this.env);
    const state = this.registry.state();
    if (state.pendingRun) {
      this.busy = true; this.change();
      try { return await this.admitPending(state.pendingRun); }
      finally { this.busy = false; this.change(); }
    }
    if (state.pendingCreate) return this.submit();
    if (this.run?.open) { void this.follow().catch(error => this.report(error)); return; }
    return this.initialize();
  }

  async follow() {
    this.followController?.abort();
    const controller = new AbortController(); this.followController = controller;
    const run = this.run; const generation = ++this.generation;
    const projectId = this.project.id;
    let attempts = 0;
    try {
      while (!this.closed && generation === this.generation && run?.open) {
        try {
          const direct = await this.client.runEvents(run.run_id, event => {
            if (generation !== this.generation) return;
            run.events.push(event); this.status = "Running"; this.change();
            this.question(run, event);
          }, controller.signal, [...run.events]);
          if (generation !== this.generation) return;
          this.run = { ...direct, accepted_at: run.accepted_at, ask: run.ask, ...(run.depth ? { depth: run.depth } : {}), ...(run.review ? { review: true } : {}), open: !direct.terminal };
          this.status = direct.terminal === "budget" ? "Paused at a limit" : direct.terminal;
          const announced = await this.announceRun();
          if (generation !== this.generation) return;
          await this.announceFooter(projectId);
          if (generation === this.generation) await this.afterRun(this.run);
          if (announced && generation === this.generation) this.offerDeep();
          this.change(); await this.offerSaves().catch(error=>this.report(error)); return;
        } catch (error) {
          if (controller.signal.aborted || this.closed || generation !== this.generation) return;
          if (AUTH_ERRORS.has(error.code)) { this.report(error); return; }
          if (!TRANSIENT.has(error.code) || ++attempts > 5) throw error;
          this.status = "Connection lost — reconnecting to the same Run"; this.change();
          await delay(Math.min(500 * 2 ** attempts, 8_000), controller.signal);
        }
      }
    } finally { controller.abort(); }
  }

  /**
   * v8.1 row 1i: a question the running turn asks (a `tool_call` with `ask`) is put to this session as a prompt; a
   * stored result of that call (answered on the web first, or closed at its time) withdraws the prompt, so nothing is
   * asked twice. Numbers pick the offered choices, d (or nothing) leaves it to the agent, anything else is the answer in
   * the engineer's words, sent as the web sends them (frontend/src/run/asking.ts `replyOf`): each after its question, and
   * the sentence for those left, without which the runner refuses a card answered in part. The runner decides whether this member may answer (only the one who asked the Run).
   */
  question(run, event) {
    if (event.kind === "tool_result" && this.prompt?.call === event.payload?.call_id) { this.cancelPrompt(); return; }
    const ask = event.kind === "tool_call" ? event.payload?.ask : null;
    if (!ask || !Array.isArray(ask.questions) || run.events.some(known => known.kind === "tool_result" && known.payload?.call_id === event.payload.call_id)) return;
    if (this.prompt) { this.message("The agent asks a question; answer it on the web, or here once the current prompt is closed."); return; }
    void this.answerQuestion(run, event.payload.call_id, ask).catch(error => {
      if (error.code !== "action_cancelled") this.report(error);
    });
  }

  async answerQuestion(run, callId, ask) {
    const until = new Date(ask.until * 1000);
    const clock = `${String(until.getHours()).padStart(2, "0")}:${String(until.getMinutes()).padStart(2, "0")}`;
    const answers = {}; const typed = []; let left = 0;
    for (const item of ask.questions) {
      const options = item.options.map((option, at) => `${at + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`);
      const title = `${item.question}\n${options.join("\n")}\nEnter ${item.multiple ? "numbers separated by commas" : "a number"}, your own words, or d to decide for me. Waits until ${clock}.`;
      const reply = String(await this.choose(title, [], { typed: true, call: callId })).trim();
      if (!reply || reply.toLowerCase() === "d") {
        if (ask.questions.length === 1) return this.client.runAnswer(run.run_id, callId, { choice: "decline" });
        left += 1; continue;
      }
      const picked = reply.split(/[\s,]+/).map(Number);
      if (picked.every(at => Number.isInteger(at) && at >= 1 && at <= item.options.length) && new Set(picked).size === picked.length
          && (item.multiple || picked.length === 1)) {
        const labels = picked.map(at => item.options[at - 1].label);
        answers[item.question] = item.multiple ? labels : labels[0];
      } else typed.push([item.question, reply]);
    }
    const picks = Object.keys(answers).length;
    if (!picks && !typed.length) return this.client.runAnswer(run.run_id, callId, { choice: "decline" });
    const text = typed.length === 1 && !left && picks === ask.questions.length - 1 ? typed[0][1]
      : [...typed.map(([question, words]) => `"${question}": ${words}`), ...(left ? ["Decide the rest for me."] : [])].join("\n");
    return this.client.runAnswer(run.run_id, callId, { choice: "answer", ...(picks ? { answers } : {}), ...(text ? { text } : {}) });
  }

  attach(path) { return this.transition(() => this.selectAttachment(path)); }

  localPin() {
    return { origin: this.origin, accountId: this.account?.id, projectId: this.project?.id, role: this.project?.role,
      root: this.registry.folder, provenance: this.provenance ?? 'binding', binding: () => this.registry.binding(),
      credential: this.activeCredential ?? { kind: this.env.VECTEUR_TOKEN ? 'environment' : 'stored', token: this.env.VECTEUR_TOKEN ?? readCredentials(this.env)?.logins?.[this.origin]?.token } };
  }

  fileConsentText(destination) {
    const project = destination.id ? destination.name : `a new Project named ${destination.name}`;
    return `Allow Vecteur to read files you select in ${this.registry.folder.path} and save new files it makes there? Files you select upload with their cleaned base names to ${project} on ${destination.origin}. The names and opened content reach this Run's model provider route. Processing can take place outside this machine.`;
  }

  async confirmFiles(destination) {
    const files = this.attachments;
    return this.choose(`${this.fileConsentText(destination)}\nSend ${files.length} selected file${files.length===1?'':'s'}?\n${files.map(f=>`[x] ${f.rel} (${f.size} B)`).join('\n')}`, [
      { label: 'Yes, allow select and save-new', value: true }, { label: 'No, keep draft and selections', value: false },
    ], { liveTitle: `Send ${files.length} selected file${files.length===1?'':'s'}?` });
  }

  async selectAttachment(path) {
    if (this.project?.role === 'VIEWER') throw new CliError('role_forbidden', 'Editor access is required to select upload files');
    if (this.registry?.state().pendingRun) throw new CliError('submission_pending', 'Resolve the pending submission before changing its files');
    if (!this.registry) this.unsignedDraft();
    const rel = isAbsolute(path) ? relative(this.registry.folder.path, path) : path;
    const item = selectionMetadata(this.registry.folder, rel, this.env);
    if (this.attachments.some(f => f.rel === item.rel)) return;
    if (this.attachments.length >= 8 || this.attachments.reduce((sum, f) => sum + f.size, item.size) > 32 * 1024 * 1024) throw new CliError('attachments_full', 'Select at most 8 files and 32 MiB per turn');
    const grant = this.project && currentGrant(this.localPin(), this.env);
    this.attachments.push({ ...item, ...(grant ? { generation: grant.generation } : {}) });
    this.message(`Upload ${item.rel} (${item.size} B) to ${this.project?.name ?? 'a new Project'} on ${this.origin} · on send`);
    this.change();
  }

  async completeFiles(prefix) {
    if (!this.registry) this.unsignedDraft();
    return discover(this.registry.folder, this.env, prefix).map(f => f.rel);
  }

  async offerAttachments(text) {
    const mentions = [...text.matchAll(/(?:^|\s)@([^\s]+)/g)].map(m => m[1]);
    for (const rel of mentions) await this.selectAttachment(rel);
    const words = [...new Set(text.split(/\s+/).filter(w => w && !w.startsWith('@')))];
    if (!words.length) return;
    let files = [];
    try { files = discover(this.registry.folder, this.env); }
    catch (e) {
      this.message(`File offers were unavailable (${e.code ?? 'discovery_failed'}); continuing without filename offers.`);
    }
    const notices = new Set(), blocked = new Set();
    const notice = (name, code) => {
      if (!notices.has(name)) this.message(`${name}: not offered (${code})`);
      notices.add(name);
    };
    const selected = this.attachments.map(f => f.rel);
    for (const name of words) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name) || selected.includes(name.replace(/^\.\//,''))) continue;
      try {
        // Discovery intentionally hides excluded and non-regular entries. Check an
        // explicitly named path through the same metadata-only selection boundary.
        const file = selectionMetadata(this.registry.folder, name, this.env, { ifPresent: true });
        if (!files.some(f=>f.rel===file.rel)) files.push(file);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        if (!['excluded','path_excluded','outside_folder','symlink_refused','not_regular_file','hardlink_refused','attachment_invalid','ignore_policy_unknown'].includes(e.code)) throw e;
        notice(name, e.code === 'excluded' ? 'path_excluded' : e.code); blocked.add(name);
      }
    }
    let offers = 0;
    for (const name of words.filter(w=>!blocked.has(w))) {
      const matches = nameOffers(name, files, this.attachments.map(f=>f.rel))[0];
      if (!matches) continue;
      const grant = this.project && currentGrant(this.localPin(), this.env);
      const safe = [];
      for (const file of matches) {
        try {
          // Without a grant, offer metadata only. The common first-use card in
          // submit must be accepted before the selected content is read/scanned.
          if (grant) await withLocalLock(() => {
            pinCheck(grant, this.localPin(), this.env);
            // This preflight only decides the offer; upload rereads and rechecks
            // the selection under the same grant before any network egress.
            readConfined(grant, file.rel, this.env, { selected: file });
            pinCheck(grant, this.localPin(), this.env);
          }, this.env);
          safe.push(file);
        } catch (e) {
          if (!['secret_suspected','scan_unsupported','excluded','path_excluded','outside_folder','symlink_refused','not_regular_file','hardlink_refused','attachment_invalid','attachment_changed'].includes(e.code)) throw e;
          notice(matches.length === 1 ? name : file.rel, e.code === 'excluded' ? 'path_excluded' : e.code);
        }
      }
      if (!safe.length || offers >= 3) continue;
      offers++;
      if (safe.length === 1) {
        const file = safe[0];
        if (await this.choose(`Attach ./${file.rel} (${file.size} B)? [y/N]`, [{label:'Yes',value:true},{label:'No',value:false}])) await this.selectAttachment(file.rel);
      } else {
        const rel = await this.choose('Ambiguous filename — choose a file to attach', [...safe.map(f => ({label:`./${f.rel} (${f.size} B)`,value:f.rel})),{label:'Do not attach',value:null}]);
        if (rel) await this.selectAttachment(rel);
      }
    }
    if (notices.size) return this.choose('Send without these files?', [
      {label:'Yes, send without these files',value:true}, {label:'No, keep draft',value:false},
    ]);
  }

  async revokeFiles() {
    this.requireLogin();
    return withLocalLock(() => {
      endGrants({origin:this.origin,accountId:this.account.id,root:this.registry.folder.path},this.env);
      this.saveProposal = null;
      this.message('Local file permission revoked; pending selections need fresh consent.');
    }, this.env);
  }

  async scanLocalTargets() {
    try {
      qualify();
      return await withLocalLock(()=>{
        const pin = this.localPin(), grant = currentGrant(pin,this.env);
        if (!grant) return proposals(pin,this.env);
        pinCheck(grant,pin,this.env);
        const reports = observeTargets(grant,this.env,pin);
        for (const row of reports) this.message(`${terminalText(row.path)}: ${row.code}, local observation unavailable`);
        return proposals(grant,this.env);
      },this.env);
    } catch (error) {
      this.message(`${error.code}: local observation unavailable; cloud files remain available.`);
      return [];
    }
  }

  async confirmLocalRead(project, epoch) {
    const prepared = epoch ?? await withLocalLock(()=>prepareConsent(this.localPin(),this.env),this.env);
    const answer = (await this.choose(`${this.fileConsentText({origin:this.origin,id:project.id,name:project.name})}\nEnter yes to allow local reads · n no`, [], {typed:true})).trim().toLowerCase();
    if (!['','y','yes'].includes(answer)) return null;
    return withLocalLock(()=>{
      if (this.project!==project) throw new CliError('grant_changed','Diff destination changed');
      const grant=createGrant(this.localPin(),this.env,prepared);
      return pinCheck(grant,this.localPin(),this.env);
    },this.env);
  }

  async listFiles() {
    const rows = artifactRows(runView(this.run).artifacts);
    const saved = this.account && this.project ? await this.scanLocalTargets() : [];
    this.message([
      ...this.attachments.map(item=>`Pending: ${terminalText(item.rel)} (${item.size} bytes; not uploaded)`),
      ...rows.map(({artifact:a,number,sameBytesAs})=>`${number}. ${terminalText(a.path)} · ${a.kind} · /download ${number} · /files diff ${number}${sameBytesAs?` · same bytes as ${sameBytesAs}`:''} · /web`),
      ...saved.map((p,i)=>`${rows.length+i+1}. Proposal ${terminalText(p.path)} → ${terminalText(p.originalPath)} · /files diff ${rows.length+i+1}`),
    ].join('\n') || 'No selected files or artifacts.');
  }

  async fileDiff(number) {
    this.requireLogin();
    if (!this.project) throw new CliError('project_unavailable','Choose a Project first');
    const project=this.project, rows=artifactRows(runView(this.run).artifacts);
    const saved=await this.scanLocalTargets();
    const row=rows.find(r=>r.number===number), proposal=saved[number-rows.length-1];
    const a=row?.artifact ?? (proposal && {path:proposal.originalPath,cas_ref:proposal.cas_ref,kind:'code'});
    if (!a?.path) throw new CliError('artifact_unavailable','Choose a file number from /files');
    // Historical proposals retain their artifact kind in the scoped journal.
    const kind=row?.artifact.kind ?? proposal.kind;
    let grant=await withLocalLock(()=>{
      const live=currentGrant(this.localPin(),this.env);
      return live ? pinCheck(live,this.localPin(),this.env) : null;
    },this.env);
    grant ??= await this.confirmLocalRead(project);
    if (!grant) return;
    const bytes=await downloadLocalArtifact(sink=>this.client.artifactGet(a.cas_ref,project.id,sink),{...a,kind});
    const snapshot=await withLocalLock(()=>{
      if(this.project!==project)throw new CliError('grant_changed','Diff destination changed');
      return inspectTarget(grant,a.path,a.cas_ref.slice(7),this.env,this.localPin());
    },this.env);
    this.message(proposalReview(a.path,snapshot,bytes));
  }

  async offerSaves(number) {
    if (!this.account || !this.project || !this.run?.terminal || this.project.role === 'VIEWER') return;
    try { qualify(); } catch (e) { if (number) throw e; return; }
    const run = this.run, project = this.project;
    if ((await this.newestTurn(project.id))?.run_id !== run.run_id) return;
    if (this.project !== project || this.run !== run) throw new CliError('grant_changed','Save destination changed');
    const grant = currentGrant(this.localPin(), this.env);
    const provisional = grant ?? { ...this.localPin(), generation: null };
    const candidates = [], selected = new Set();
    const normalize = (row, snapshot) => {
      row.snapshot=snapshot;
      row.creates=snapshot.creates;
      row.proposalPath=snapshot.exists?proposalName(row.artifact.path,run.run_id,row.artifact.revision):null;
      row.eligible=snapshot.classification!=='already identical'
        && (snapshot.exists || !!number || !tombstoned(provisional,row.artifact.path,this.env));
      if(!row.eligible) {
        selected.delete(row);
        if(snapshot.classification==='already identical')this.message(`${terminalText(row.artifact.path)}: already identical`);
      }
      return row.eligible;
    };
    for (const row of artifactRows(runView(run).artifacts)) {
      const a = row.artifact;
      if (!a.path || number && row.number !== number) continue;
      try {
        const eligible=await withLocalLock(()=>normalize(row,grant
          ? inspectTarget(grant,a.path,a.cas_ref.slice(7),this.env,this.localPin())
          : observeTargetMetadata(provisional,a.path,this.env)),this.env);
        if(!eligible)continue;
        if (row.snapshot.exists) {
          row.bytes=await downloadLocalArtifact(sink=>this.client.artifactGet(a.cas_ref,project.id,sink),a);
          if(grant) await withLocalLock(()=>pinCheck(grant,this.localPin(),this.env),this.env);
        }
        candidates.push(row);
      } catch (e) { this.message(`${a.path}: ${e.code}, not written · /download ${row.number}`); }
    }
    const current = candidates; // runArtifacts already owns current-revision selection.
    if (!current.length) return;
    for (const row of [...current].sort((a,b) => a.artifact.path.length-b.artifact.path.length || a.artifact.path.localeCompare(b.artifact.path))) if (![...selected].some(r => r.artifact.cas_ref === row.artifact.cas_ref)) selected.add(row);
    const proposal = { runId: run.run_id, projectId:project.id, generation: grant?.generation ?? null, rows:current.map(row => ({ ...row, artifact:structuredClone(row.artifact) })) };
    this.saveProposal = proposal;
    const epoch = !grant ? await withLocalLock(()=>prepareConsent(this.localPin(),this.env),this.env) : null;
    const rowLabel=row=>{
      const a=row.artifact;
      return terminalText(`${selected.has(row)?'[x]':'[ ]'} ${a.path} (${a.bytes} B)${row.creates.length?` · creates ${row.creates.map(p=>p+'/').join(', ')}`:''}${row.proposalPath?` · ${row.snapshot.classification ?? 'comparison after local read consent'} · save beside it as ${row.proposalPath}`:''}`)
        +(row.snapshot.classification==='local changed'?`\nyou changed ${terminalText(a.path)} since Vecteur read it; your edit is kept`:row.snapshot.classification==='first sync'?'\nVecteur has no earlier version of this file from you':'');
    };
    let live=grant;
    while (true) {
      if(live) await withLocalLock(()=>pinCheck(live,this.localPin(),this.env),this.env);
      const paths = [...selected].map(row => row.artifact.path);
      if (!paths.length) break;
      const beside=[...selected].some(r=>r.proposalPath);
      const question=beside && selected.size===1 ? `${terminalText(paths[0])} exists here. Save Vecteur's version beside it as ${terminalText([...selected][0].proposalPath)}?` : `Save ${paths.length} new file${paths.length===1?'':'s'} to ${terminalText(this.cwd)}?`;
      const answer = (await this.choose(`${!live?this.fileConsentText({origin:this.origin,id:project.id,name:project.name})+'\n':''}${question} Enter yes · d ${beside?'diff':'show'} · n no\n${current.filter(r=>r.eligible && !r.written).map(rowLabel).join('\n')}`, [], {typed:true,liveTitle:`${beside&&selected.size===1?'Save beside':'Save '+paths.length}? Enter yes · d ${beside?'diff':'show'} · n no`})).trim().toLowerCase();
      if (answer === 'n' || answer === 'no') { this.saveProposal=null; return; }
      if (answer === 'd') {
        if(!live) {
          live=await this.confirmLocalRead(project,epoch);
          if(!live){this.saveProposal=null;return;}
          proposal.generation=live.generation;
        }
        await withLocalLock(()=>{
          for(const row of selected) {
            normalize(row,inspectTarget(live,row.artifact.path,row.artifact.cas_ref.slice(7),this.env,this.localPin()));
            if(row.bytes)this.message(proposalReview(row.artifact.path,row.snapshot,row.bytes));
          }
        },this.env);
        if(current.length===1 && beside)continue;
        const eligible=current.filter(r=>r.eligible && !r.written);
        if(!eligible.length)break;
        const choices = await this.choose('Every candidate (choose numbers separated by commas)', eligible.map(row=>({label:rowLabel(row),value:row})),{multiple:true});
        selected.clear(); for (const row of choices) if(eligible.includes(row))selected.add(row); continue;
      }
      if (!['','y','yes'].includes(answer)) { this.message('Enter yes, d or n.'); continue; }
      await withLocalLock(()=>{
      if(this.project!==project || this.run!==run)throw new CliError('grant_changed','Save proposal withdrawn');
      live=currentGrant(this.localPin(),this.env);
      if(proposal.generation===null){
        if(live)throw new CliError('grant_changed','Permission changed during confirmation; review again');
        live=createGrant(this.localPin(),this.env,epoch);proposal.generation=live.generation;
      }
    },this.env);
    if (!live || live.generation !== proposal.generation || this.project.id !== proposal.projectId) throw new CliError('grant_changed','Save proposal withdrawn; confirm again');
    if([...selected].some(row=>row.snapshot.exists && !row.snapshot.classification)) {
      await withLocalLock(()=>{
        for(const row of selected)normalize(row,inspectTarget(live,row.artifact.path,row.artifact.cas_ref.slice(7),this.env,this.localPin()));
      },this.env);
      continue;
    }
    for (const row of selected) {
      const artifact = proposal.rows.find(r => r.number===row.number).artifact;
      try {
        const writer=row.proposalPath?writeProposalConfined:writeNewConfined;
        const fetch=row.bytes?async sink=>{sink(row.bytes);return {bytes:row.bytes.length,content_type:ARTIFACT_MEDIA_TYPES[artifact.kind]};}:sink=>this.client.artifactGet(artifact.cas_ref,project.id,sink);
        const saved = await writer(live, artifact.path, fetch, { ...artifact, runId:proposal.runId }, {env:this.env,pin:()=>this.localPin(),head:id=>this.newestTurn(id),approval:{rel:artifact.path,exists:row.snapshot.exists,sha256:row.snapshot.sha256}});
        this.message(terminalText(`Saved ${relative(this.cwd,saved.path)} (${saved.bytes} B)`));
        if(row.proposalPath)this.message(terminalText(adoptionHint(relative(this.cwd,saved.path),artifact.path)));
        row.written=true;selected.delete(row);
      } catch(e) {
        if(e.code!=='target_changed')throw e;
        this.message(e.message);
        await withLocalLock(()=>normalize(row,inspectTarget(live,artifact.path,artifact.cas_ref.slice(7),this.env,this.localPin())),this.env);
        if(!row.eligible)continue;
        row.bytes ??= await downloadLocalArtifact(sink=>this.client.artifactGet(artifact.cas_ref,project.id,sink),artifact);
        await withLocalLock(()=>{
          normalize(row,inspectTarget(live,artifact.path,artifact.cas_ref.slice(7),this.env,this.localPin()));
          if(row.eligible)this.message(proposalReview(artifact.path,row.snapshot,row.bytes));
        },this.env);
        break;
      }
    }
    }
    this.saveProposal = null;
  }

  link(options = {}) { return this.transition(() => this.selectProject(options)); }

  async selectProject({ persist = true } = {}) {
    const state = this.registry.state();
    if (state.pendingCreate || state.pendingRun) throw new CliError("operation_unresolved", "Use /resume before changing Project; the pending request keeps its original Project");
    if (this.run?.open) throw new CliError("run_busy", "Detach or finish the current Run before changing Project");
    this.projects = await this.client.projectList();
    if (this.closed) return;
    if (!this.projects.length) throw new CliError("project_unavailable", "No Projects yet; send an ask to create one");
    const id = await this.choose("Choose an existing Project", this.projects.map(row => ({ label: `${row.name} (${row.role})`, value: row.id })));
    if (this.closed) return;
    const project = this.projects.find(row => row.id === id);
    await withAdmissionLock(async () => {
      if (this.project?.id !== id) endGrants({origin:this.origin,accountId:this.account.id,root:this.registry.folder.path},this.env);
      if (persist) {
        try { this.registry.bind(id); }
        catch (error) {
          if (!["home_binding_confirmation", "root_binding_confirmation"].includes(error.code)) throw error;
          const answer = await this.choose(error.message, [], { typed: true });
          if (answer !== this.cwd) throw new CliError("binding_cancelled", "Broad directory binding was not confirmed");
          this.registry.bind(id, { confirmBroad: true });
        }
      }
      this.followController?.abort(); this.generation++;
      this.binding = this.registry.binding(); this.provenance = persist ? "binding" : "explicit";
      this.attachments = []; this.project = project; this.run = null; this.status = "Ready"; this.change();
    }, this.env);
    await this.loadNewest();
  }

  /** A study or review record, read by its digest from the Project's store; small JSON, bounded. */
  async readRecord(projectId, casRef) {
    const chunks = []; let size = 0;
    await this.client.artifactGet(casRef, projectId, chunk => {
      size += chunk.byteLength;
      if (size > RECORD_MAX_BYTES) throw new CliError("record_too_large", "The record is larger than this terminal reads");
      chunks.push(chunk);
    });
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  /** The study record the Project's newest writer Run announced (a review Run announces none), from its history page. */
  async newestStudy(projectId, page) {
    for (const row of page.runs) {
      if (row.request.review) continue;
      const event = row.response.events.findLast(item => item.kind === "study");
      if (event) return this.readRecord(projectId, event.payload.cas_ref);
    }
    return null;
  }

  /** Whether a review Run of `page` is of the study's sheet (`sheet_of`), as the web's `reviewOf` reads it: its record
   * names that sheet's digest, or no record of it can be read and it sits after the sheet's turn. */
  async sheetReviewed(projectId, page, study) {
    for (const row of page.runs) {
      // A review that stopped (the 20-minute bound, a failure, a cancel) leaves the sheet unreviewed (ACC80B D2).
      if (!row.request.review || (row.response.terminal && row.response.terminal !== "completed")) continue;
      const event = row.response.events.findLast(item => item.kind === "review");
      const record = event ? await this.readRecord(projectId, event.payload.cas_ref).catch(() => null) : null;
      if (record ? record.sheet_sha256 === study.sheet_of.sha256 : reviewAt(study, page.runs, row.response.run_id) > study.sheet_of.turn) return true;
    }
    return false;
  }

  /** After a Run this terminal printed: a review Run's reading, per deciding number; after a completed writer Run whose
   * record names a readable sheet (whichever turn wrote it) that no review is of, one dim offer of /verify, once per
   * session. A failed read says so and fails nothing. */
  async afterRun(run) {
    const project = this.project;
    if (!run?.terminal || !project) return;
    const review = run.events.findLast(event => event.kind === "review");
    try {
      if (review || run.review) {
        if (!review) { this.message(VERIFY_WORDS.unread); return; }
        const page = await this.client.projectHistory(project.id, { limit: 25 });
        const study = await this.newestStudy(project.id, page);
        if (this.project !== project) return;
        // Every readable review of this very sheet, oldest first: a later one never silently replaces an earlier one.
        const reviews = [];
        for (const row of [...page.runs].reverse()) {
          const event = row.request.review && row.response.events.findLast(item => item.kind === "review");
          if (!event || !study?.sheet_of) continue;
          const record = await this.readRecord(project.id, event.payload.cas_ref);
          if (record?.sheet_sha256 === study.sheet_of.sha256 && record.findings)
            reviews.push({ at: reviewAt(study, page.runs, row.response.run_id), stopped: row.response.terminal !== "completed", set_aside: record.set_aside, findings: record.findings });
        }
        const own = await this.readRecord(project.id, review.payload.cas_ref);
        if (this.project !== project) return;
        if (!study?.sheet_of || own?.sheet_sha256 !== study.sheet_of.sha256 || !reviews.length) {
          this.message("This Verify read the study before it changed. What it found is beside each requirement with a confirmed limit: in the Study on the web, and in the pages `vecteur sync` writes.");
          return;
        }
        this.message(verifyLines(sheetOf(study), reviews));
        return;
      }
      if (run.terminal === "completed" && project.role !== "VIEWER") await this.offerChoices(run);
      if (this.verifyOffered || run.terminal !== "completed" || project.role === "VIEWER") return;
      const event = run.events.findLast(item => item.kind === "study");
      if (!event) return;
      const study = await this.readRecord(project.id, event.payload.cas_ref);
      if (this.project !== project || this.verifyOffered || !study?.sheet_of) return;       // whichever turn wrote it
      if ((await this.client.projectNewestRun(project.id))?.review) return;                  // a review started meanwhile
      const page = await this.client.projectHistory(project.id, { limit: 25 });
      if (this.project !== project || this.verifyOffered || await this.sheetReviewed(project.id, page, study)) return;
      this.verifyOffered = true;
      const carried = carriedSheetWords(study);
      this.message(carried ? `${VERIFY_WORDS.hint}. ${carried}` : VERIFY_WORDS.hint, "hint");
    } catch (error) {
      if (review) this.message("Verify's reading could not be read now; it is in the Study on the web, or run /verify again later.");
    }
  }

  /** After a completed writer answer: one dim offer of `/choices`, once per answer, only where the card can be read (the
   * account says the service has it on, the Organization is opened and the plan has it: `choices_card`; elsewhere no
   * read is made; and the answer is this engineer's own). One read, which spends nothing; any refusal paints nothing
   * (design TEAMSYNC/DESIGN.md C2: no offer, no plan sentence). */
  async offerChoices(run) {
    const project = this.project;
    if (this.account?.choices_card !== true || !run?.run_id || this.choicesOffered === run.run_id) return;
    try { await this.client.choices(project.id, run.run_id); }
    catch (error) { if (error.code !== "choices_unknown") return; }
    if (this.project !== project || this.choicesOffered === run.run_id) return;
    this.choicesOffered = run.run_id;
    this.message(CHOICES_WORDS.hint, "hint");
  }

  /** `/choices`: the choices card of the answer this terminal shows, started when there is none (the engineer typed it:
   * one card per answer, idempotent at the runner), read until it ends and printed as text; then one question puts a
   * follow-up drafted from one item in the prompt, only over an empty prompt. Nothing is sent: the engineer edits and
   * sends it. A refusal is one sentence; where the card is not offered at all it says so in one neutral line. */
  choicesCard({ poll = 2_000, tries = 45 } = {}) {
    return this.transition(async () => {
      this.requireLogin();
      const project = this.project, run = this.run;
      if (!project) throw new CliError("project_unavailable", "Choose a Project first with /project");
      if (!run?.run_id || run.review || run.terminal !== "completed") throw new CliError("choices_no_answer", "There is no finished answer here to read the choices of.");
      const said = error => {
        const sentence = choicesRefusal(error.code);
        if (sentence) { this.message(sentence); return true; }
        if (["choices_off", "choices_unavailable", "run_not_found", "route_not_found"].includes(error.code)) { this.message("There is no choices card for this answer."); return true; }
        return false;
      };
      const read = () => this.client.choices(project.id, run.run_id);
      let value;
      try { value = await read(); }
      catch (error) {
        if (error.code !== "choices_unknown") { if (said(error)) return; throw error; }
        try { await this.client.choices(project.id, run.run_id, { start: true }); }
        catch (startError) { if (said(startError)) return; throw startError; }
        value = { status: "running" };
      }
      if (value.status === "running") this.message(CHOICES_WORDS.running, "hint");
      for (let n = 0; value.status === "running" && n < tries; n++) {
        await new Promise(resolve => setTimeout(resolve, poll));
        if (this.project !== project || this.run !== run) return;
        value = await read();
      }
      if (this.project !== project || this.run !== run) return;
      if (value.status === "running") { this.message(CHOICES_WORDS.slow); return; }
      if (!value.record) { this.message(unmade(value)); return; }
      this.message(choicesLines(value.record));
      const items = value.record.choices;
      if (!items.length || project.role === "VIEWER") return;
      const pick = await this.choose(CHOICES_WORDS.pick, [
        ...items.map((item, index) => ({ label: `${index + 1}  ${String(item.choice).replace(/\s+/g, " ").trim()}`, value: String(index) })),
        { label: CHOICES_WORDS.noDraft, value: "none" },
      ]);
      if (pick === "none" || this.project !== project) return;
      if (this.draft.trim()) { this.message(CHOICES_WORDS.holds); return; }
      this.draftPlaced(draftOf(items[Number(pick)]));
      this.message(CHOICES_WORDS.drafted, "hint");
    });
  }

  /** `/verify`: the shipped independent review Run on the current Project's latest study, after its cost is confirmed.
   * The run is the web's (`review: true`, its own words, no depth, no case, no file); the runner refuses a study with
   * no readable sheet (409 `review_no_sheet`), and so does this command before asking. */
  verify() {
    return this.transition(async () => {
      this.requireLogin();
      const project = this.project;
      if (!project) throw new CliError("project_unavailable", "Choose a Project first with /project");
      if (project.role === "VIEWER") throw new CliError("role_forbidden", "Editor access is required to verify a study");
      if (this.run?.open) throw new CliError("run_busy", "Wait for the current Run to end, then /verify");
      if (this.registry.state().pendingRun) throw new CliError("submission_pending", "Use /resume to resolve the interrupted submission first");
      const page = await this.client.projectHistory(project.id, { limit: 25 });
      const study = await this.newestStudy(project.id, page);
      if (this.project !== project) return;
      if (!study?.sheet_of) throw new CliError("review_no_sheet", "There is no study sheet to recompute yet.");
      const carried = carriedSheetWords(study);
      const answer = await this.choose(`${VERIFY_WORDS.offer} ${carried ? `${carried} ` : ""}${reviewEstimate(page.runs)} Start it?`, [
        { label: "Start Verify", value: "start" }, { label: "Cancel — nothing is spent", value: "cancel" },
      ]);
      if (answer !== "start" || this.project !== project) { this.message("Verify not started; nothing was spent."); return; }
      await withAdmissionLock(async () => {
        const newest = await this.client.projectNewestRun(project.id);
        if (newest && !newest.terminal) throw new CliError("run_busy", "Another terminal has an open Run; /verify when it ends");
        const body = { ask: REVIEW_ASK, review: true, parent_state_hash: newest?.state_hash ?? null, ...(this.model ? { model_choice: this.model } : {}) };
        await this.admitPendingLocked(this.registry.reserveRun(project.id, body, null));
      }, this.env);
      this.run.review = true;
      void this.follow().catch(error => this.report(error));
    });
  }

  requireLogin() {
    if (this.offline) throw new CliError("offline", "Working offline; /resume reconnects. Your draft is kept.");
    if (!this.account) throw new CliError("login_required", "Use /login first; your draft and Run are kept");
  }

  async cancel() {
    this.requireLogin();
    if (!this.run?.open) throw new CliError("run_not_open", "There is no open Run to cancel");
    const run = this.run, client = this.client;
    await client.runCancel(run.run_id);
    if (this.run !== run || this.client !== client) return;
    this.status = "Cancellation requested — completed work stays"; this.change();
  }

  history(before) { return this.transition(() => this.selectHistory(before)); }

  async selectHistory(before) {
    if (!this.project) throw new CliError("project_unavailable", "Choose a Project with /project first");
    if (this.run?.open) throw new CliError("run_busy", "Finish the current Run before viewing older history; /web opens it separately");
    while (true) {
      const page = await this.client.projectHistory(this.project.id, { before });
      if (this.closed) return;
      if (!page.runs.length && !page.next_before) { this.message("No older Runs."); return; }
      const choices = page.runs.map(row => ({ label: `${row.response.terminal || "Running"} · ${row.request.ask.slice(0, 160)}`, value: row.response.run_id }));
      if (page.next_before) choices.push({ label: "Older Runs", value: "older" });
      choices.push({ label: "Back to composer", value: null });
      const id = await this.choose("Project history", choices);
      if (this.closed) return;
      if (id === "older") { before = page.next_before; continue; }
      if (!id) return;
      const selected = page.runs.find(row => row.response.run_id === id);
      this.followController?.abort(); this.generation++;
      this.run = { ...selected.response, accepted_at: selected.accepted_at, open: !selected.response.terminal };
      this.message(selected.request.ask, "user");
      if (this.run.open) void this.follow().catch(error => this.report(error));
      else { this.message(humanRun(this.run), "answer", { runId: this.run.run_id, sections: runSections(this.run) }); await this.announceFooter(this.project.id); }
      this.status = "Viewing history — next send continues the current Project head"; this.change();
      return;
    }
  }

  modelChoice() { return this.transition(() => this.selectModel()); }

  async selectModel() {
    this.model = await this.choose("Model for the next Run (Vecteur billing)", MODEL_CHOICES.filter(row => !row.hidden).map(row => ({
      label: row.route_id === "auto" ? "Auto — Vecteur selects the model" : `${row.label} · ${row.level}`,
      value: row.route_id === "auto" ? null : row.route_id })));
    this.change();
  }

  modeDetails() {
    return `Execution: Vecteur cloud\nPayer: Project organization ${this.account?.org_id ?? "(sign in first)"}\nNext model: ${this.view().model}\nDeep engineering: ${this.depth === "deep" ? "on" : "off (quick; /deep turns it on)"}\nLast Run model: ${this.run?.requested_route_id || "not known"}`;
  }

  /** Deep engineering per ask (D-342): off (quick) until /deep turns it on for the next asks; /deep again turns it off.
   *  The server refuses deep on Free (deep_unentitled) with the upgrade it names. */
  toggleDeep() {
    this.depth = this.depth === "deep" ? "quick" : "deep";
    const reason = this.deepCapability()?.reason;
    this.message(this.depth === "quick" ? "Deep engineering off: your next asks are quick."
      : `Deep engineering on for your next asks, until /deep again.${reason ? ` ${reason}` : ""}`);
  }

  statusDetails() {
    return `Vecteur · ${this.offline ? "Offline" : this.account ? "Signed in" : "Not signed in"}\nOrigin: ${this.origin}\nAccount: ${this.account?.email ?? "Unavailable"}\nProject: ${this.view().projectLabel}\nFolder: ${this.cwd}\nBinding: ${this.binding?.folder?.path ?? "None"}\nRole: ${this.project?.role ?? "No Project"}\n${this.modeDetails()}\n${this.status}${this.run ? `\n${this.view().run.elapsed}` : ""}`;
  }

  async logout() {
    return this.transition(async () => {
      this.requireLogin();
      const yes = await this.choose("Sign out here? Saved drafts stay with this account; a cloud Run keeps running.", [
        { label: "Keep working", value: false }, { label: "Sign out", value: true },
      ]);
      if (!yes) return;
      const client = this.client;
      await client.credentialSelfRevoke();
      if (client !== this.client || this.closed) return;
      clearTimeout(this.draftTimer); this.registry?.saveDraft(this.draft, this.workflow);
      await withAdmissionLock(() => {
        if (!this.env.VECTEUR_TOKEN) clearCredentials(this.env, this.origin);
        else endGrants({origin:this.origin,accountId:this.account.id},this.env);
      },this.env);
      this.signedOut = true;
      this.env = { ...this.env }; delete this.env.VECTEUR_TOKEN;
      this.followController?.abort(); this.generation++; this.account = null; this.project = null;
      this.binding = null; this.run = null; this.registry = null; this.draft = ""; this.attachments = [];
      this.workOffline();
    });
  }

  async download(index, output) {
    this.requireLogin();
    const item = runView(this.run).artifacts[index - 1];
    if (!item) throw new CliError("artifact_unavailable", "Choose an artifact number from /files");
    const result = await downloadArtifact(this.client, item.cas_ref, this.project.id, output ? resolve(this.cwd, output) : undefined);
    this.message(`Downloaded ${result.bytes} verified bytes to ${result.path}`);
  }

  async exportRun(output) {
    this.requireLogin();
    if (!this.run || this.run.open) throw new CliError("run_unavailable", "Export needs a completed Run");
    const result = await exportRun(this.client, this.run, this.project.id,
      resolve(this.cwd, output ?? `vecteur-run-${this.run.run_id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12)}`));
    this.message(`Exported ${result.files.length} files to ${result.directory}\n${result.files.map(file => `${basename(file.path)} · ${file.bytes} bytes${file.cas_ref ? " · verified" : ""}`).join("\n")}`);
  }

  async copy(output) {
    const answer = runView(this.run).answer;
    if (!answer) throw new CliError("answer_unavailable", "No completed answer to copy");
    if (!output) { this.emit("copy", answer); return; }
    await writeFile(resolve(this.cwd, output), answer, { flag: "wx", mode: 0o600 });
    this.message(`Saved exact answer bytes to ${output}`);
  }

  close() {
    if (this.closed) return;
    try {
      if (!this.registry && this.draft) this.unsignedDraft({ restore: false });
      if (this.registry) this.registry.saveDraft(this.draft, this.workflow);
    }
    catch (error) { this.message(`Draft could not be saved: ${error.code ?? "store_error"}`, "error"); }
    this.closed = true; this.generation++; this.cancelLogin(); this.lifecycle.abort(); this.followController?.abort(); clearTimeout(this.draftTimer);
    this.rejectPrompt?.(new CliError("session_closed", "Session closed")); this.prompt = null;
    this.emit("close");
  }
}
