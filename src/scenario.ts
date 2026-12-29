/**
 * Scenario files for documented Passport error cases and recovery flows.
 *
 * A scenario is one JSON document: an initial session policy plus ordered
 * steps. A step is either a paid call (the same fields as one CLI JSONL line)
 * or a recovery action taken after a denial. Calls run through a
 * {@link SessionLedger}. Recovery follows the guidance attached to the
 * preceding denial: retrying the same session is recorded but still refused,
 * and a replacement, approved, resumed, or owner session is installed only
 * after explicit user confirmation.
 *
 * The rendered transcript is stable JSON, so tests can compare it with a
 * golden file. Offline only: nothing is signed, paid, or sent.
 */

import { parseChallengeObject, parseChallengeResponse } from "./challenge.ts";
import { evaluatePaymentCall, type PaymentCall, type SuggestedAction } from "./evaluator.ts";
import { SessionLedger, type LedgerOutcome } from "./ledger.ts";
import { validateSessionPolicy, type ValidatedSessionPolicy } from "./policy.ts";

export class ScenarioError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const CALL_FIELDS = new Set([
  "url",
  "method",
  "redirected",
  "caller",
  "challenge",
  "response",
  "paymentRequired",
  "timestamp",
  "timestampMs",
  "nowMs",
  "idempotencyKey",
  "recorded",
]);

const RECOVERY_ACTIONS = new Set([
  "retry_same_session",
  "request_new_session",
  "wait_for_session_approval",
  "resume_session",
  "use_owner_session",
  "fix_request",
  "choose_other_payment_option",
]);

const SESSION_SWITCH = new Set([
  "request_new_session",
  "wait_for_session_approval",
  "resume_session",
  "use_owner_session",
]);

export interface ScenarioExpectation {
  readonly decision?: "allow" | "deny";
  readonly code?: string;
  readonly reason?: string;
  readonly outcome?: string;
  readonly applied?: boolean;
}

interface ParsedCall {
  readonly call: PaymentCall;
  readonly nowMs?: number;
  readonly caller?: string;
  readonly idempotencyKey?: string;
  readonly recorded: boolean;
  readonly challengeIssues: readonly string[];
}

interface CallStep {
  readonly kind: "call";
  readonly call: ParsedCall;
  readonly expect?: ScenarioExpectation;
}

interface RecoveryStep {
  readonly kind: "recovery";
  readonly action: string;
  readonly userConfirmed: boolean;
  readonly policy?: unknown;
  readonly call?: ParsedCall;
  readonly expect?: ScenarioExpectation;
}

export interface ScenarioDocument {
  readonly name: string;
  readonly description?: string;
  readonly policy: unknown;
  readonly decimals?: number;
  readonly amountMode?: "decimal" | "atomic";
  readonly steps: readonly (CallStep | RecoveryStep)[];
}

export interface ScenarioStepResult {
  readonly index: number;
  readonly kind: "call" | "recovery";
  readonly sessionId?: string;
  readonly sessionIndex: number;
  readonly action?: string;
  readonly applied?: boolean;
  readonly blockedReason?: string;
  readonly outcome?: string;
  readonly decision?: "allow" | "deny";
  readonly charged?: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly message?: string;
  readonly hint?: string;
  readonly suggestedAction?: string;
  readonly retrySameSession?: boolean;
  readonly reauthenticate?: boolean;
  readonly requiresUserConfirmation?: boolean;
  readonly suggestedParams?: unknown;
  readonly rejection?: string;
  readonly method?: string;
  readonly url?: string;
  readonly nowMs?: number;
  readonly amountAtomic?: string;
  readonly spentAtomic: string;
  readonly remainingBudgetAtomic: string;
  readonly challengeIssues?: readonly string[];
  readonly expectationFailures?: readonly string[];
}

export interface ScenarioResult {
  readonly scenario: string;
  readonly description?: string;
  readonly steps: readonly ScenarioStepResult[];
  readonly summary: {
    readonly steps: number;
    readonly calls: number;
    readonly recoveries: number;
    readonly allowed: number;
    readonly denied: number;
    readonly expectationFailures: number;
    readonly codes: readonly string[];
  };
  readonly ok: boolean;
}

