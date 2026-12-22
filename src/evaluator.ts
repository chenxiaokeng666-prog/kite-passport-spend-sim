/**
 * Evaluation engine for Kite Agent Passport spending sessions.
 *
 * Given a validated session policy, the HTTP call an agent wants to make, and
 * an x402 requirement (or a whole parsed challenge), the engine decides
 * allow/deny. Denials carry the Passport error codes documented at
 * https://docs.gokite.ai/reference/error-codes plus structured recovery
 * guidance. The engine is pure and offline: it never signs or pays anything.
 */

import { parseChallengeObject, type NormalizedRequirement, type ParsedChallenge } from "./challenge.ts";
import { findAsset } from "./networks.ts";
import {
  normalizeAsset,
  normalizeNetwork,
  parseAtomicAmount,
  UINT256_MAX,
} from "./normalize.ts";
import {
  isSessionExpired,
  pathHasPrefix,
  type AllowedEndpoint,
  type PolicyAsset,
  type ValidatedSessionPolicy,
} from "./policy.ts";

export type PassportErrorCode =
  | "session_rule_exceeded"
  | "session_total_exceeded"
  | "session_endpoint_forbidden"
  | "session_asset_forbidden"
  | "session_forbidden"
  | "session_owner_forbidden"
  | "payment_target_forbidden"
  | "payment_redirect_not_allowed"
  | "session_request_forbidden";

export const PASSPORT_ERROR_CODES: readonly PassportErrorCode[] = [
  "session_rule_exceeded",
  "session_total_exceeded",
  "session_endpoint_forbidden",
  "session_asset_forbidden",
  "session_forbidden",
  "session_owner_forbidden",
  "payment_target_forbidden",
  "payment_redirect_not_allowed",
  "session_request_forbidden",
];

export type SuggestedAction =
  | "request_new_session"
  | "wait_for_session_approval"
  | "resume_session"
  | "use_owner_session"
  | "fix_request"
  | "choose_other_payment_option";

/** Recovery guidance an agent follows after a Passport refusal. */
export interface RecoveryGuidance {
  readonly code: PassportErrorCode;
  readonly hint: string;
  /** A replacement session needs the user's explicit confirmation first. */
  readonly requiresUserConfirmation: true;
  readonly retrySameSession: false;
  readonly reauthenticate: false;
  readonly suggestedAction: SuggestedAction;
  /** Session parameters to propose to the user, in Passport snake_case. */
  readonly suggestedParams?: Readonly<Record<string, string | readonly string[] | boolean>>;
}

interface GuidanceTemplate {
  readonly hint: string;
  readonly suggestedAction: SuggestedAction;
}

const GUIDANCE: Readonly<Record<PassportErrorCode, GuidanceTemplate>> = {
  session_rule_exceeded: {
    hint: "This payment exceeds the session's max_amount_per_tx. Do not retry it on this session and do not re-authenticate. Show the user the proposed session parameters, wait for explicit confirmation, then request a new session with a higher max_amount_per_tx.",
    suggestedAction: "request_new_session",
  },
  session_total_exceeded: {
    hint: "This payment would exceed the session's max_total_amount budget. Do not retry it on this session and do not re-authenticate. Show the user the proposed session parameters, wait for explicit confirmation, then request a new session with enough budget for the remaining work.",
    suggestedAction: "request_new_session",
  },
  session_endpoint_forbidden: {
    hint: "This endpoint is outside the session's execution_constraints. Do not retry it on this session and do not re-authenticate. Show the user the proposed session parameters, wait for explicit confirmation, then request a new session whose scope includes this endpoint.",
    suggestedAction: "request_new_session",
  },
  session_asset_forbidden: {
    hint: "This payment uses an asset or network the session does not allow. Check this hint, do not re-authenticate, and do not retry on this session. If another offered payment option is allowed, use it; otherwise show the user the proposed session parameters, wait for explicit confirmation, then request a new session that allows this asset and network.",
    suggestedAction: "request_new_session",
  },
  session_forbidden: {
    hint: "The session cannot pay right now because it is not active (pending approval, paused, revoked, or expired). Check this hint and do not re-authenticate. Wait for approval if it is pending, or show the user the proposed session parameters, wait for explicit confirmation, then request a new session.",
    suggestedAction: "request_new_session",
  },
  session_owner_forbidden: {
    hint: "The caller is not the owner of this session. Do not retry with this session and do not re-authenticate. Use a session that belongs to this owner, or show the user the proposed session parameters, wait for explicit confirmation, then request a new session.",
    suggestedAction: "use_owner_session",
  },
  payment_target_forbidden: {
    hint: "The payment recipient (payTo) is not in the session's allowed payees. Do not retry on this session and do not re-authenticate. Verify the recipient; if it is legitimate, show the user the proposed session parameters, wait for explicit confirmation, then request a new session that allows this payee.",
    suggestedAction: "request_new_session",
  },
  payment_redirect_not_allowed: {
    hint: "The paid request was redirected and the session does not allow redirects. Do not retry on this session and do not re-authenticate. Call the final URL directly if the session scope allows it, or show the user the proposed session parameters, wait for explicit confirmation, then request a new session that allows redirects.",
    suggestedAction: "request_new_session",
  },
  session_request_forbidden: {
    hint: "The payment request is malformed or incomplete (for example an unparseable URL, an empty accepts list, or an invalid amount). Check this hint, fix the request, and do not re-authenticate.",
    suggestedAction: "fix_request",
  },
};

