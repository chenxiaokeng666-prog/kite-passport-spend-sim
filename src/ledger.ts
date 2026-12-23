/**
 * Session ledger for Kite Agent Passport spending sessions.
 *
 * A {@link SessionLedger} wraps one validated session policy and keeps the
 * running record of paid calls: every decision, the cumulative spend in the
 * policy's budget units (exact `bigint`), per-asset totals, and the receipts of
 * idempotent payments. Each new payment is evaluated by the Day 3 engine with
 * the ledger's own spent total, so `max_total_amount` is enforced across all
 * payments of the session. Replaying an already recorded payment (same
 * idempotency key and same request) returns the original decision without
 * charging again; reusing a key for a different request is rejected.
 *
 * The ledger is offline bookkeeping: it never signs or pays anything.
 */

import type { NormalizedRequirement } from "./challenge.ts";
import {
  evaluatePaymentCall,
  recoveryGuidance,
  type DenyDecision,
  type EvaluationResult,
  type PaymentCall,
} from "./evaluator.ts";
import { normalizeAsset, normalizeNetwork } from "./normalize.ts";
import { isSessionExpired, type ValidatedSessionPolicy } from "./policy.ts";

/** Options for one ledger payment. */
export interface LedgerPaymentOptions {
  /** Evaluation time in epoch milliseconds. Defaults to `Date.now()`. */
  readonly nowMs?: number;
  /** Identity of the caller, compared with `policy.owner` when that is set. */
  readonly caller?: string;
  /**
   * Idempotency key (payment id / request id). A later payment with the same
   * key and the same request replays the recorded decision.
   */
  readonly idempotencyKey?: string;
}

/** Why a ledger payment was refused before or instead of a policy decision. */
export type LedgerRejectionReason =
  | "idempotency_conflict"
  | "idempotency_key_invalid"
  | "options_invalid"
  | "policy_invalid"
  | "context_invalid";

/** One recorded decision, allowed or denied. */
export interface LedgerEntry {
  /** 1-based position of this entry in the session's decision history. */
  readonly seq: number;
  readonly recordedAtMs: number;
  readonly decision: "allow" | "deny";
  readonly idempotencyKey?: string;
  /** Called URL, when the call carried one. */
  readonly url?: string;
  /** HTTP method, uppercased; defaults to GET like the evaluator. */
  readonly method?: string;
  /** Budget units charged by this entry (0 for denials). */
  readonly amountAtomic: bigint;
  /** Cumulative session spend after this entry, in budget units. */
  readonly spentAfterAtomic: bigint;
  /** Selected payment option, for allowed payments. */
  readonly networkId?: string;
  readonly asset?: string;
  readonly payTo?: string;
  /** Amount in the selected asset's own atomic units, for allowed payments. */
  readonly assetAmountAtomic?: bigint;
  /** Passport error code, for denials. */
  readonly code?: string;
  readonly reason?: string;
  /** Full evaluation result returned for this entry. */
  readonly result: EvaluationResult;
}

/** Receipt of a payment that was allowed and charged. */
export interface LedgerReceipt {
  readonly seq: number;
  readonly recordedAtMs: number;
  readonly idempotencyKey?: string;
  readonly amountAtomic: bigint;
  readonly spentAfterAtomic: bigint;
  readonly remainingBudgetAtomic: bigint;
  readonly networkId: string;
  readonly asset: string;
  readonly payTo: string;
  readonly assetAmountAtomic: bigint;
}

interface LedgerOutcomeBase {
  /** The evaluation result (original one for replays). */
  readonly result: EvaluationResult;
  /** True when the result is a replay of an earlier recorded decision. */
  readonly replayed: boolean;
  /** True when this call charged the session. */
  readonly charged: boolean;
  /** The recorded entry, when the decision was recorded or replayed. */
  readonly entry?: LedgerEntry;
  /** Present when the (original) decision allowed the payment. */
  readonly receipt?: LedgerReceipt;
  readonly spentAtomic: bigint;
  readonly remainingBudgetAtomic: bigint;
}

export interface LedgerRecorded extends LedgerOutcomeBase {
  readonly outcome: "recorded";
  readonly replayed: false;
}

export interface LedgerReplayed extends LedgerOutcomeBase {
  readonly outcome: "replayed";
  readonly replayed: true;
  readonly charged: false;
}

export interface LedgerRejected extends LedgerOutcomeBase {
  readonly outcome: "rejected";
  readonly replayed: false;
  readonly charged: false;
  readonly rejection: LedgerRejectionReason;
  readonly message: string;
  readonly result: DenyDecision;
}