function fail(where: string, message: string): never {
  throw new ScenarioError(where + ": " + message);
}

function parseTime(value: unknown, where: string): number {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    fail(where, "timestamp must be a non-negative integer of epoch milliseconds");
  }
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) {
      const n = Number(value);
      if (Number.isSafeInteger(n)) return n;
    } else {
      const t = Date.parse(value);
      if (Number.isFinite(t) && t >= 0 && /^\d{4}-\d{2}-\d{2}/.test(value)) return t;
    }
  }
  fail(where, "invalid timestamp " + JSON.stringify(value));
}

function challengeOf(rec: Record<string, unknown>, where: string): { challenge: unknown; issues: string[] } {
  const sources = ["challenge", "response", "paymentRequired"].filter((k) => rec[k] !== undefined);
  if (sources.length > 1) fail(where, "give only one of challenge, response, paymentRequired");
  const issues: string[] = [];
  const collect = (list: readonly { code: string; path: string }[]) => {
    for (const i of list) issues.push(i.code + (i.path ? " at " + i.path : ""));
  };
  if (rec["paymentRequired"] !== undefined) {
    const header = rec["paymentRequired"];
    if (typeof header !== "string") fail(where, "paymentRequired must be a base64 string");
    const parsed = parseChallengeResponse({ status: 402, headers: { "payment-required": header } });
    collect(parsed.issues);
    return { challenge: parsed.challenge ?? { accepts: [] }, issues };
  }
  if (rec["response"] !== undefined) {
    const resp = rec["response"];
    if (!isRecord(resp)) fail(where, "response must be an object with status, headers and/or body");
    for (const k of Object.keys(resp)) {
      if (!["status", "headers", "body"].includes(k)) fail(where, "unknown response field " + JSON.stringify(k));
    }
    if (typeof resp["status"] !== "number") fail(where, "response.status must be a number");
    const parsed = parseChallengeResponse({
      status: resp["status"],
      ...(isRecord(resp["headers"]) ? { headers: resp["headers"] as Record<string, string> } : {}),
      ...(resp["body"] !== undefined ? { body: resp["body"] } : {}),
    });
    collect(parsed.issues);
    return { challenge: parsed.challenge ?? { accepts: [] }, issues };
  }
  const ch = rec["challenge"];
  if (ch === undefined) return { challenge: undefined, issues };
  if (typeof ch === "string") {
    const trimmed = ch.trim();
    const parsed = trimmed.startsWith("{")
      ? parseChallengeResponse({ status: 402, body: ch })
      : parseChallengeResponse({ status: 402, headers: { "payment-required": ch } });
    collect(parsed.issues);
    return { challenge: parsed.challenge ?? { accepts: [] }, issues };
  }
  if (!isRecord(ch)) fail(where, "challenge must be an object or a string");
  if (Array.isArray(ch["requirements"]) && ch["x402Version"] === undefined) {
    return { challenge: ch, issues };
  }
  const parsed = parseChallengeObject(ch);
  collect(parsed.issues);
  return { challenge: parsed.challenge ?? ch, issues };
}