/** Returns the documented recovery guidance for a Passport error code. */
export function recoveryGuidance(
  code: PassportErrorCode,
  suggestedParams?: RecoveryGuidance["suggestedParams"],
  suggestedAction?: SuggestedAction,
): RecoveryGuidance {
  const template = GUIDANCE[code];
  return {
    code,
    hint: template.hint,
    requiresUserConfirmation: true,
    retrySameSession: false,
    reauthenticate: false,
    suggestedAction: suggestedAction ?? template.suggestedAction,
    ...(suggestedParams !== undefined ? { suggestedParams } : {}),
  };
}

/** The HTTP call the agent wants to pay for, plus optional challenge data. */
export interface PaymentCall {
  /** Absolute URL being called. Falls back to the challenge resource URL. */
  readonly url?: string;
  /** HTTP method. Defaults to GET. */
  readonly method?: string;
  /** True when the response was reached through an HTTP redirect. */
  readonly redirected?: boolean;
  /** Identity of the caller, compared with `policy.owner` when that is set. */
  readonly caller?: string;
  /** A parsed challenge, used by {@link evaluatePaymentCall}. */
  readonly challenge?: ParsedChallenge | ChallengeLike;
  /** Requirements, used by {@link evaluatePaymentCall} when no challenge is given. */
  readonly requirements?: readonly NormalizedRequirement[];
  /** A single requirement, used by {@link evaluatePaymentCall}. */
  readonly requirement?: NormalizedRequirement;
}

/** Minimal challenge shape: an object with `accepts` or `requirements`. */
export interface ChallengeLike {
  readonly accepts?: readonly unknown[];
  readonly requirements?: readonly NormalizedRequirement[];
  readonly resource?: string;
}

export interface EvaluationContext {
  /** Evaluation time in epoch milliseconds. Defaults to `Date.now()`. */
  readonly nowMs?: number;
  /** Amount already spent in this session, atomic units. Defaults to 0. */
  readonly spentAtomic?: bigint | string | number;
  /** Identity of the caller, compared with `policy.owner` when that is set. */
  readonly caller?: string;
  /** Alias of {@link caller}. */
  readonly owner?: string;
}

export type DenialReason =
  | "session_revoked"
  | "session_paused"
  | "session_pending"
  | "session_expired"
  | "owner_mismatch"
  | "owner_missing"
  | "redirect_not_allowed"
  | "url_missing"
  | "url_invalid"
  | "method_invalid"
  | "endpoint_not_allowed"
  | "host_not_allowed"
  | "path_not_allowed"
  | "method_not_allowed"
  | "challenge_invalid"
  | "accepts_empty"
  | "amount_invalid"
  | "network_invalid"
  | "network_not_allowed"
  | "asset_invalid"
  | "asset_not_allowed"
  | "pay_to_invalid"
  | "pay_to_not_allowed"
  | "per_tx_limit_exceeded"
  | "total_limit_exceeded"
  | "context_invalid"
  | "policy_invalid";

