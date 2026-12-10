import { withAdmissionLock, admissionIntent, admissionResolved, unresolvedAdmissions, selectInvocationFiles } from "./localfiles.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  ARTIFACT_MEDIA_TYPES, OWNER_CONTRACT_IDENTITY, RECOVERY_ACTIONS, STORED_WIRE_VERSIONS, STORED_WIRE_VERSION_HEADER,
  WIRE_READER_HEADER, WIRE_READER_VERSION, validateAccount, validateCliRelease, validateCustomerCostProjection,
  validateDeviceAuthorization, validateLimitDenial, validatePatCreated, validateProject, validateQuotaDenial,
  validateRunAck, validateRunStopOffer, validateSource, validateSourceOffer, validateStorageDenial, validateStorageUsage,
} from "./contract.js";
import { FIRST_EVENT_SEQ, isStateHash, validateEvent, validateRun } from "./wire.js";
import { credentialsPath, readCredentials } from "./credentials.js";
import { readStore, writeStore } from "./store.js";
import { CliError } from "./errors.js";
import { canonicalJson } from "./format.js";

// Re-exported so every existing importer keeps its one import site; `errors.js` owns the type.
export { CliError, isStateHash, validateEvent };

/** The runner's take-away bound (runner/takeaway.py BYTES_MAX) plus its own members and tar headers. */
const TAKEAWAY_MAX_BYTES = 136 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_ORIGIN = "https://vecteur.space";
const TOKEN_PATTERN = /vct_[A-Za-z0-9_-]{20,}/g;
const TOKEN_SHAPE = /^vct_[A-Za-z0-9_-]{43}$/;
const RELEASE_TIMEOUT = Symbol("release-timeout");
const RESPONSE_ACTIVITY = Symbol("response-activity");
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_EVENTS = 10_000;
/** Refusals that are final for a submission (nothing was admitted, nothing will be) and carry the owner's sentence. */
export const OWNER_WORDED = Object.freeze(["not_supported", "project_read_only"]);
const CAS_REF_SHAPE = /^sha256:([0-9a-f]{64})$/;
/** The choices card's record schemas this CLI reads (runner/choices.schema.json): v2 adds `set_aside.markup` (T4) and
 * the item kind "other". */
const CHOICES_SCHEMAS = Object.freeze(["vecteur.choices.v1", "vecteur.choices.v2"]);

export const isRequestKey = value => typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);

/**
 * A failure after the acknowledgement names the admitted Run, which may still be running:
 * retrying the submit would now continue its head and admit a second, billable turn.
 */
export function admittedFailure(error, runId) {
  if (!(error instanceof CliError)) return error;
  if (error.code === "pat_expired") {
    return new CliError("pat_expired",
      `credential expired after Run ${runId} was admitted; next: vecteur login; then: vecteur run get ${runId}`, { run_id: runId });
  }
  return new CliError(error.code,
    `Run ${runId} was admitted and may still be running; next: vecteur run get ${runId}`, { run_id: runId });
}

export function redact(value) {
  return String(value).replace(TOKEN_PATTERN, "[REDACTED]");
}

function refuseSecretValue(value) {
  if (/vct_[A-Za-z0-9_-]{20,}/.test(JSON.stringify(value))) {
    throw new CliError("secret_response_refused", "Public API response contains credential-shaped data");
  }
  return value;
}

function canonicalOrigin(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError("origin_invalid", "origin must be an absolute public origin");
  }
  const lexicalLoopback = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(raw);
  if ((url.protocol !== "https:" && !lexicalLoopback) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new CliError("origin_invalid", "origin must be HTTPS or an exact loopback HTTP origin");
  }
  return url.origin;
}

function originKey(raw) {
  const stripped = String(raw).replace(/\/+$/, "");
  try { return new URL(stripped).origin; } catch { return stripped; }
}

/**
 * Where a run gets its origin and its token, in one place.
 *
 * Origin precedence is `--origin` > `VECTEUR_BASE_URL` > the store's current origin. The
 * environment token still wins, because that is how CI and a container pass a credential
 * and neither should have to write a file to do it. `VECTEUR_TOKEN` is the CI path and is
 * never written or cleared by login or logout.
 *
 * A stored login does not lend its token to a different origin named by `--origin` or
 * `VECTEUR_BASE_URL`: a token minted for one deployment silently pointed at another is a
 * credential leak with a good explanation.
 */
/**
 * The one origin rule: `--origin` > `VECTEUR_BASE_URL` > the store's current origin > the
 * public product. `login` resolved it separately and reached a different answer on an empty
 * machine — it fell back to the product, `configuration` fell back to the empty string — which
 * is what two owners of one rule always eventually do.
 */
export function resolveOrigin(env = process.env, stored = undefined, originFlag = undefined) {
  const saved = stored === undefined && !env.VECTEUR_TOKEN ? readCredentials(env) : stored;
  return canonicalOrigin(
    originFlag ?? env.VECTEUR_BASE_URL ?? saved?.current ?? DEFAULT_ORIGIN);
}

/** The one timeout rule, so a bound the client enforces is not re-stated by its caller. */
export function requestTimeout(env = process.env) {
  const timeout = Number(env.VECTEUR_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 120_000) {
    throw new CliError("timeout_invalid", "VECTEUR_TIMEOUT_MS must be 100 to 120000");
  }
  return timeout;
}

/** The one token-shape rule, so `login` and `configuration` cannot disagree about a credential. */
export function isTokenShaped(value) {
  return TOKEN_SHAPE.test(value);
}

export function configuration(env = process.env, stored = undefined, originFlag = undefined) {
  // THE CI PATH DOES NOT READ THE STORE. `VECTEUR_TOKEN` is how a container and a CI job hand
  // over a credential, and neither has a store; reading one anyway meant an unreadable file on
  // the machine broke a run that never needed it — `credentials_unreadable` for a credential
  // the environment had already supplied.
  const saved = env.VECTEUR_TOKEN
    ? null
    : (stored === undefined ? readCredentials(env) : stored);
  const named = originFlag ?? env.VECTEUR_BASE_URL;

  // A STORED TOKEN GOES TO THE ORIGIN IT WAS STORED FOR, AND NOWHERE ELSE.
  if (!env.VECTEUR_TOKEN && saved && named && !Object.hasOwn(saved.logins, originKey(named))) {
    throw new CliError("origin_mismatch",
      `the stored login is for ${saved.current} and ${originFlag !== undefined ? "--origin" : "VECTEUR_BASE_URL"} names `
      + `${named} — set VECTEUR_TOKEN for that origin, or log in to it`);
  }

  const origin = resolveOrigin(env, saved, originFlag);
  const token = env.VECTEUR_TOKEN ?? saved?.logins?.[originKey(origin)]?.token ?? "";

  if (!isTokenShaped(token)) {
    throw new CliError("token_invalid", saved
      ? "the stored login does not hold one personal access token — run `vecteur login` again"
      : "no login found: run `vecteur login`, or set VECTEUR_TOKEN");
  }
  return { origin, token, timeout: requestTimeout(env),
    projectId: saved?.logins?.[originKey(origin)]?.project_id };
}