function parseCall(value: unknown, where: string): ParsedCall {
  if (!isRecord(value)) fail(where, "call must be a JSON object");
  for (const k of Object.keys(value)) {
    if (!CALL_FIELDS.has(k)) fail(where, "unknown field " + JSON.stringify(k));
  }
  const call: Record<string, unknown> = {};
  for (const k of ["url", "method"] as const) {
    if (value[k] !== undefined) {
      if (typeof value[k] !== "string") fail(where, k + " must be a string");
      call[k] = value[k];
    }
  }
  if (value["redirected"] !== undefined) {
    if (typeof value["redirected"] !== "boolean") fail(where, "redirected must be a boolean");
    call["redirected"] = value["redirected"];
  }
  let caller: string | undefined;
  if (value["caller"] !== undefined) {
    if (typeof value["caller"] !== "string") fail(where, "caller must be a string");
    caller = value["caller"];
  }
  let idempotencyKey: string | undefined;
  if (value["idempotencyKey"] !== undefined) {
    if (typeof value["idempotencyKey"] !== "string") fail(where, "idempotencyKey must be a string");
    idempotencyKey = value["idempotencyKey"];
  }
  let recorded = true;
  if (value["recorded"] !== undefined) {
    if (typeof value["recorded"] !== "boolean") fail(where, "recorded must be a boolean");
    recorded = value["recorded"];
  }
  const times = ["timestamp", "timestampMs", "nowMs"].filter((k) => value[k] !== undefined);
  if (times.length > 1) fail(where, "give only one of timestamp, timestampMs, nowMs");
  const nowMs = times.length === 1 ? parseTime(value[times[0]!], where) : undefined;
  const { challenge, issues } = challengeOf(value, where);
  if (challenge !== undefined) call["challenge"] = challenge;
  return {
    call: call as PaymentCall,
    ...(nowMs !== undefined ? { nowMs } : {}),
    ...(caller !== undefined ? { caller } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    recorded,
    challengeIssues: issues,
  };
}

function parseExpect(value: unknown, where: string): ScenarioExpectation | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail(where, "expect must be an object");
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value)) {
    if (!["decision", "code", "reason", "outcome", "applied"].includes(k)) {
      fail(where, "unknown expect field " + JSON.stringify(k));
    }
  }
  if (value["decision"] !== undefined) {
    if (value["decision"] !== "allow" && value["decision"] !== "deny") fail(where, "expect.decision must be allow or deny");
    out["decision"] = value["decision"];
  }
  for (const k of ["code", "reason", "outcome"] as const) {
    if (value[k] !== undefined) {
      if (typeof value[k] !== "string") fail(where, "expect." + k + " must be a string");
      out[k] = value[k];
    }
  }
  if (value["applied"] !== undefined) {
    if (typeof value["applied"] !== "boolean") fail(where, "expect.applied must be a boolean");
    out["applied"] = value["applied"];
  }
  return out as ScenarioExpectation;
}