export interface EvaluationDetails {
  readonly reason: DenialReason;
  readonly sessionId?: string;
  readonly status?: string;
  readonly url?: string;
  readonly method?: string;
  readonly requirementIndex?: number;
  readonly network?: string;
  readonly asset?: string;
  readonly payTo?: string;
  /** Atomic amounts as decimal strings. */
  readonly amountAtomic?: string;
  readonly limitAtomic?: string;
  readonly spentAtomic?: string;
  readonly projectedSpentAtomic?: string;
  readonly remainingBudgetAtomic?: string;
  readonly expiresAtMs?: number;
  readonly expectedOwner?: string;
  readonly caller?: string;
}

export interface OptionRejection {
  /** Index of the requirement inside the challenge's `accepts[]`. */
  readonly index: number;
  readonly code: PassportErrorCode;
  readonly reason: DenialReason;
  readonly message: string;
}

export interface AllowDecision {
  readonly decision: "allow";
  readonly selectedRequirement: NormalizedRequirement;
  readonly amountAtomic: bigint;
  readonly previousSpentAtomic: bigint;
  readonly projectedSpentAtomic: bigint;
  readonly remainingBudgetAtomic: bigint;
  readonly evaluatedAtMs: number;
  /** Rejections of earlier options that were skipped before this one. */
  readonly optionRejections?: readonly OptionRejection[];
}

export interface DenyDecision {
  readonly decision: "deny";
  readonly code: PassportErrorCode;
  readonly message: string;
  readonly hint: string;
  readonly recovery: RecoveryGuidance;
  readonly evaluatedAtMs: number;
  readonly details: EvaluationDetails;
  /** Present when a challenge with `accepts[]` options was evaluated. */
  readonly optionRejections?: readonly OptionRejection[];
}

export type EvaluationResult = AllowDecision | DenyDecision;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface Denial {
  readonly code: PassportErrorCode;
  readonly reason: DenialReason;
  readonly message: string;
  readonly details?: Partial<EvaluationDetails>;
  readonly suggestedParams?: RecoveryGuidance["suggestedParams"];
  readonly suggestedAction?: SuggestedAction;
}

function deny(
  code: PassportErrorCode,
  reason: DenialReason,
  message: string,
  details?: Partial<EvaluationDetails>,
  extra?: { suggestedParams?: RecoveryGuidance["suggestedParams"]; suggestedAction?: SuggestedAction },
): Denial {
  return {
    code,
    reason,
    message,
    ...(details ? { details } : {}),
    ...(extra?.suggestedParams ? { suggestedParams: extra.suggestedParams } : {}),
    ...(extra?.suggestedAction ? { suggestedAction: extra.suggestedAction } : {}),
  };
}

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