export function shouldOpenBrowser(noBrowser, env = process.env) {
  if (noBrowser) return false;
  if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return true;
}

export function delay(ms, signal = undefined) {
  return new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener("abort", cancel); resolve(); };
    const timer = setTimeout(finish, ms);
    const cancel = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel);
      reject(new CliError("request_cancelled", "Waiting was cancelled")); };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

export async function waitForDeviceAuthorization(client, grant, { sleep = delay, now = Date.now, signal } = {}) {
  if (!validateDeviceAuthorization(grant)) {
    throw new CliError("device_authorization_invalid", "Server returned malformed owner data");
  }
  const intervalMs = grant.interval * 1000;
  while (true) {
    if (now() >= grant.expires_at * 1000) {
      throw new CliError("device_expired", "This code has expired");
    }
    try {
      const polled = await client.devicePoll(grant.device_code, signal);
      if (validatePatCreated(polled)) return polled;
      if (polled && polled.status === "authorization_pending") {
        await sleep(intervalMs, signal);
        continue;
      }
      throw new CliError("device_poll_invalid", "Server returned malformed owner data");
    } catch (error) {
      if (error instanceof CliError && error.code === "device_slow_down") {
        await sleep(intervalMs, signal);
        continue;
      }
      throw error;
    }
  }
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\n") === [...keys].sort().join("\n");
}

/**
 * The material a submit selects: the composer's exact shape (one exact-extract selection per
 * attached source, both lists in source order). Absent keeps the Project's carried sources.
 */
export function submissionMaterial(selections) {
  if (selections === undefined) return { attachments: [] };
  const key = (s) => `${s.source_handle.cas_ref}\n${s.source_handle.acquisition_ref}`;
  if (!Array.isArray(selections) || selections.length === 0 || !selections.every(s =>
    exactKeys(s, ["source_handle", "offer_id", "selected_extract_ids", "method"])
    && exactKeys(s.source_handle, ["cas_ref", "acquisition_ref"])
    && /^sha256:[0-9a-f]{64}$/.test(s.source_handle.cas_ref) && typeof s.source_handle.acquisition_ref === "string"
    && s.source_handle.acquisition_ref.length > 0 && typeof s.offer_id === "string" && s.offer_id.length > 0
    && Array.isArray(s.selected_extract_ids) && s.selected_extract_ids.length > 0
    && s.selected_extract_ids.every(id => typeof id === "string" && id.length > 0)
    && new Set(s.selected_extract_ids).size === s.selected_extract_ids.length
    && s.method === "exact-extract") || new Set(selections.map(key)).size !== selections.length) {
    throw new CliError("selection_invalid",
      "Each selection is {source_handle, offer_id, selected_extract_ids, method: exact-extract}, one per source");
  }
  const sorted = [...selections].sort((a, b) => key(a).localeCompare(key(b))).map(s => ({
    source_handle: { cas_ref: s.source_handle.cas_ref, acquisition_ref: s.source_handle.acquisition_ref },
    offer_id: s.offer_id, selected_extract_ids: [...s.selected_extract_ids].sort(), method: s.method,
  }));
  return { attachments: sorted.map(s => ({ ...s.source_handle })), selections: sorted };
}

export async function parseSse(response, runId, onEvent = null, startSeq = FIRST_EVENT_SEQ) {
  if (!Number.isSafeInteger(startSeq) || startSeq < FIRST_EVENT_SEQ || startSeq >= FIRST_EVENT_SEQ + MAX_EVENTS) {
    throw new CliError("cursor_invalid", "Event cursor is outside the supported history bound");
  }
  if (!response.body) throw new CliError("sse_invalid", "Event response has no body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let total = 0;
  const events = [];
  let terminalSeen = false;
  const reader = response.body.getReader();
  const signal = response["vecteurAbortSignal"];
  try {
    while (true) {
      let result;
      if (signal) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        let rejectAbort;
        const aborted = new Promise((_, reject) => {
          rejectAbort = () => reject(new DOMException("Aborted", "AbortError"));
          signal.addEventListener("abort", rejectAbort, { once: true });
        });
        try { result = await Promise.race([reader.read(), aborted]); }
        finally { signal.removeEventListener("abort", rejectAbort); }
      } else result = await reader.read();
      if (result.done) break;
      const chunk = result.value;
      response[RESPONSE_ACTIVITY]?.();
      total += chunk.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new CliError("response_too_large", "Event response exceeds limit");
      try { buffer += decoder.decode(chunk, { stream: true }); }
      catch { throw new CliError("sse_invalid", "Event stream is not UTF-8"); }
      buffer = buffer.replace(/\r\n/g, "\n");
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary).replace(/\r/g, "");
        if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES) {
          throw new CliError("sse_invalid", "SSE frame exceeds limit");
        }
        buffer = buffer.slice(boundary + 2);
        if (!frame || frame.startsWith(":")) continue;
        if (terminalSeen) throw new CliError("terminal_invalid", "Event stream contains data after terminal");
        const lines = frame.split("\n");
        if (lines.length !== 3 || !lines[0].startsWith("id:") ||
            !lines[1].startsWith("event:") || !lines[2].startsWith("data:")) {
          throw new CliError("sse_invalid", "Event stream contains malformed framing");
        }
        const id = lines[0].slice(3).trim();
        const kind = lines[1].slice(6).trim();
        let value;
        try { value = JSON.parse(lines[2].slice(5).trimStart()); }
        catch { throw new CliError("event_invalid", "Event stream contains malformed JSON"); }
        if (id !== String(startSeq + events.length) || kind !== value.kind) {
          throw new CliError("sse_invalid", "SSE metadata disagrees with event data");
        }
        events.push(validateEvent(refuseSecretValue(value), runId, startSeq + events.length));
        await onEvent?.(events.at(-1));
        if (events.length + startSeq - FIRST_EVENT_SEQ > MAX_EVENTS) throw new CliError("response_too_large", "Event count exceeds limit");
        terminalSeen = events.at(-1).kind === "terminal";
      }
      if (Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES) {
        throw new CliError("sse_invalid", "SSE partial frame exceeds limit");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) throw new CliError("sse_invalid", "Event stream ended with a partial frame");
    return events;
  } finally {
    try { await reader.cancel(); } catch { /* Preserve the read/validation error from an errored stream. */ }
    finally { reader.releaseLock(); }
  }
}

/** A history row as the newest-run overlay: the record, its acceptance time, its ask, `review` when it is a recomputation,
 *  and the depth it ran at when the record names one. */
const newestRow = row => ({ ...row.response, accepted_at: row.accepted_at, ask: row.request.ask, ...(row.request.review ? { review: true } : {}),
  ...(["quick", "deep"].includes(row.request.depth) ? { depth: row.request.depth } : {}) });