export function parseScenario(text: string, source = "scenario"): ScenarioDocument {
  if (typeof text !== "string") {
    throw new ScenarioError(source + " must be a JSON string");
  }
  let raw: unknown;
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    raw = JSON.parse(stripped);
  } catch (err) {
    throw new ScenarioError(source + " is not valid JSON: " + (err as Error).message);
  }
  if (!isRecord(raw)) throw new ScenarioError(source + " must be a JSON object");
  for (const k of Object.keys(raw)) {
    if (!["name", "description", "policy", "decimals", "amountMode", "steps"].includes(k)) {
      throw new ScenarioError(source + ": unknown field " + JSON.stringify(k));
    }
  }
  if (typeof raw["name"] !== "string" || raw["name"].trim() === "") {
    throw new ScenarioError(source + ": name must be a non-empty string");
  }
  if (raw["description"] !== undefined && typeof raw["description"] !== "string") {
    throw new ScenarioError(source + ": description must be a string");
  }
  if (raw["policy"] === undefined) throw new ScenarioError(source + ": policy is required");
  if (raw["decimals"] !== undefined && (typeof raw["decimals"] !== "number" || !Number.isInteger(raw["decimals"]) || raw["decimals"] < 0)) {
    throw new ScenarioError(source + ": decimals must be a non-negative integer");
  }
  if (raw["amountMode"] !== undefined && raw["amountMode"] !== "decimal" && raw["amountMode"] !== "atomic") {
    throw new ScenarioError(source + ": amountMode must be decimal or atomic");
  }
  if (!Array.isArray(raw["steps"]) || raw["steps"].length === 0) {
    throw new ScenarioError(source + ": steps must be a non-empty array");
  }
  const steps: (CallStep | RecoveryStep)[] = [];
  raw["steps"].forEach((step, i) => {
    const where = source + " step " + (i + 1);
    if (!isRecord(step)) fail(where, "step must be an object");
    const hasCall = step["call"] !== undefined;
    const hasRecovery = step["recovery"] !== undefined;
    if (hasCall === hasRecovery) fail(where, "step must contain exactly one of call or recovery");
    const expect = parseExpect(step["expect"], where);
    if (hasCall) {
      for (const k of Object.keys(step)) {
        if (k !== "call" && k !== "expect") fail(where, "unknown field " + JSON.stringify(k));
      }
      steps.push({ kind: "call", call: parseCall(step["call"], where), ...(expect ? { expect } : {}) });
      return;
    }
    for (const k of Object.keys(step)) {
      if (k !== "recovery" && k !== "expect") fail(where, "unknown field " + JSON.stringify(k));
    }
    const rec = step["recovery"];
    if (!isRecord(rec)) fail(where, "recovery must be an object");
    for (const k of Object.keys(rec)) {
      if (!["action", "userConfirmed", "policy", "call"].includes(k)) fail(where, "unknown recovery field " + JSON.stringify(k));
    }
    if (typeof rec["action"] !== "string" || !RECOVERY_ACTIONS.has(rec["action"])) {
      fail(where, "recovery.action must be one of " + [...RECOVERY_ACTIONS].join(", "));
    }
    let userConfirmed = false;
    if (rec["userConfirmed"] !== undefined) {
      if (typeof rec["userConfirmed"] !== "boolean") fail(where, "userConfirmed must be a boolean");
      userConfirmed = rec["userConfirmed"];
    }
    const parsedCall = rec["call"] !== undefined ? parseCall(rec["call"], where + " recovery call") : undefined;
    if (rec["action"] === "retry_same_session" && parsedCall === undefined) {
      fail(where, "retry_same_session requires the call to retry");
    }
    if (SESSION_SWITCH.has(rec["action"]) && rec["policy"] === undefined) {
      fail(where, rec["action"] + " requires a replacement policy");
    }
    if (!SESSION_SWITCH.has(rec["action"]) && rec["policy"] !== undefined) {
      fail(where, rec["action"] + " does not take a replacement policy");
    }
    steps.push({
      kind: "recovery",
      action: rec["action"],
      userConfirmed,
      ...(rec["policy"] !== undefined ? { policy: rec["policy"] } : {}),
      ...(parsedCall ? { call: parsedCall } : {}),
      ...(expect ? { expect } : {}),
    });
  });
  return {
    name: raw["name"],
    ...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
    policy: raw["policy"],
    ...(typeof raw["decimals"] === "number" ? { decimals: raw["decimals"] } : {}),
    ...(raw["amountMode"] === "decimal" || raw["amountMode"] === "atomic" ? { amountMode: raw["amountMode"] } : {}),
    steps,
  };
}

function validatePolicy(
  raw: unknown,
  doc: ScenarioDocument,
  where: string,
): ValidatedSessionPolicy {
  const result = validateSessionPolicy(raw, {
    ...(doc.decimals !== undefined ? { decimals: doc.decimals } : {}),
    ...(doc.amountMode !== undefined ? { amountMode: doc.amountMode } : {}),
  });
  if (!result.ok) {
    const lines = result.issues.map((i) => i.code + (i.path ? " at " + i.path : "") + ": " + i.message);
    throw new ScenarioError(where + ": invalid session policy: " + lines.join("; "));
  }
  return result.policy;
}

interface LastDenial {
  readonly suggestedAction: SuggestedAction;
  readonly spentAtomic: bigint;
}

function checkExpect(
  expect: ScenarioExpectation | undefined,
  actual: { decision?: string; code?: string; reason?: string; outcome?: string; applied?: boolean | undefined },
): string[] {
  if (!expect) return [];
  const failures: string[] = [];
  for (const k of ["decision", "code", "reason", "outcome", "applied"] as const) {
    if (expect[k] !== undefined && expect[k] !== actual[k]) {
      failures.push(k + " expected " + JSON.stringify(expect[k]) + " but got " + JSON.stringify(actual[k]));
    }
  }
  return failures;
}