function sameOwner(a: string, b: string): boolean {
  const evm = /^0x[0-9a-fA-F]{40}$/;
  if (evm.test(a) && evm.test(b)) return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

interface ResolvedContext {
  readonly nowMs: number;
  readonly spentAtomic: bigint;
  readonly caller?: string;
  readonly problem?: Denial;
}

function resolveContext(call: PaymentCall | undefined, context: EvaluationContext | undefined): ResolvedContext {
  const nowRaw = context?.nowMs;
  const nowMs = nowRaw === undefined ? Date.now() : nowRaw;
  const caller = context?.caller ?? context?.owner ?? call?.caller;
  let spent = 0n;
  let problem: Denial | undefined;
  if (typeof nowMs !== "number" || !Number.isSafeInteger(nowMs) || nowMs < 0) {
    problem = deny("session_request_forbidden", "context_invalid", "context.nowMs must be a non-negative safe integer");
  }
  const spentRaw = context?.spentAtomic;
  if (spentRaw !== undefined) {
    const parsed =
      typeof spentRaw === "number"
        ? Number.isSafeInteger(spentRaw) && spentRaw >= 0
          ? { ok: true as const, value: BigInt(spentRaw) }
          : { ok: false as const }
        : parseAtomicAmount(spentRaw);
    if (parsed.ok) spent = parsed.value;
    else if (!problem) {
      problem = deny("session_request_forbidden", "context_invalid", "context.spentAtomic must be a non-negative atomic amount");
    }
  }
  return {
    nowMs: typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : 0,
    spentAtomic: spent,
    ...(typeof caller === "string" ? { caller } : {}),
    ...(problem ? { problem } : {}),
  };
}

function toDeny(d: Denial, policy: unknown, evaluatedAtMs: number, rejections?: readonly OptionRejection[]): DenyDecision {
  const recovery = recoveryGuidance(d.code, d.suggestedParams, d.suggestedAction);
  const sessionId = isRecord(policy) && typeof policy.sessionId === "string" ? policy.sessionId : undefined;
  return {
    decision: "deny",
    code: d.code,
    message: d.message,
    hint: recovery.hint,
    recovery,
    evaluatedAtMs,
    details: {
      reason: d.reason,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(d.details ?? {}),
    },
    ...(rejections !== undefined ? { optionRejections: rejections } : {}),
  };
}

// ---------------------------------------------------------------------------
// Session-level checks (independent of the payment option)
// ---------------------------------------------------------------------------

function checkSessionState(policy: ValidatedSessionPolicy, nowMs: number): Denial | undefined {
  if (policy.status === "revoked" || policy.status === "paused" || policy.status === "pending") {
    const action: SuggestedAction =
      policy.status === "pending"
        ? "wait_for_session_approval"
        : policy.status === "paused"
          ? "resume_session"
          : "request_new_session";
    return deny(
      "session_forbidden",
      ("session_" + policy.status) as DenialReason,
      `session is ${policy.status}`,
      { status: policy.status },
      { suggestedAction: action },
    );
  }
  if (policy.status !== "active") {
    return deny("session_forbidden", "session_revoked", `session status ${String(policy.status)} is not active`, {
      status: String(policy.status),
    });
  }
  if (isSessionExpired(policy, nowMs)) {
    return deny(
      "session_forbidden",
      "session_expired",
      `session expired at ${policy.expiresAtMs} (evaluated at ${nowMs})`,
      { status: policy.status, expiresAtMs: policy.expiresAtMs },
    );
  }
  return undefined;
}

function checkOwner(policy: ValidatedSessionPolicy, caller: string | undefined): Denial | undefined {
  if (policy.owner === undefined) return undefined;
  if (caller === undefined) {
    return deny("session_owner_forbidden", "owner_missing", "session is bound to an owner but the caller is unknown", {
      expectedOwner: policy.owner,
    });
  }
  if (!sameOwner(policy.owner, caller)) {
    return deny("session_owner_forbidden", "owner_mismatch", "caller does not own this session", {
      expectedOwner: policy.owner,
      caller,
    });
  }
  return undefined;
}

interface ResolvedTarget {
  readonly url: URL;
  readonly method: string;
  readonly rawUrl: string;
}

function challengeResource(call: PaymentCall): string | undefined {
  const ch = call.challenge;
  if (isRecord(ch) && typeof ch.resource === "string") return ch.resource;
  return undefined;
}

function resolveTarget(
  call: PaymentCall,
  requirement: NormalizedRequirement | undefined,
): ResolvedTarget | Denial {
  const raw = call.url ?? challengeResource(call) ?? requirement?.resource;
  const methodRaw = call.method ?? "GET";
  if (typeof methodRaw !== "string" || !/^[A-Za-z]+$/.test(methodRaw)) {
    return deny("session_request_forbidden", "method_invalid", "call.method must be an HTTP method");
  }
  const method = methodRaw.toUpperCase();
  if (raw === undefined) return { url: new URL("https://invalid.invalid/"), method, rawUrl: "" };
  if (typeof raw !== "string" || raw.length === 0) {
    return deny("session_request_forbidden", "url_invalid", "call.url must be a non-empty string");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return deny("session_request_forbidden", "url_invalid", `call.url "${raw}" is not an absolute URL`, { url: raw });
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") {
    return deny("session_request_forbidden", "url_invalid", `call.url "${raw}" must be an http(s) URL without credentials`, {
      url: raw,
    });
  }
  return { url, method, rawUrl: raw };
}

function hostMatches(pattern: { host: string; wildcard: boolean; suffix?: string }, url: URL): boolean {
  if (!pattern.wildcard) {
    return pattern.host.includes(":") ? url.host === pattern.host : url.hostname === pattern.host;
  }
  const suffix = pattern.suffix ?? pattern.host;
  if (suffix.includes(":")) {
    return url.host.endsWith("." + suffix) && url.host.length > suffix.length + 1;
  }
  return url.hostname.endsWith("." + suffix) && url.hostname.length > suffix.length + 1;
}

function endpointMatches(e: AllowedEndpoint, url: URL, method: string): boolean {
  if (e.origin !== url.origin) return false;
  if (e.method !== undefined && e.method !== method) return false;
  if (e.match === "exact") {
    const a = e.path.length > 1 && e.path.endsWith("/") ? e.path.slice(0, -1) : e.path;
    const b = url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
    return a === b;
  }
  return pathHasPrefix(url.pathname, e.path);
}

function checkEndpoint(
  policy: ValidatedSessionPolicy,
  call: PaymentCall,
  requirement: NormalizedRequirement | undefined,
): Denial | undefined {
  const c = policy.executionConstraints;
  if (call.redirected === true && !c.allowRedirects) {
    return deny("payment_redirect_not_allowed", "redirect_not_allowed", "request was redirected and the session does not allow redirects", undefined, {
      suggestedParams: { allow_redirects: true },
    });
  }
  const target = resolveTarget(call, requirement);
  if ("code" in target) return target;
  const constrained =
    c.allowedEndpoints.length > 0 ||
    c.allowedHosts.length > 0 ||
    c.allowedPaths.length > 0 ||
    c.allowedMethods.length > 0;
  if (target.rawUrl === "") {
    if (c.allowedEndpoints.length > 0 || c.allowedHosts.length > 0 || c.allowedPaths.length > 0) {
      return deny("session_request_forbidden", "url_missing", "the session restricts endpoints but the call has no URL");
    }
    if (c.allowedMethods.length > 0 && !c.allowedMethods.includes(target.method)) {
      return deny("session_endpoint_forbidden", "method_not_allowed", `method ${target.method} is not allowed by the session`, {
        method: target.method,
      }, { suggestedParams: { allowed_methods: [target.method] } });
    }
    return undefined;
  }
  if (!constrained) return undefined;
  const { url, method } = target;
  const info = { url: target.rawUrl, method };
  if (c.allowedEndpoints.length > 0 && !c.allowedEndpoints.some((e) => endpointMatches(e, url, method))) {
    return deny("session_endpoint_forbidden", "endpoint_not_allowed", `${method} ${url.origin}${url.pathname} is not an allowed endpoint`, info, {
      suggestedParams: { allowed_endpoints: [url.origin + url.pathname] },
    });
  }
  if (c.allowedHosts.length > 0 && !c.allowedHosts.some((h) => hostMatches(h, url))) {
    return deny("session_endpoint_forbidden", "host_not_allowed", `host ${url.host} is not allowed by the session`, info, {
      suggestedParams: { allowed_hosts: [url.host] },
    });
  }
  if (
    c.allowedPaths.length > 0 &&
    !c.allowedPaths.some((p) => (p.match === "exact" ? url.pathname === p.path : pathHasPrefix(url.pathname, p.path)))
  ) {
    return deny("session_endpoint_forbidden", "path_not_allowed", `path ${url.pathname} is not allowed by the session`, info, {
      suggestedParams: { allowed_paths: [url.pathname] },
    });
  }
  if (c.allowedMethods.length > 0 && !c.allowedMethods.includes(method)) {
    return deny("session_endpoint_forbidden", "method_not_allowed", `method ${method} is not allowed by the session`, info, {
      suggestedParams: { allowed_methods: [method] },
    });
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Requirement checks
// ---------------------------------------------------------------------------

function assetAllowed(
  assets: readonly PolicyAsset[],
  assetId: string,
  symbol: string | undefined,
  networkId: string,
): boolean {
  return assets.some((a) => {
    if (a.kind === "symbol") {
      return symbol !== undefined && a.symbol !== undefined && a.symbol.toLowerCase() === symbol.toLowerCase();
    }
    if (a.networkId !== undefined && a.networkId !== networkId) return false;
    return a.id === assetId;
  });
}

function decimalOf(atomic: bigint, decimals: number): string {
  if (decimals === 0) return atomic.toString();
  const padded = atomic.toString().padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals);
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole;
}

/**
 * Converts a requirement amount into the policy's budget units
 * (`policy.decimals`). Known assets with different decimals are rescaled;
 * a remainder is rounded up so a limit can never be exceeded by rounding.
 * Unknown assets are assumed to use the policy decimals.
 */
function toBudgetUnits(amount: bigint, assetDecimals: number | undefined, policyDecimals: number): bigint {
  if (assetDecimals === undefined || assetDecimals === policyDecimals) return amount;
  if (assetDecimals < policyDecimals) return amount * 10n ** BigInt(policyDecimals - assetDecimals);
  const divisor = 10n ** BigInt(assetDecimals - policyDecimals);
  return (amount + divisor - 1n) / divisor;
}

/**
 * Accepts raw `accepts[]` entries (which carry `amount` or
 * `maxAmountRequired` instead of `amountAtomic`) by normalizing them the
 * same way the Day 1 parser does. Returns undefined when the entry is not a
 * valid requirement.
 */
function normalizeRawOption(option: unknown, position: number): NormalizedRequirement | undefined {
  if (!isRecord(option)) return undefined;
  if (typeof option.amountAtomic === "bigint") return option as unknown as NormalizedRequirement;
  const entry: Record<string, unknown> = {};
  for (const key of ["scheme", "network", "asset", "payTo", "maxTimeoutSeconds"]) {
    if (option[key] !== undefined) entry[key] = option[key];
  }
  const amount = option.maxAmountRequired ?? option.amount;
  if (amount !== undefined) entry.maxAmountRequired = amount;
  if (typeof option.resource === "string") entry.resource = option.resource;
  const parsed = parseChallengeObject({ x402Version: 1, accepts: [entry] });
  const found = parsed.challenge?.requirements[0];
  if (!found) return undefined;
  return { ...found, index: typeof option.index === "number" ? option.index : position };
}

function checkRequirement(
  policy: ValidatedSessionPolicy,
  requirement: unknown,
  spent: bigint,
): Denial | { readonly amount: bigint } {
  if (!isRecord(requirement)) {
    return deny("session_request_forbidden", "challenge_invalid", "requirement must be an object");
  }
  const req = requirement as unknown as NormalizedRequirement;
  const indexDetail = typeof req.index === "number" ? { requirementIndex: req.index } : {};

  const amount = typeof req.amountAtomic === "bigint" ? req.amountAtomic : undefined;
  if (amount === undefined || amount <= 0n || amount > UINT256_MAX) {
    return deny("session_request_forbidden", "amount_invalid", "requirement amount must be a positive uint256 bigint", indexDetail);
  }
  if (typeof req.amount === "string" && req.amount !== amount.toString()) {
    return deny("session_request_forbidden", "amount_invalid", "requirement amount and amountAtomic disagree", indexDetail);
  }

  const net = normalizeNetwork(req.networkId ?? req.network);
  if (!net.ok) {
    return deny("session_request_forbidden", "network_invalid", `requirement network is invalid: ${net.message}`, indexDetail);
  }
  const networkId = net.value.id;
  const asset = normalizeAsset(req.asset, networkId);
  if (!asset.ok) {
    return deny("session_request_forbidden", "asset_invalid", `requirement asset is invalid: ${asset.message}`, {
      ...indexDetail,
      network: networkId,
    });
  }
  const profile = asset.value.profile ?? findAsset(net.value.profile, asset.value.id);
  const symbol = asset.value.symbol ?? profile?.symbol ?? req.assetProfile?.symbol;
  const assetDecimals = asset.value.decimals ?? profile?.decimals ?? req.assetProfile?.decimals;
  const budgetAmount = toBudgetUnits(amount, assetDecimals, policy.decimals);

  if (policy.networks.length > 0 && !policy.networks.some((n) => n.id === networkId)) {
    return deny("session_asset_forbidden", "network_not_allowed", `network ${networkId} is not allowed by the session`, {
      ...indexDetail,
      network: networkId,
      asset: asset.value.id,
    }, { suggestedParams: { networks: [networkId] } });
  }
  if (policy.assets.length > 0 && !assetAllowed(policy.assets, asset.value.id, symbol, networkId)) {
    return deny("session_asset_forbidden", "asset_not_allowed", `asset ${symbol ?? asset.value.id} on ${networkId} is not allowed by the session`, {
      ...indexDetail,
      network: networkId,
      asset: asset.value.id,
    }, { suggestedParams: { assets: [symbol ?? asset.value.id] } });
  }

  const payees = policy.executionConstraints.allowedPayTo;
  if (payees.length > 0) {
    const payTo = req.payTo;
    if (typeof payTo !== "string" || payTo.length === 0) {
      return deny("session_request_forbidden", "pay_to_invalid", "requirement payTo is missing", indexDetail);
    }
    const family = net.value.family;
    const id = family === "eip155" || /^0x[0-9a-fA-F]{40}$/.test(payTo) ? payTo.toLowerCase() : payTo;
    if (!payees.some((p) => p.id === id)) {
      return deny("payment_target_forbidden", "pay_to_not_allowed", `payTo ${payTo} is not an allowed payment recipient`, {
        ...indexDetail,
        payTo,
      }, { suggestedParams: { allowed_pay_to: [payTo] } });
    }
  }

  const amountText = amount.toString();
  const budgetText = budgetAmount.toString();
  if (budgetAmount > policy.maxAmountPerTxAtomic) {
    return deny(
      "session_rule_exceeded",
      "per_tx_limit_exceeded",
      `amount ${amountText} exceeds max_amount_per_tx ${policy.maxAmountPerTxAtomic}`,
      {
        ...indexDetail,
        amountAtomic: budgetText,
        limitAtomic: policy.maxAmountPerTxAtomic.toString(),
      },
      { suggestedParams: { max_amount_per_tx: decimalOf(budgetAmount, policy.decimals) } },
    );
  }
  const projected = spent + budgetAmount;
  if (projected > policy.maxTotalAmountAtomic) {
    const needed = projected;
    return deny(
      "session_total_exceeded",
      "total_limit_exceeded",
      `spent ${spent} + amount ${amountText} exceeds max_total_amount ${policy.maxTotalAmountAtomic}`,
      {
        ...indexDetail,
        amountAtomic: budgetText,
        limitAtomic: policy.maxTotalAmountAtomic.toString(),
        spentAtomic: spent.toString(),
        projectedSpentAtomic: projected.toString(),
        remainingBudgetAtomic:
          policy.maxTotalAmountAtomic > spent ? (policy.maxTotalAmountAtomic - spent).toString() : "0",
      },
      { suggestedParams: { max_total_amount: decimalOf(needed, policy.decimals) } },
    );
  }
  return { amount: budgetAmount };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function sessionLevel(
  policy: ValidatedSessionPolicy,
  call: PaymentCall,
  requirement: NormalizedRequirement | undefined,
  ctx: ResolvedContext,
): Denial | undefined {
  return (
    ctx.problem ??
    checkSessionState(policy, ctx.nowMs) ??
    checkOwner(policy, ctx.caller) ??
    checkEndpoint(policy, call, requirement)
  );
}

function allow(
  requirement: NormalizedRequirement,
  amount: bigint,
  spent: bigint,
  policy: ValidatedSessionPolicy,
  nowMs: number,
  rejections?: readonly OptionRejection[],
): AllowDecision {
  const projected = spent + amount;
  return {
    decision: "allow",
    selectedRequirement: requirement,
    amountAtomic: amount,
    previousSpentAtomic: spent,
    projectedSpentAtomic: projected,
    remainingBudgetAtomic: policy.maxTotalAmountAtomic - projected,
    evaluatedAtMs: nowMs,
    ...(rejections !== undefined && rejections.length > 0 ? { optionRejections: rejections } : {}),
  };
}

/**
 * Evaluates one normalized x402 requirement against a session policy.
 *
 * Checks run in this order: session state and expiry, owner, redirects,
 * endpoint constraints, requirement validity, network and asset allowlists,
 * payTo allowlist, per-transaction limit, cumulative total limit.
 */
export function evaluateRequirement(
  policy: ValidatedSessionPolicy,
  call: PaymentCall,
  requirement: NormalizedRequirement,
  context?: EvaluationContext,
): EvaluationResult {
  const safeCall: PaymentCall = isRecord(call) ? call : {};
  const ctx = resolveContext(isRecord(call) ? call : undefined, context);
  if (!isValidatedPolicy(policy)) {
    return toDeny(
      deny("session_request_forbidden", "policy_invalid", "policy must be a ValidatedSessionPolicy from validateSessionPolicy"),
      policy,
      ctx.nowMs,
    );
  }
  const session = sessionLevel(policy, safeCall, isRecord(requirement) ? requirement : undefined, ctx);
  if (session) return toDeny(session, policy, ctx.nowMs);
  const result = checkRequirement(policy, requirement, ctx.spentAtomic);
  if ("code" in result) return toDeny(result, policy, ctx.nowMs);
  return allow(requirement, result.amount, ctx.spentAtomic, policy, ctx.nowMs);
}

function extractOptions(call: PaymentCall): readonly unknown[] | undefined {
  const ch = call.challenge;
  if (ch !== undefined) {
    if (!isRecord(ch)) return [];
    if (Array.isArray(ch.requirements)) return ch.requirements;
    if (Array.isArray(ch.accepts)) return ch.accepts;
    return [];
  }
  if (call.requirements !== undefined) return Array.isArray(call.requirements) ? call.requirements : [];
  if (call.requirement !== undefined) return [call.requirement];
  return undefined;
}

/**
 * How far a denial is from acceptance. When no option is allowed, the option
 * that got furthest through the checks decides the reported error code.
 */
const PROGRESS: Readonly<Record<DenialReason, number>> = {
  session_revoked: 0,
  session_paused: 0,
  session_pending: 0,
  session_expired: 0,
  owner_mismatch: 0,
  owner_missing: 0,
  redirect_not_allowed: 0,
  url_missing: 0,
  url_invalid: 0,
  method_invalid: 0,
  endpoint_not_allowed: 0,
  host_not_allowed: 0,
  path_not_allowed: 0,
  method_not_allowed: 0,
  policy_invalid: 0,
  context_invalid: 0,
  challenge_invalid: 1,
  accepts_empty: 1,
  amount_invalid: 1,
  network_invalid: 1,
  asset_invalid: 1,
  pay_to_invalid: 1,
  network_not_allowed: 2,
  asset_not_allowed: 2,
  pay_to_not_allowed: 3,
  per_tx_limit_exceeded: 4,
  total_limit_exceeded: 5,
};

/**
 * Evaluates a paid call whose challenge may offer several `accepts[]`
 * options. The challenge comes from `call.challenge` (a `ParsedChallenge`),
 * `call.requirements`, or `call.requirement`.
 *
 * Options are tried in advertised order and the first allowed one is
 * selected. If none is allowed, the denial of the option that progressed
 * furthest is returned (ties keep the earlier option), with every option's
 * rejection listed in `optionRejections`.
 */
export function evaluatePaymentCall(
  policy: ValidatedSessionPolicy,
  call: PaymentCall,
  context?: EvaluationContext,
): EvaluationResult {
  const safeCall: PaymentCall = isRecord(call) ? call : {};
  const ctx = resolveContext(isRecord(call) ? call : undefined, context);
  if (!isValidatedPolicy(policy)) {
    return toDeny(
      deny("session_request_forbidden", "policy_invalid", "policy must be a ValidatedSessionPolicy from validateSessionPolicy"),
      policy,
      ctx.nowMs,
    );
  }
  const options = extractOptions(safeCall);
  const first = options && isRecord(options[0]) ? (options[0] as unknown as NormalizedRequirement) : undefined;
  const session = sessionLevel(policy, safeCall, first, ctx);
  if (session) return toDeny(session, policy, ctx.nowMs);

  if (options === undefined) {
    return toDeny(
      deny("session_request_forbidden", "challenge_invalid", "call must include a challenge, requirements, or a requirement"),
      policy,
      ctx.nowMs,
    );
  }
  if (options.length === 0) {
    return toDeny(
      deny("session_request_forbidden", "accepts_empty", "challenge offers no payment requirements"),
      policy,
      ctx.nowMs,
      [],
    );
  }

  const rejections: OptionRejection[] = [];
  let best: Denial | undefined;
  for (let i = 0; i < options.length; i++) {
    const raw = options[i];
    const option =
      isRecord(raw) && typeof raw.amountAtomic !== "bigint" ? (normalizeRawOption(raw, i) ?? raw) : raw;
    const result = checkRequirement(policy, option, ctx.spentAtomic);
    if (!("code" in result)) {
      return allow(option as NormalizedRequirement, result.amount, ctx.spentAtomic, policy, ctx.nowMs, rejections);
    }
    const index = isRecord(option) && typeof option.index === "number" ? option.index : i;
    rejections.push({ index, code: result.code, reason: result.reason, message: result.message });
    if (!best || PROGRESS[result.reason] > PROGRESS[best.reason]) best = result;
  }
  return toDeny(best!, policy, ctx.nowMs, rejections);
}