export type LedgerOutcome = LedgerRecorded | LedgerReplayed | LedgerRejected;

/** Cumulative spend for one network/asset pair, in that asset's atomic units. */
export interface AssetTotal {
  readonly networkId: string;
  readonly asset: string;
  readonly spentAtomic: bigint;
  readonly paymentCount: number;
}

/** Session lifecycle as seen by the ledger. */
export type LedgerSessionState = "active" | "expired" | "pending" | "paused" | "revoked";

/** Immutable copy of the ledger state, safe to keep for audits. */
export interface LedgerSnapshot {
  readonly sessionId?: string;
  readonly status: ValidatedSessionPolicy["status"];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly maxTotalAmountAtomic: bigint;
  readonly spentAtomic: bigint;
  readonly remainingBudgetAtomic: bigint;
  /** Number of allowed (charged) payments. */
  readonly paymentCount: number;
  /** Number of recorded denials. */
  readonly deniedCount: number;
  readonly assetTotals: readonly AssetTotal[];
  readonly entries: readonly LedgerEntry[];
}

interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly entry: LedgerEntry;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isValidatedPolicy(value: unknown): value is ValidatedSessionPolicy {
  if (!isRecord(value)) return false;
  return (
    typeof value.maxAmountPerTxAtomic === "bigint" &&
    typeof value.maxTotalAmountAtomic === "bigint" &&
    typeof value.expiresAtMs === "number" &&
    typeof value.status === "string" &&
    Array.isArray(value.assets) &&
    Array.isArray(value.networks) &&
    isRecord(value.executionConstraints)
  );
}

/** Deterministic serialization: sorted keys, bigints tagged, undefined dropped. */
function canonical(value: unknown, seen: Set<object> = new Set()): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "bigint":
      return `{"$bigint":${JSON.stringify(value.toString())}}`;
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value));
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "undefined":
      return "null";
    case "object":
      break;
    default:
      return JSON.stringify(String(value));
  }
  const obj = value as object;
  if (seen.has(obj)) return '"[circular]"';
  seen.add(obj);
  let out: string;
  if (Array.isArray(obj)) {
    out = "[" + obj.map((v) => canonical(v, seen)).join(",") + "]";
  } else {
    const rec = obj as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(rec).sort()) {
      if (rec[key] === undefined) continue;
      parts.push(JSON.stringify(key) + ":" + canonical(rec[key], seen));
    }
    out = "{" + parts.join(",") + "}";
  }
  seen.delete(obj);
  return out;
}

/**
 * Identity of a payment request for idempotency: the URL, method, redirect
 * flag, caller, and the offered payment requirements. Evaluation time is not
 * part of it, so a retry at a later time is still the same payment.
 */