function callUrl(call: PaymentCall, entryUrl: string | undefined): string | undefined {
  if (typeof call.url === "string") return call.url;
  if (entryUrl !== undefined) return entryUrl;
  const ch = call.challenge as unknown;
  if (isRecord(ch) && typeof ch["resource"] === "string") return ch["resource"];
  if (isRecord(ch) && isRecord(ch["resource"]) && typeof ch["resource"]["url"] === "string") return ch["resource"]["url"];
  return undefined;
}

export function runScenario(doc: ScenarioDocument): ScenarioResult {
  let policy = validatePolicy(doc.policy, doc, "scenario " + doc.name);
  let ledger = new SessionLedger(policy);
  let sessionIndex = 1;
  let lastDenial: LastDenial | undefined;
  const steps: ScenarioStepResult[] = [];
  const codes = new Set<string>();

  const executeCall = (
    parsed: ParsedCall,
    index: number,
    kind: "call" | "recovery",
    extra: Partial<ScenarioStepResult>,
    expect: ScenarioExpectation | undefined,
  ): ScenarioStepResult => {
    const nowMs = parsed.nowMs ?? policy.createdAtMs;
    let outcomeName: string;
    let outcome: LedgerOutcome | undefined;
    let result;
    let charged = false;
    let entry;
    if (parsed.recorded) {
      outcome = ledger.pay(parsed.call, {
        nowMs,
        ...(parsed.caller !== undefined ? { caller: parsed.caller } : {}),
        ...(parsed.idempotencyKey !== undefined ? { idempotencyKey: parsed.idempotencyKey } : {}),
      });
      outcomeName = outcome.outcome;
      result = outcome.result;
      charged = outcome.charged;
      entry = outcome.entry;
    } else {
      outcomeName = "dry_run";
      result = evaluatePaymentCall(policy, parsed.call, {
        nowMs,
        spentAtomic: ledger.spentAtomic,
        ...(parsed.caller !== undefined ? { caller: parsed.caller } : {}),
      });
    }
    const url = callUrl(parsed.call, entry?.url);
    const base = {
      index,
      kind,
      sessionIndex,
      ...(policy.sessionId !== undefined ? { sessionId: policy.sessionId } : {}),
      ...extra,
      outcome: outcomeName,
      charged,
      method: (typeof parsed.call.method === "string" ? parsed.call.method : "GET").toUpperCase(),
      ...(url !== undefined ? { url } : {}),
      nowMs,
      spentAtomic: ledger.spentAtomic.toString(),
      remainingBudgetAtomic: ledger.remainingBudgetAtomic.toString(),
      ...(parsed.challengeIssues.length > 0 ? { challengeIssues: parsed.challengeIssues } : {}),
    };
    if (result.decision === "allow") {
      lastDenial = undefined;
      const failures = checkExpect(expect, { decision: "allow", outcome: outcomeName, applied: extra.applied });
      return {
        ...base,
        decision: "allow",
        amountAtomic: result.amountAtomic.toString(),
        ...(failures.length ? { expectationFailures: failures } : {}),
      };
    }
    codes.add(result.code);
    lastDenial = { suggestedAction: result.recovery.suggestedAction, spentAtomic: ledger.spentAtomic };
    const failures = checkExpect(expect, {
      decision: "deny",
      code: result.code,
      reason: result.details.reason,
      outcome: outcomeName,
      applied: extra.applied,
    });
    return {
      ...base,
      decision: "deny",
      amountAtomic: "0",
      code: result.code,
      reason: result.details.reason,
      message: result.message,
      hint: result.hint,
      suggestedAction: result.recovery.suggestedAction,
      retrySameSession: result.recovery.retrySameSession,
      reauthenticate: result.recovery.reauthenticate,
      requiresUserConfirmation: result.recovery.requiresUserConfirmation,
      ...(result.recovery.suggestedParams !== undefined ? { suggestedParams: result.recovery.suggestedParams } : {}),
      ...(outcome?.outcome === "rejected" ? { rejection: outcome.rejection } : {}),
      ...(failures.length ? { expectationFailures: failures } : {}),
    };
  };

  doc.steps.forEach((step, i) => {
    const index = i + 1;
    if (step.kind === "call") {
      steps.push(executeCall(step.call, index, "call", {}, step.expect));
      return;
    }
    if (lastDenial === undefined) {
      throw new ScenarioError("scenario " + doc.name + " step " + index + ": recovery requires a preceding denial");
    }
    if (step.action === "retry_same_session") {
      steps.push(
        executeCall(step.call!, index, "recovery", { action: step.action, applied: false }, step.expect),
      );
      return;
    }
    if (step.action === "fix_request" || step.action === "choose_other_payment_option") {
      if (step.call === undefined) {
        const failures = checkExpect(step.expect, { applied: true, outcome: "recovery_noted" });
        steps.push({
          index,
          kind: "recovery",
          sessionIndex,
          ...(policy.sessionId !== undefined ? { sessionId: policy.sessionId } : {}),
          action: step.action,
          applied: true,
          outcome: "recovery_noted",
          spentAtomic: ledger.spentAtomic.toString(),
          remainingBudgetAtomic: ledger.remainingBudgetAtomic.toString(),
          ...(failures.length ? { expectationFailures: failures } : {}),
        });
        return;
      }
      steps.push(executeCall(step.call, index, "recovery", { action: step.action, applied: true }, step.expect));
      return;
    }

    // Session replacement, approval, resume, or owner session.
    if (!step.userConfirmed) {
      const failures = checkExpect(step.expect, { applied: false, outcome: "blocked_unconfirmed" });
      steps.push({
        index,
        kind: "recovery",
        sessionIndex,
        ...(policy.sessionId !== undefined ? { sessionId: policy.sessionId } : {}),
        action: step.action,
        applied: false,
        outcome: "blocked_unconfirmed",
        blockedReason: "replacement session requires explicit user confirmation",
        spentAtomic: ledger.spentAtomic.toString(),
        remainingBudgetAtomic: ledger.remainingBudgetAtomic.toString(),
        ...(failures.length ? { expectationFailures: failures } : {}),
      });
      return;
    }
    if ((step.action === "resume_session" || step.action === "wait_for_session_approval") && lastDenial.spentAtomic !== 0n) {
      throw new ScenarioError(
        "scenario " + doc.name + " step " + index + ": " + step.action + " can continue a session only when nothing was spent yet",
      );
    }
    const nextPolicy = validatePolicy(step.policy, doc, "scenario " + doc.name + " step " + index);
    policy = nextPolicy;
    ledger = new SessionLedger(policy);
    sessionIndex += 1;
    lastDenial = undefined;
    if (step.call !== undefined) {
      steps.push(executeCall(step.call, index, "recovery", { action: step.action, applied: true }, step.expect));
      return;
    }
    const failures = checkExpect(step.expect, { applied: true, outcome: "session_replaced" });
    steps.push({
      index,
      kind: "recovery",
      sessionIndex,
      ...(policy.sessionId !== undefined ? { sessionId: policy.sessionId } : {}),
      action: step.action,
      applied: true,
      outcome: "session_replaced",
      spentAtomic: ledger.spentAtomic.toString(),
      remainingBudgetAtomic: ledger.remainingBudgetAtomic.toString(),
      ...(failures.length ? { expectationFailures: failures } : {}),
    });
  });

  const expectationFailures = steps.reduce((n, s) => n + (s.expectationFailures?.length ?? 0), 0);
  const calls = steps.filter((s) => s.decision !== undefined).length;
  return {
    scenario: doc.name,
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    steps,
    summary: {
      steps: steps.length,
      calls,
      recoveries: steps.filter((s) => s.kind === "recovery").length,
      allowed: steps.filter((s) => s.decision === "allow").length,
      denied: steps.filter((s) => s.decision === "deny").length,
      expectationFailures,
      codes: [...codes].sort(),
    },
    ok: expectationFailures === 0,
  };
}

export function renderScenarioGolden(result: ScenarioResult): string {
  return JSON.stringify(result, null, 2) + "\n";
}