export class VecteurClient {
  constructor(config = configuration(), fetchImpl = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  async request(method, path, { body, rawBody, contentType, sourceName, idempotencyKey, accept, acceptEncoding, signal,
    lastEventId, anonymousReadiness = false } = {}) {
    // Anonymous: no credential and no client identity, for the public reads only (readiness, the workflows).
    if (anonymousReadiness && (method !== "GET" || !["/api/ready", "/api/workflows"].includes(path)
        || body !== undefined || rawBody !== undefined)) {
      throw new CliError("request_invalid", "Anonymous requests are restricted to readiness and the workflows");
    }
    if (body !== undefined && rawBody !== undefined) throw new CliError("request_invalid", "Choose JSON or raw bytes");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) controller.abort();
    // A stream's overall bound is `streamTimeout` when the caller sets one (`null`: until the terminal event, the
    // door that waits for a whole turn, `vecteur -p` and the desktop); every other call keeps `timeout`.
    const bound = accept === "text/event-stream" && this.config.streamTimeout !== undefined
      ? this.config.streamTimeout : this.config.timeout;
    const overallTimer = bound === null ? undefined : setTimeout(() => controller.abort(), bound);
    // THE IDLE WINDOW CATCHES A DEAD CONNECTION, NOT A THINKING AGENT.
    //
    // Five seconds is right for a request/response call: nothing legitimate is silent that long.
    // It is wrong for the RUN EVENT STREAM, where silence between events is the agent working —
    // `run submit` waits for a whole turn, and every turn that thought for more than five
    // seconds died as `request_timeout: Public API request timed out`, which reads as a dead
    // endpoint. That is every engineering ask, on a released door, and no environment variable
    // could widen it because `VECTEUR_TIMEOUT_MS` was capped by this same `min`.
    //
    // A stream stays watched: the idle window still catches a dead connection, and the server's
    // `: heartbeat` comment every 15 s is activity. What goes is the assumption that a quiet
    // socket is a broken one, which only ever held for the calls that answer immediately.
    const idleMs = accept === "text/event-stream"
      ? this.config.timeout
      : Math.min(this.config.timeout, 5_000);
    let idleTimer;
    const activity = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), idleMs);
    };
    activity();
    try {
      const response = await this.fetchImpl(`${this.config.origin}${path}`, {
        method,
        redirect: "manual",
        signal: controller.signal,
        headers: {
          ...(!anonymousReadiness ? { "X-Vecteur-Client": OWNER_CONTRACT_IDENTITY } : {}),
          ...(!anonymousReadiness && this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(rawBody === undefined ? {} : { "Content-Type": contentType ?? "application/octet-stream" }),
          ...(sourceName ? { "X-Source-Name": encodeURIComponent(sourceName) } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
          ...(accept ? { Accept: accept } : {}),
          ...(acceptEncoding ? { "Accept-Encoding": acceptEncoding } : {}),
          ...(lastEventId === undefined ? {} : { "Last-Event-ID": String(lastEventId) }),
          // This reader advertises the highest stored wire version the owner declares.
          ...(!anonymousReadiness ? { [WIRE_READER_HEADER]: String(WIRE_READER_VERSION) } : {}),
        },
        body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
      const abortBody = () => response.body?.cancel().catch(() => {});
      controller.signal.addEventListener("abort", abortBody, { once: true });
      response[RESPONSE_ACTIVITY] = activity;
      response["vecteurAbortSignal"] = controller.signal;
      response[RELEASE_TIMEOUT] = () => {
        controller.signal.removeEventListener("abort", abortBody);
        signal?.removeEventListener("abort", cancel);
        clearTimeout(overallTimer); clearTimeout(idleTimer);
      };
      if (response.headers.get("X-Vecteur-Contract") === null) {
        throw new CliError(
          "origin_not_vecteur",
          `origin ${this.config.origin}; cause=missing_vecteur_contract; next: pass the Vecteur origin with --origin`,
        );
      }
      if (response.status >= 300 && response.status < 400) {
        throw new CliError("redirect_refused", "Public API redirects are refused");
      }
      if (!response.ok) {
        let code = `http_${response.status}`;
        let ownerMessage = "";
        let refused = null;
        let admission = null;
        try {
          // THE GUARD RUNS ON REFUSALS TOO. It sat on the success path alone, so a 401 whose
          // body carried `vct_…` was read for its `error.code` and reported as `pat_revoked`:
          // the one exception to the guard is an HTTP 201 from the device poll, and an error
          // is not it. A credential in a refusal is still a credential the door leaked.
          const body = refuseSecretValue(parseOwnerJson(await boundedText(response)));
          const error = body.error;
          if (error && typeof error === "object" && !Array.isArray(error)) {
            const candidate = error.code;
            if (typeof candidate === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(candidate)) {
              code = candidate;
            }
            // Only the owner's explicit marker makes a refusal final for its submission key.
            if (error.admission === "refused") admission = "refused";
            if (candidate === "project_quota_exhausted") {
              if (!validateQuotaDenial(error.quota) || typeof error.message !== "string"
                  || !error.message.length || /[\r\n\0]/.test(error.message)) {
                throw new CliError("quota_invalid", "Server returned malformed Project quota data");
              }
              const actions = error.quota.recovery.map(id => {
                if (!Object.hasOwn(RECOVERY_ACTIONS, id) || !RECOVERY_ACTIONS[id].href) {
                  throw new CliError("recovery_action_invalid", `Unknown Project recovery action: ${id}`);
                }
                const action = RECOVERY_ACTIONS[id];
                return `${action.label}: ${new URL(action.href, this.config.origin).href}`;
              });
              const quota = error.quota;
              ownerMessage = `${error.message}; ${quota.current} of ${quota.maximum} active projects used on the ${quota.tier} plan`
                + (actions.length ? `; next: ${actions.join("; ")}` : "");
            }
            if (candidate === "storage_exhausted") {
              if (!validateStorageDenial(error.storage) || typeof error.message !== "string"
                  || !error.message.length || /[\u0000-\u001f\u007f-\u009f]/.test(error.message)) {
                throw new CliError("storage_invalid", "Server returned malformed storage refusal");
              }
              ownerMessage = [error.message, ...error.storage.usage.actions.map(action => action.label)].join(". ");
            }
            if (candidate === "customer_cost_exhausted") {
              if (!validateLimitDenial(error.limit)) {
                throw new CliError("customer_cost_invalid", "Server returned malformed customer-cost refusal");
              }
              const limit = error.limit;
              const binding = `${limit.binding_scope.kind}:${limit.binding_scope.scope.type}:${limit.binding_scope.scope.id}`;
              const reset = new Date(limit.reset_at * 1000).toISOString().replace(".000Z", "Z");
              ownerMessage = `Customer cost limit reached; binding=${binding}; reset=${reset} UTC; next=${limit.recovery.join(",")}`;
            }
            // A Project an earlier push left held (runner settle_hold, until an operator read shows none on production).
            if (candidate === "push_hold_unsettled") {
              ownerMessage = "an earlier push of this Project could not be undone, so no turn runs and nothing is pulled "
                + "until an operator settles it (OPERATIONS O-3.6); nothing was admitted; next: contact your Organization owner or Vecteur support";
            }
            if (candidate === "wire_version_unsupported") {
              ownerMessage = "this Run is stored in a wire version this CLI cannot read; next: vecteur update";
            }
            if (["pat_expired", "pat_invalid", "pat_revoked"].includes(candidate)) {
              ownerMessage = "credential is expired or revoked; next: vecteur login";
            }
            if (candidate === "pat_ancestry_inactive") {
              ownerMessage = "seat or Organization is inactive; next: contact your Organization owner or Vecteur support";
            }
            // The owner's own sentence for a door this product no longer has and for a read-only (v5) Project.
            if (OWNER_WORDED.includes(candidate) && typeof error.message === "string" && error.message.length > 0
                && error.message.length <= 512 && !/[\r\n\0]/.test(error.message)) {
              ownerMessage = error.message;
            }
            // A workflow ask sent with a blank left (run admission): the server's sentence names the blank.
            if (candidate === "field_invalid" && typeof error.message === "string" && error.message.length <= 512
                && error.message.startsWith("The question still holds an unfilled blank: ") && !/[\r\n\0]/.test(error.message)) {
              try { ownerMessage = refuseSecretValue(error.message); } catch {}
            }
            if (
              candidate === "client_outdated"
              && Object.keys(error).sort().join("\n") === "code\nmessage"
              && typeof error.message === "string"
              && error.message.length > 0
              && error.message.length <= 512
              && !/[\r\n\0]/.test(error.message)
            ) {
              try { ownerMessage = refuseSecretValue(error.message); } catch {}
            }
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          if (error instanceof CliError && [
            "secret_response_refused", "quota_invalid", "recovery_action_invalid", "customer_cost_invalid", "storage_invalid",
          ].includes(error.code)) refused = error;
        }
        if (refused) throw refused;
        const failure = new CliError(
          code,
          ownerMessage || `Public API refused request with HTTP ${response.status}`,
        );
        failure.status = response.status;
        if (admission) failure.admission = admission;
        throw failure;
      }
      return response;
    } catch (error) {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(overallTimer); clearTimeout(idleTimer);
      if (error?.name === "AbortError") {
        if (signal?.aborted) throw new CliError("request_cancelled", "Public API request was cancelled");
        throw new CliError("request_timeout",
          `origin ${this.config.origin}; cause=timeout; next: check the network and retry`);
      }
      if (error instanceof CliError) throw error;
      throw new CliError("request_failed",
        `origin ${this.config.origin}; cause=transport; next: check the network and --origin`);
    }
  }

  async storageUsage() {
    const value = await this.#json("GET", "/api/storage/usage");
    if (!validateStorageUsage(value)) {
      throw new CliError("storage_invalid", "Server returned malformed storage usage");
    }
    return value;
  }

  async projectList(signal = undefined) {
    const value = await this.#json("GET", "/api/projects", { signal });
    if (!Array.isArray(value) || !value.every(validateProject)) {
      throw new CliError("projects_invalid", "Server returned malformed Project list");
    }
    return value;
  }

  async readiness(signal = undefined) {
    const response = await this.request("GET", "/api/ready", { signal, anonymousReadiness: true });
    try {
      const body = refuseSecretValue(parseOwnerJson(await boundedText(response)));
      if (body.status !== "ready") throw new CliError("origin_not_ready", "Origin did not report readiness");
      const contract = response.headers.get("X-Vecteur-Contract");
      if (!/^api-sha256:[a-f0-9]{64};run-wire-sha256:[a-f0-9]{64}$/.test(contract)) throw new CliError("origin_not_vecteur", "Invalid origin contract");
      const cli = body.cli ?? null;
      if (cli && (!validateCliRelease(cli) || !/^\d+\.\d+\.\d+$/.test(cli.version)
          || cli.contract !== contract || (cli.integrity !== null && !/^sha512-[A-Za-z0-9+/]{86}==$/.test(cli.integrity)))) {
        throw new CliError("release_invalid", "Origin returned invalid CLI release metadata");
      }
      const compatible = contract === OWNER_CONTRACT_IDENTITY;
      let requiredVersion = cli?.version ?? null;
      if (!compatible && !cli) {
        // Older releases expose their pin only in the bounded 426 recovery. Inspect it
        // through the same read-only route, with client identity but NEVER a credential.
        const publicClient = new VecteurClient({ ...this.config, token: undefined }, this.fetchImpl);
        try {
          const legacy = await publicClient.request("GET", "/api/ready", { signal });
          await legacy.body?.cancel(); legacy[RELEASE_TIMEOUT]?.();
        } catch (error) {
          if (error.code !== "client_outdated") throw error;
          requiredVersion = /This origin requires Vecteur CLI (\d+\.\d+\.\d+)\./.exec(error.message)?.[1] ?? null;
        }
      }
      return { contract, compatible, cli, requiredVersion };
    } finally { response[RELEASE_TIMEOUT]?.(); }
  }

  /** The guided workflows (`GET /api/workflows`): public, read anonymously, so before login too. */
  async workflows(signal = undefined) {
    const value = await this.#json("GET", "/api/workflows", { signal, anonymousReadiness: true });
    const text = v => typeof v === "string" && v.length > 0;
    const valid = exactKeys(value, ["object", "data", "has_more"]) && value.object === "list" && Array.isArray(value.data)
      && value.data.every(w => w && typeof w === "object" && /^[a-z][a-z0-9_]{0,63}$/.test(w.id)
        && [w.label, w.name, w.description, w.prompt].every(text)
        && w.steps && [w.steps.bring, w.steps.get].every(text)
        && (w.files === undefined || (w.files && text(w.files.label) && Array.isArray(w.files.formats)
          && w.files.formats.every(text)))
        && Array.isArray(w.arguments) && w.arguments.every(a => a && /^[A-Za-z0-9_]+$/.test(a.name) && text(a.description))
        // v8.7: the roles a use case serves, its icon, summary and data line; an older origin serves none of them.
        && (w.roles === undefined || (Array.isArray(w.roles) && w.roles.every(text)))
        && [w.icon, w.summary, w.data].every(v => v === undefined || text(v))
        // v9 (`vecteur.workflows.v2`): a quick ask or one offered on parts of the System; an older origin serves neither.
        && [undefined, "quick", "system"].includes(w.kind) && (w.places === undefined || (Array.isArray(w.places) && w.places.every(text))));
    if (!valid) throw new CliError("workflows_invalid", "Server returned malformed workflow data");
    return value;
  }

  async projectCreate(name, workspaceId, signal = undefined, idempotencyKey = undefined) {
    const value = await this.#json("POST", "/api/projects", {
      body: { name, workspace_id: workspaceId }, signal, idempotencyKey,
    });
    if (!validateProject(value) || value.workspace_id !== workspaceId) {
      throw new CliError("project_invalid", "Server returned malformed project data");
    }
    return value;
  }

  async projectGet(projectId, signal = undefined) {
    const value = await this.#json("GET", `/api/projects/${encodeURIComponent(projectId)}`, { signal });
    if (!validateProject(value) || value.id !== projectId) {
      throw new CliError("project_invalid", "Server returned malformed project data");
    }
    return value;
  }

  /** The choices card of one completed Run (Journal D-344, `GET|POST /api/projects/{p}/runs/{r}/choices`, runner schema
   * vecteur.choices.v2, whose item `kind` may be "other", or v1 from a runner before the record rule): `status` is
   * `running` until the card ends; POST asks for it. An origin without the route answers `route_not_found`, one with it off `choices_off`: the caller says
   * so, this method only reads. */
  async choices(projectId, runId, { start = false, signal } = {}) {
    const value = await this.#json(start ? "POST" : "GET",
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/choices`, { signal });
    if (start) return value;                                   // the acknowledgement; the card is read with GET
    const text = v => typeof v === "string" && v.length <= 1000;
    const card = value?.record;
    if (!value || typeof value.status !== "string" || (card != null && !(CHOICES_SCHEMAS.includes(card.schema) && Array.isArray(card.choices)
        && card.choices.length <= 5 && card.choices.every(row => ["choice", "chosen", "alternative", "effect"].every(key => text(row?.[key]))
          && ["reading", "convention", "input", "method", "design", "other"].includes(row.kind))))) {
      throw new CliError("choices_invalid", "Server returned a malformed choices card");
    }
    return value;
  }

  async projectRename(projectId, name, signal = undefined) {
    const value = await this.#json("PATCH", `/api/projects/${encodeURIComponent(projectId)}`, { body: { name }, signal });
    if (!validateProject(value) || value.id !== projectId) throw new CliError("project_invalid", "Malformed renamed Project");
    return value;
  }

  /** Body and key are frozen by the caller before any admission I/O. */
  async runAdmit(projectId, body, idempotencyKey, signal = undefined) {
    const value = await this.#json("POST", `/api/projects/${encodeURIComponent(projectId)}/runs`, {
      body, idempotencyKey, signal,
    });
    if (!validateRunAck(value)) throw new CliError("run_ack_invalid", "Server returned malformed run acknowledgement");
    return value;
  }

  /** The engineer's answer to the question a running turn asked (v8.1 row 1i): 202 once it reached the turn. */
  async runAnswer(runId, callId, body, signal = undefined) {
    const value = await this.#json("POST", `/api/runs/${encodeURIComponent(runId)}/clarifications/${encodeURIComponent(callId)}/answer`, { body, signal });
    if (value?.run_id !== runId || value?.call_id !== callId || value?.status !== "sent") throw new CliError("answer_ack_invalid", "Malformed answer acknowledgement");
    return value;
  }

  /** A message added to the engineer's own running turn (v8.1 row 1i slice 3): 202 once written to the turn. */
  async runMessage(runId, text, signal = undefined) {
    const value = await this.#json("POST", `/api/runs/${encodeURIComponent(runId)}/messages`, { body: { text }, signal });
    if (value?.run_id !== runId || value?.status !== "sent") throw new CliError("message_ack_invalid", "Malformed message acknowledgement");
    return value;
  }

  async runCancel(runId, signal = undefined) {
    const value = await this.#json("POST", `/api/runs/${encodeURIComponent(runId)}/cancel`, { signal });
    if (!validateRunAck(value) || value.run_id !== runId) throw new CliError("run_ack_invalid", "Malformed cancellation acknowledgement");
    return value;
  }

  async inputAdd(projectId, bytes, contentType, { sourceName, signal } = {}) {
    const value = await this.#json("POST", `/api/projects/${encodeURIComponent(projectId)}/inputs`, {
      rawBody: bytes, contentType, sourceName, signal,
    });
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (!validateSource(value) || value.sha256 !== digest || value.cas_ref !== `sha256:${digest}`
        || value.size !== bytes.byteLength) throw new CliError("source_invalid", "Uploaded source identity differs from the selected bytes");
    if (value.offer) this.validateOffer(projectId, value, value.offer);
    return value;
  }

  async inputOffer(projectId, source, signal = undefined) {
    const query = new URLSearchParams({ cas_ref: source.cas_ref, acquisition_ref: source.acquisition_ref });
    const offer = await this.#json("GET", `/api/projects/${encodeURIComponent(projectId)}/inputs/extraction-offer?${query}`, { signal });
    return this.validateOffer(projectId, source, offer);
  }

  validateOffer(projectId, source, offer) {
    if (!validateSourceOffer(offer) || offer.project_id !== projectId
        || offer.source_handle.cas_ref !== source.cas_ref || offer.source_handle.acquisition_ref !== source.acquisition_ref) {
      throw new CliError("source_offer_invalid", "Extraction offer differs from the selected source");
    }
    return offer;
  }

  async deviceMint(signal = undefined) {
    const value = await this.#json("POST", "/api/auth/device", { body: {}, signal });
    if (!validateDeviceAuthorization(value)) {
      throw new CliError("device_authorization_invalid", "Server returned malformed owner data");
    }
    return value;
  }

  async devicePoll(deviceCode, signal = undefined) {
    return this.#json("POST", "/api/auth/device/poll", { body: { device_code: deviceCode }, signal });
  }

  async accountMe(signal = undefined) {
    const value = await this.#json("GET", "/api/auth/me", { signal });
    if (!validateAccount(value)) throw new CliError("account_invalid", "Server returned malformed owner data");
    return value;
  }

  async credentialSelfRevoke(signal = undefined) {
    return this.#json("DELETE", "/api/credentials/self", { signal });
  }

  /** The Project's System as the reader's Workspace tree (v8.5, CONTRACTS S1 and S3, `SystemTree`): the one route the
   * CLI reads it through. `view` is asked (`team` or `mine`); the answer's `view` is what was laid (`project`, the
   * Project's stored record as it stands, where the team side is not this member's: `team_side` says why), `record` the
   * `vecteur.system.v2` document inline (null while none is built), `projects[0]` this Project, and the people and
   * declarations its texts' person tokens name. A token read never takes a Pro place (R7): the backend decides, never
   * this client. A runner with the System off answers `system_state_off`. */
  async projectSystemTree(projectId, view, signal = undefined) {
    const query = new URLSearchParams({ view });
    const value = await this.#json("GET", `/api/projects/${encodeURIComponent(projectId)}/system/tree?${query}`, { signal });
    const id = item => typeof item === "string" && item.length > 0 && item.length <= 256;
    if (!exactKeys(value, ["schema", "tree", "view", "rebuilding", "unchanged", "record", "projects", "reader", "people", "declarations", "team_side", "more_projects"])
        || value.schema !== "vecteur.system.tree/1" || !/^sha256:[0-9a-f]{64}$/.test(value.tree)
        || !["project", "mine", "team"].includes(value.view) || !["off", "unavailable", "open", "full", "on"].includes(value.team_side)
        || (value.view === "team" && value.team_side !== "on")            // the team side is laid only for a member who has it
        || typeof value.rebuilding !== "boolean" || value.unchanged !== false   // no `have` is sent: never unchanged
        || !(value.record === null || (typeof value.record === "object" && !Array.isArray(value.record)))
        || !Array.isArray(value.projects) || !value.projects.length
        || !value.projects.every(item => item && id(item.id) && (item.as_of_run === null || id(item.as_of_run)) && typeof item.laid === "boolean")
        || value.projects[0].id !== projectId                               // the path's Project is laid first (S3)
        || !(value.reader === null || typeof value.reader === "object")   // its line is in the index (S7); not read here
        || !Array.isArray(value.people) || !value.people.every(item => exactKeys(item, ["id", "name"]) && id(item.id)
          && (item.name === null || typeof item.name === "string"))
        || !Array.isArray(value.declarations) || !value.declarations.every(item => item && id(item.id) && id(item.by))
        || !Number.isSafeInteger(value.more_projects) || value.more_projects < 0) {
      throw new CliError("system_invalid", "Server returned a malformed System tree");
    }
    return value;
  }

  async customerCost(projectId, signal = undefined) {
    const query = new URLSearchParams({ scope: "project", scope_id: projectId, period: "utc_month" });
    const value = await this.#json("GET", `/api/customer-cost?${query}`, { signal });
    if (!validateCustomerCostProjection(value) || value.scope.type !== "project"
        || value.scope.id !== projectId) {
      throw new CliError("customer_cost_invalid", "Server returned malformed customer-cost projection");
    }
    return value;
  }

  async artifactGet(casRef, projectId, onChunk, signal = undefined) {
    const identity = CAS_REF_SHAPE.exec(casRef);
    if (!identity || typeof projectId !== "string" || !projectId
        || typeof onChunk !== "function") {
      throw new CliError("artifact_invalid", "artifact get requires an admitted sha256 CAS id and Project");
    }
    const query = new URLSearchParams({ project_id: projectId });
    const response = await this.request(
      "GET", `/api/artifacts/${encodeURIComponent(casRef)}?${query}`, {
        acceptEncoding: "identity", signal,
      },
    );
    try {
      const contentType = response.headers.get("content-type");
      if (!Object.values(ARTIFACT_MEDIA_TYPES).includes(contentType)) {
        throw new CliError("artifact_invalid", "Server returned an undeclared artifact media type");
      }
      const contentEncoding = response.headers.get("content-encoding");
      if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
        throw new CliError("artifact_invalid", "Server returned encoded artifact bytes");
      }
      const declared = response.headers.get("content-length");
      if (declared === null || !/^(?:0|[1-9][0-9]*)$/.test(declared)
          || !Number.isSafeInteger(Number(declared))) {
        throw new CliError("artifact_invalid", "Server returned an invalid artifact length");
      }
      if (!response.body) throw new CliError("artifact_invalid", "Server returned no artifact bytes");
      const digest = createHash("sha256");
      let bytes = 0;
      for await (const chunk of response.body) {
        response[RESPONSE_ACTIVITY]?.();
        bytes += chunk.byteLength;
        if (bytes > Number(declared)) {
          throw new CliError("artifact_invalid", "Artifact bytes exceed the declared length");
        }
        digest.update(chunk);
        await onChunk(chunk);
      }
      if (bytes !== Number(declared)) {
        throw new CliError("artifact_invalid", "Artifact bytes differ from the declared length");
      }
      if (digest.digest("hex") !== identity[1]) {
        throw new CliError("artifact_invalid", "Artifact bytes differ from the admitted digest");
      }
      return { cas_ref: casRef, project_id: projectId, content_type: contentType, bytes };
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("request_failed",
        `origin ${this.config.origin}; cause=artifact_transport; next: check the network and retry`);
    } finally {
      if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
      response[RELEASE_TIMEOUT]?.();
    }
  }

  /**
   * The Project's take-away (cloud C3): one tar of the study folder as its last turn left it, with `.vecteur/` (answers,
   * README, manifest). Bounded by the runner's own limit; the caller checks every member against the manifest.
   */
  async studyTakeaway(projectId, signal = undefined) {
    if (typeof projectId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) {
      throw new CliError("project_invalid", "study pull needs a Project id");
    }
    const response = await this.request("GET", `/api/projects/${encodeURIComponent(projectId)}/study`, {
      acceptEncoding: "identity", accept: "application/x-tar", signal });
    try {
      if (response.headers.get("content-type") !== "application/x-tar") {
        throw new CliError("takeaway_invalid", "Server returned a take-away that is not a tar");
      }
      const chunks = []; let bytes = 0;
      for await (const chunk of response.body ?? []) {
        response[RESPONSE_ACTIVITY]?.();
        bytes += chunk.byteLength;
        if (bytes > TAKEAWAY_MAX_BYTES) throw new CliError("takeaway_invalid", "The take-away exceeds its bound");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("request_failed", `origin ${this.config.origin}; cause=takeaway_transport; next: retry`);
    } finally {
      if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
      response[RELEASE_TIMEOUT]?.();
    }
  }

  /**
   * The Project's newest Run from the owner page — the record the web chains on
   * (`CanvasPage.vue` designHead). Its public `state_hash` is the design head once the Run is
   * terminal. An empty page with a cursor is a newest Run this login may not see, not an empty
   * Project, so it refuses rather than let the caller guess null.
   */
  async projectNewestRun(projectId, signal = undefined) {
    const page = await this.projectHistory(projectId, { limit: 1, signal });
    const newest = page?.runs?.[0];
    if (!newest && page.next_before !== null) {
      throw new CliError("project_head_hidden",
        `the newest Run in Project ${projectId} is not visible to this login; nothing was submitted; `
        + "next: continue in the web app, or pass --parent <state-hash>");
    }
    // Client-local presentation overlay, as in the web transcript. Never write this
    // timestamp into the immutable run record or send it back to the server.
    return newest ? newestRow(newest) : null;
  }

  /** The newest Run that is a turn of the study: past any independent recomputation (`request.review`, v6.3), which shows
   * and saves nothing of a turn. Parents still chain onto `projectNewestRun`: the true head. */
  async projectNewestWriterRun(projectId, signal = undefined) {
    const page = await this.projectHistory(projectId, { limit: 25, signal });
    const row = page.runs.find(run => !run.request.review);
    return row ? newestRow(row) : null;
  }

  async projectHistory(projectId, { limit = 25, before, signal } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new CliError("limit_invalid", "History page must contain 1–25 Runs");
    const query = new URLSearchParams({ limit: String(limit), ...(before ? { before } : {}) });
    const page = await this.#json("GET", `/api/projects/${encodeURIComponent(projectId)}/runs?${query}`, { signal });
    if (!exactKeys(page, ["runs", "next_before"]) || !Array.isArray(page.runs) || page.runs.length > limit
        || (page.next_before !== null && typeof page.next_before !== "string")
        || page.runs.some(row => row?.request?.project_id !== projectId || typeof row.request.ask !== "string")) {
      throw new CliError("project_runs_invalid", "Server returned malformed Project run history");
    }
    for (const row of page.runs) validateRun(row.response);
    return page;
  }

  /** One bounded admission. Callers own the key; neither timeout nor conflict generates another. */
  /** `workflow`: the use case the ask was filled from, named on the Run (spec §4.4); never on a review. `part`: the part
   * of the Project's System the ask is made from (v9.0, S1), where the values it states land. */
  async runStart(projectId, ask, { requestKey, parentStateHash, attachments, selections, depth, modelChoice, workflow, part, review, signal } = {}) {
    let parent = parentStateHash;
    try {
      if (!isRequestKey(requestKey)) throw new CliError("request_key_invalid", "request_key must be 8–64 letters, digits, _ or -");
      if (parent !== undefined && parent !== null && !isStateHash(parent)) throw new CliError("parent_invalid", "Expected a state hash or null");
      if (parent === undefined) parent = (await this.projectNewestRun(projectId, signal))?.state_hash ?? null;
      let material = submissionMaterial(selections);
      if (attachments !== undefined) {
        if (!Array.isArray(attachments) || !attachments.every(handle => exactKeys(handle, ["cas_ref", "acquisition_ref"])
            && /^sha256:[0-9a-f]{64}$/.test(handle.cas_ref) && typeof handle.acquisition_ref === "string" && handle.acquisition_ref.length)) {
          throw new CliError("selection_invalid", "Attachments must be source handles");
        }
        if (selections !== undefined && canonicalJson(attachments) !== canonicalJson(material.attachments)) {
          throw new CliError("selection_invalid", "Attachments must match the exact-extract selections");
        }
        material = { ...material, attachments };
      }
      // A review (Verify) is the web's and /verify's body: its ask, the head as parent, nothing else.
      const body = review ? { ask, review: true, parent_state_hash: parent } : { ask, ...material, parent_state_hash: parent, ui_context: null,
        ...(depth === undefined ? {} : { depth }),
        ...(modelChoice === undefined ? {} : { model_choice: modelChoice }),
        ...(workflow === undefined ? {} : { workflow }), ...(part === undefined ? {} : { part }) };
      return await withAdmissionLock(() => this.#startAdmission(projectId, body, requestKey, signal), this.localEnv ?? process.env);
    } catch (error) { throw this.#startFailure(error, requestKey, parent); }
  }

  #startFailure(error, key, parent) {
    if (!(error instanceof CliError)) throw error;
    if (["idempotency_conflict", "submission_mismatch"].includes(error.code)) {
      error = new CliError("admission_unresolved",
        "This request key could not be reconciled; inspect the Project history before submitting another request");
    }
    error.request_key = key;
    error.parent_state_hash = parent;
    return error;
  }

  async #startAdmission(projectId, body, key, signal) {
    const env = this.localEnv ?? process.env;
    const id = admissionIntent(this.config.origin, projectId, key, body, env);
    try {
      const ack = await this.runAdmit(projectId, body, key, signal);
      if (!validateRunAck(ack)) throw new CliError("run_ack_invalid", "Server returned malformed run acknowledgement");
      admissionResolved(id, env);
      return { ...ack, parent_state_hash: body.parent_state_hash };
    } catch (error) {
      if (error.admission === "refused" || ["state_fork", "state_busy", ...OWNER_WORDED].includes(error.code)) admissionResolved(id, env);
      if (error instanceof CliError && ["state_fork", "state_busy"].includes(error.code)) {
        throw await this.#admissionRefused(error.code, projectId, body.parent_state_hash, signal);
      }
      throw error;
    }
  }

  /** CLI-only request freezing. The immutable file owns retries; no file read/selection occurs on reuse. */
  async runStartLocal(projectId, ask, { requestKey, parentStateHash, paths = [], part, cwd = process.cwd(), signal } = {}) {
    const env = this.localEnv ?? process.env;
    let parent = parentStateHash;
    try {
      if (!isRequestKey(requestKey)) throw new CliError("request_key_invalid", "request_key must be 8–64 letters, digits, _ or -");
      if (parent !== undefined && parent !== null && !isStateHash(parent)) throw new CliError("parent_invalid", "Expected a state hash or null");
      const intent = { origin: this.config.origin, project_id: projectId, ask, parent_state_hash: parent ?? null,
        paths: [...new Set(paths.map(path => resolve(cwd, path)))].sort(), ...(part === undefined ? {} : { part }) };
      const file = join(dirname(credentialsPath(env)), `request-${createHash("sha256").update(requestKey).digest("hex")}.json`);
      return await withAdmissionLock(async () => {
        // Convenience deliberately does not recover a body from disk or guess a Run from history.
        const saved = readStore(file);
        if (saved) {
          if (parent === undefined || canonicalJson(saved.intent) !== canonicalJson(intent)) {
            throw new CliError("request_key_reused", "This request key already names a different ask, parent, Project or attachment set");
          }
          if (saved.version !== 1 || saved.request_key !== requestKey || saved.body?.ask !== ask
              || saved.body?.parent_state_hash !== parent || saved.body?.ui_context !== null
              || canonicalJson(submissionMaterial(saved.body?.selections)) !== canonicalJson({
                attachments: saved.body?.attachments, ...(saved.body?.selections ? { selections: saved.body.selections } : {}) })) {
            throw new CliError("request_file_invalid", "The frozen request is malformed; reconcile through Project history");
          }
          return this.#startAdmission(projectId, saved.body, requestKey, signal);
        }
        if (parent === undefined) parent = (await this.projectNewestRun(projectId, signal))?.state_hash ?? null;
        if (unresolvedAdmissions(this.config.origin, projectId, env).some(row => row.key === requestKey)) {
          throw new CliError("admission_unresolved", "No frozen request file is available; reconcile this key through Project history");
        }
        const selections = paths.length ? await selectInvocationFiles(this, projectId, paths, { cwd, env, signal }) : undefined;
        const body = { ask, ...submissionMaterial(selections), parent_state_hash: parent, ui_context: null, ...(part === undefined ? {} : { part }) };
        if (parentStateHash !== undefined) {
          // writeStore fsyncs complete 0600 bytes; link publishes without replacing an existing key.
          const temporary = `${file}.${randomUUID()}.tmp`;
          try {
            writeStore(temporary, { version: 1, request_key: requestKey, intent, body });
            try { linkSync(temporary, file); }
            catch (error) {
              if (error.code === "EEXIST") throw new CliError("request_key_reused", "A request file already exists for this key; its bytes were preserved");
              throw error;
            }
            const fd = openSync(dirname(file), "r");
            try { fsyncSync(fd); } finally { closeSync(fd); }
          } finally { try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; } }
        }
        return this.#startAdmission(projectId, body, requestKey, signal);
      }, env);
    } catch (error) { throw this.#startFailure(error, requestKey, parent); }
  }

  /** The blocking door: admit, follow to the terminal, return the record. */
  async runSubmit(projectId, ask, onEvent = null, signal = undefined, parentStateHash = undefined, selections = undefined, { modelChoice, workflow, part } = {}) {
    const value = await this.runStart(projectId, ask, { requestKey: randomUUID(), parentStateHash, selections, modelChoice, workflow, part, signal });
    try { return await this.runEvents(value.run_id, onEvent, signal); }
    catch (error) { throw admittedFailure(error, value.run_id); }
  }

  async runStatus(runId, signal = undefined) {
    const record = await this.runGet(runId, signal);
    return { run_id: record.run_id, terminal: record.terminal, last_seq: record.events.at(-1)?.seq ?? -1 };
  }

  async #admissionRefused(code, projectId, sent, signal) {
    let newest;
    try { newest = await this.projectNewestRun(projectId, signal); } catch { newest = undefined; }
    if (code === "state_busy" && newest?.terminal === "") {
      const run = newest.run_id;
      return new CliError(code, `Run ${run} is still open in Project ${projectId}; `
        + `nothing was admitted; next: vecteur run get ${run}`);
    }
    if (code === "state_fork" && newest !== undefined) {
      const moved = newest?.state_hash ?? null;
      return new CliError(code, `Project ${projectId} head is ${moved}, this submit sent ${sent}; `
        + "nothing was admitted; next: " + (moved === null ? "submit again without --parent"
          : `submit again to continue ${moved}, or pass --parent ${moved}`));
    }
    return new CliError(code, `nothing was admitted to Project ${projectId}; next: submit again`);
  }

  /** What this reader may do about a stopped Run. The server decides; a failed read names no plan and never fails the Run. */
  async stopOffer(runId, signal = undefined) {
    try {
      const value = await this.#json("GET", `/api/runs/${encodeURIComponent(runId)}/stop-offer`, { signal });
      return validateRunStopOffer(value) && value.run_id === runId ? value : null;
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      return null;
    }
  }

  async runGet(runId, signal = undefined) {
    const value = await this.#json("GET", `/api/runs/${encodeURIComponent(runId)}`, { signal });
    return validateRun(value, runId);
  }

  async runEvents(runId, onEvent = null, signal = undefined, priorEvents = []) {
    priorEvents.forEach((event, index) => validateEvent(event, runId, FIRST_EVENT_SEQ + index));
    if (priorEvents.length > MAX_EVENTS) throw new CliError("response_too_large", "Event count exceeds limit");
    if (priorEvents.at(-1)?.kind === "terminal") {
      const direct = await this.runGet(runId, signal);
      if (JSON.stringify(priorEvents) !== JSON.stringify(direct.events)) {
        throw new CliError("record_mismatch", "Event stream disagrees with direct replay");
      }
      return direct;
    }
    const response = await this.request("GET", `/api/runs/${encodeURIComponent(runId)}/events`, {
      accept: "text/event-stream",
      signal,
      lastEventId: priorEvents.length ? priorEvents.at(-1).seq : undefined,
    });
    let events;
    let streamedVersion;
    try {
      const type = response.headers.get("content-type")?.split(";", 1)[0];
      if (type !== "text/event-stream") {
        throw new CliError("sse_invalid", "Event route is not an SSE stream");
      }
      streamedVersion = Number(response.headers.get(STORED_WIRE_VERSION_HEADER));
      if (!STORED_WIRE_VERSIONS.includes(streamedVersion)) {
        throw new CliError("sse_invalid", "Event stream declares no known stored wire version");
      }
      events = [...priorEvents, ...await parseSse(response, runId, onEvent, FIRST_EVENT_SEQ + priorEvents.length)];
    } catch (error) {
      if (error?.name === "AbortError") {
        if (signal?.aborted) throw new CliError("request_cancelled", "Following the Run was detached");
        throw new CliError("request_timeout",
          `origin ${this.config.origin}; cause=timeout; next: check the network and retry`);
      }
      if (error instanceof TypeError) throw new CliError("request_failed", "Event connection lost; reconnect to the same Run");
      throw error;
    } finally {
      response[RELEASE_TIMEOUT]?.();
    }
    if (events.length === 0 || events.at(-1).kind !== "terminal") {
      throw new CliError("terminal_invalid", "Event stream has no final terminal event");
    }
    const direct = await this.runGet(runId, signal);
    if (JSON.stringify(events) !== JSON.stringify(direct.events)
        || (direct.stored_wire_version !== undefined && streamedVersion !== direct.stored_wire_version)) {
      throw new CliError("record_mismatch", "Event stream disagrees with direct replay");
    }
    return direct;
  }

  async #json(method, path, options) {
    const response = await this.request(method, path, options);
    try {
      if (response.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
        throw new CliError("response_invalid", "Public API response is not JSON");
      }
      try {
        const value = parseOwnerJson(await boundedText(response));
        // Sole exception to refuseSecretValue: HTTP 201 from POST /api/auth/device/poll,
        // accepted only after exact validation of the owner PatCreated shape. Pending
        // polls, every other status and every other route keep the guard.
        if (method === "POST" && path === "/api/auth/device/poll" && response.status === 201) {
          if (!validatePatCreated(value)) {
            throw new CliError("pat_created_invalid", "Server returned malformed owner data");
          }
          return value;
        }
        return refuseSecretValue(value);
      }
      catch (error) {
        if (error?.name === "AbortError") {
          throw new CliError("request_timeout", "Public API request timed out");
        }
        if (error instanceof CliError) throw error;
        throw new CliError("response_invalid", "Public API returned malformed JSON");
      }
    } finally {
      response[RELEASE_TIMEOUT]?.();
    }
  }
}

async function boundedText(response) {
  if (!response.body) throw new CliError("response_invalid", "Public API response has no body");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    response[RESPONSE_ACTIVITY]?.();
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new CliError("response_too_large", "Public API response exceeds limit");
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new CliError("response_invalid", "Public API response is not UTF-8");
  }
}

function parseOwnerJson(text) {
  let inString = false;
  let escaped = false;
  let outside = "";
  for (const character of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      outside += " ";
    } else if (character === '"') {
      inString = true; outside += " ";
    } else outside += character;
  }
  for (const match of outside.matchAll(/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const number = Number(match[0]);
    if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
      throw new CliError("response_invalid", "Public API response contains an unsafe number");
    }
  }
  return JSON.parse(text);
}