function fingerprintOf(call: PaymentCall, caller: string | undefined): string {
  const c: Record<string, unknown> = isRecord(call) ? call : {};
  return canonical({
    url: c.url,
    method: typeof c.method === "string" ? c.method.toUpperCase() : c.method,
    redirected: c.redirected,
    caller,
    challenge: c.challenge,
    requirements: c.requirements,
    requirement: c.requirement,
  });
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function clone<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function ledgerDenial(reason: LedgerRejectionReason, message: string, nowMs: number): DenyDecision {
  const recovery = recoveryGuidance("session_request_forbidden");
  return {
    decision: "deny",
    code: "session_request_forbidden",
    message,
    hint: recovery.hint,
    recovery,
    evaluatedAtMs: nowMs,
    details: { reason: reason as unknown as DenyDecision["details"]["reason"] },
  };
}

function assetKey(networkId: string, asset: string): { networkId: string; asset: string } {
  const net = normalizeNetwork(networkId);
  const id = net.ok ? net.value.id : networkId;
  const a = normalizeAsset(asset, id);
  return { networkId: id, asset: a.ok ? a.value.id : asset };
}

export class SessionLedger {
  readonly policy: ValidatedSessionPolicy;
  readonly #entries: LedgerEntry[] = [];
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #assets = new Map<string, { networkId: string; asset: string; spentAtomic: bigint; paymentCount: number }>();
  #spent = 0n;
  #payments = 0;
  #denied = 0;

  constructor(policy: ValidatedSessionPolicy) {
    if (!isValidatedPolicy(policy)) {
      throw new TypeError("SessionLedger requires a ValidatedSessionPolicy from validateSessionPolicy");
    }
    this.policy = policy;
  }

  /** Cumulative spend in the policy's budget units. */
  get spentAtomic(): bigint {
    return this.#spent;
  }

  /** Remaining `max_total_amount` budget in budget units (never negative). */
  get remainingBudgetAtomic(): bigint {
    const left = this.policy.maxTotalAmountAtomic - this.#spent;
    return left > 0n ? left : 0n;
  }

  /** Number of allowed (charged) payments. */
  get paymentCount(): number {
    return this.#payments;
  }

  /** Number of recorded denials. */
  get deniedCount(): number {
    return this.#denied;
  }

  /** True when the session lifetime has ended at `nowMs` (`nowMs >= expiresAtMs`). */
  isExpired(nowMs: number = Date.now()): boolean {
    return isSessionExpired(this.policy, nowMs);
  }

  /** Session state at `nowMs`; a non-active status wins over expiry. */
  sessionState(nowMs: number = Date.now()): LedgerSessionState {
    if (this.policy.status !== "active") return this.policy.status;
    return this.isExpired(nowMs) ? "expired" : "active";
  }

  /** Cumulative spend per network/asset, in each asset's own atomic units. */
  assetTotals(): readonly AssetTotal[] {
    return [...this.#assets.values()].map((a) => ({ ...a }));
  }

  /** Deep-frozen copy of every recorded entry, oldest first. */
  entries(): readonly LedgerEntry[] {
    return clone(this.#entries);
  }

  /** Deep-frozen copy of the whole ledger state. */
  snapshot(): LedgerSnapshot {
    return deepFreeze({
      ...(this.policy.sessionId !== undefined ? { sessionId: this.policy.sessionId } : {}),
      status: this.policy.status,
      createdAtMs: this.policy.createdAtMs,
      expiresAtMs: this.policy.expiresAtMs,
      maxTotalAmountAtomic: this.policy.maxTotalAmountAtomic,
      spentAtomic: this.#spent,
      remainingBudgetAtomic: this.remainingBudgetAtomic,
      paymentCount: this.#payments,
      deniedCount: this.#denied,
      assetTotals: this.assetTotals(),
      entries: structuredClone(this.#entries),
    });
  }

  /**
   * Evaluates and, when allowed, charges one paid call.
   *
   * With an `idempotencyKey`, a recorded key is looked up first: the same
   * request replays the original decision (allowed or denied) without
   * charging again, even after the session has expired; a different request
   * is rejected with `idempotency_conflict`. Without a recorded key, the call
   * is evaluated against the current spent total and the decision is recorded.
   */
  pay(call: PaymentCall, options: LedgerPaymentOptions = {}): LedgerOutcome {
    const opts: Record<string, unknown> = isRecord(options) ? options : {};
    const nowRaw = opts.nowMs;
    const nowMs =
      typeof nowRaw === "number" && Number.isSafeInteger(nowRaw) && nowRaw >= 0 ? nowRaw : Date.now();

    if (!isRecord(options)) {
      return this.#reject("options_invalid", "ledger payment options must be an object", nowMs);
    }
    const keyRaw = opts.idempotencyKey;
    let key: string | undefined;
    if (keyRaw !== undefined) {
      if (typeof keyRaw !== "string" || keyRaw.length === 0 || keyRaw.trim() !== keyRaw) {
        return this.#reject(
          "idempotency_key_invalid",
          "idempotencyKey must be a non-empty string without leading or trailing whitespace",
          nowMs,
        );
      }
      key = keyRaw;
    }
    const callerRaw = opts.caller ?? (isRecord(call) ? call.caller : undefined);
    const caller = typeof callerRaw === "string" ? callerRaw : undefined;
    const fingerprint = key !== undefined ? fingerprintOf(call, caller) : "";

    if (key !== undefined) {
      const prior = this.#idempotency.get(key);
      if (prior !== undefined) {
        if (prior.fingerprint !== fingerprint) {
          return this.#reject(
            "idempotency_conflict",
            `idempotencyKey ${JSON.stringify(key)} was already used for a different payment request`,
            nowMs,
          );
        }
        const entry = clone(prior.entry);
        return {
          outcome: "replayed",
          result: entry.result,
          replayed: true,
          charged: false,
          entry,
          ...(entry.decision === "allow" ? { receipt: this.#receiptOf(entry) } : {}),
          spentAtomic: this.#spent,
          remainingBudgetAtomic: this.remainingBudgetAtomic,
        };
      }
    }

    const result = evaluatePaymentCall(this.policy, call, {
      ...(nowRaw !== undefined ? { nowMs: nowRaw as number } : {}),
      ...(opts.caller !== undefined ? { caller: opts.caller as string } : {}),
      spentAtomic: this.#spent,
    });

    // An invalid evaluation context is a caller bug, not a session decision:
    // report it without recording it or binding the idempotency key.
    if (result.decision === "deny" && result.details.reason === "context_invalid") {
      return {
        outcome: "rejected",
        rejection: "context_invalid",
        message: result.message,
        result,
        replayed: false,
        charged: false,
        spentAtomic: this.#spent,
        remainingBudgetAtomic: this.remainingBudgetAtomic,
      };
    }

    const entry = this.#record(call, result, key);
    if (key !== undefined) this.#idempotency.set(key, { fingerprint, entry });
    const frozen = clone(entry);
    return {
      outcome: "recorded",
      result: frozen.result,
      replayed: false,
      charged: entry.decision === "allow",
      entry: frozen,
      ...(entry.decision === "allow" ? { receipt: this.#receiptOf(entry) } : {}),
      spentAtomic: this.#spent,
      remainingBudgetAtomic: this.remainingBudgetAtomic,
    };
  }

  #reject(rejection: LedgerRejectionReason, message: string, nowMs: number): LedgerRejected {
    return {
      outcome: "rejected",
      rejection,
      message,
      result: ledgerDenial(rejection, message, nowMs),
      replayed: false,
      charged: false,
      spentAtomic: this.#spent,
      remainingBudgetAtomic: this.remainingBudgetAtomic,
    };
  }

  #record(call: PaymentCall, evaluated: EvaluationResult, key: string | undefined): LedgerEntry {
    // Keep our own copy so later caller mutations cannot rewrite audit history.
    const result = structuredClone(evaluated);
    const c: Record<string, unknown> = isRecord(call) ? call : {};
    const base = {
      seq: this.#entries.length + 1,
      recordedAtMs: result.evaluatedAtMs,
      ...(key !== undefined ? { idempotencyKey: key } : {}),
      ...(typeof c.url === "string" ? { url: c.url } : {}),
      ...(typeof c.method === "string"
        ? { method: c.method.toUpperCase() }
        : c.url !== undefined
          ? { method: "GET" }
          : {}),
    };
    let entry: LedgerEntry;
    if (result.decision === "allow") {
      const req: NormalizedRequirement = result.selectedRequirement;
      this.#spent = result.projectedSpentAtomic;
      this.#payments++;
      const ids = assetKey(req.networkId ?? req.network, req.asset);
      const mapKey = ids.networkId + "|" + ids.asset;
      const prev = this.#assets.get(mapKey);
      const native = typeof req.amountAtomic === "bigint" ? req.amountAtomic : 0n;
      this.#assets.set(mapKey, {
        ...ids,
        spentAtomic: (prev?.spentAtomic ?? 0n) + native,
        paymentCount: (prev?.paymentCount ?? 0) + 1,
      });
      entry = {
        ...base,
        decision: "allow",
        amountAtomic: result.amountAtomic,
        spentAfterAtomic: this.#spent,
        networkId: ids.networkId,
        asset: ids.asset,
        payTo: req.payTo,
        assetAmountAtomic: native,
        result,
      };
    } else {
      this.#denied++;
      entry = {
        ...base,
        decision: "deny",
        amountAtomic: 0n,
        spentAfterAtomic: this.#spent,
        code: result.code,
        reason: result.details.reason,
        result,
      };
    }
    this.#entries.push(entry);
    return entry;
  }

  #receiptOf(entry: LedgerEntry): LedgerReceipt {
    return deepFreeze({
      seq: entry.seq,
      recordedAtMs: entry.recordedAtMs,
      ...(entry.idempotencyKey !== undefined ? { idempotencyKey: entry.idempotencyKey } : {}),
      amountAtomic: entry.amountAtomic,
      spentAfterAtomic: entry.spentAfterAtomic,
      remainingBudgetAtomic:
        this.policy.maxTotalAmountAtomic > entry.spentAfterAtomic
          ? this.policy.maxTotalAmountAtomic - entry.spentAfterAtomic
          : 0n,
      networkId: entry.networkId ?? "",
      asset: entry.asset ?? "",
      payTo: entry.payTo ?? "",
      assetAmountAtomic: entry.assetAmountAtomic ?? 0n,
    });
  }
}
