/**
 * Verification of x402 settlement receipts against the payment challenge.
 *
 * After a paid request, the server reports settlement in a `PAYMENT-RESPONSE`
 * header (x402 v2) or an `X-PAYMENT-RESPONSE` header (x402 v1): base64 JSON
 * with `success`, `transaction`, `network`, and optionally `payer`,
 * `errorReason`, and (v2) `amount`. Some servers and facilitators also echo
 * `payTo` or `asset`, at the top level or inside `extra`.
 *
 * The standard receipt does not carry `payTo`, and only some receipts carry
 * `amount`. A field the receipt does not state cannot be matched, so by
 * default an absent `amount` or `payTo` is reported as `absent` with a
 * warning instead of being assumed to match. `requireAmount` and
 * `requirePayTo` turn an absent field into an error.
 *
 * A verified receipt means the receipt is well formed, reports success, and
 * agrees with the challenge. It is not cryptographic or on-chain proof that
 * the transaction exists; nothing here signs, broadcasts, or settles.
 */

import {
  decodeBase64Strict,
  parseChallengeObject,
  type ChallengeResult,
  type NormalizedRequirement,
  type ParsedChallenge,
} from "./challenge.ts";
import { normalizeAsset, normalizeNetwork, parseAtomicAmount } from "./normalize.ts";

export type ReceiptIssueCode =
  | "RECEIPT_MISSING"
  | "RECEIPT_TOO_LARGE"
  | "RECEIPT_INVALID_BASE64"
  | "RECEIPT_INVALID_JSON"
  | "RECEIPT_NOT_OBJECT"
  | "RECEIPT_SOURCE_CONFLICT"
  | "RECEIPT_SUCCESS_MISSING"
  | "RECEIPT_SUCCESS_INVALID"
  | "RECEIPT_SETTLEMENT_FAILED"
  | "RECEIPT_SETTLEMENT_PENDING"
  | "RECEIPT_ERROR_REASON_INVALID"
  | "RECEIPT_ERROR_ON_SUCCESS"
  | "RECEIPT_TRANSACTION_MISSING"
  | "RECEIPT_TRANSACTION_INVALID"
  | "RECEIPT_NETWORK_MISSING"
  | "RECEIPT_NETWORK_INVALID"
  | "RECEIPT_PAYER_INVALID"
  | "RECEIPT_AMOUNT_INVALID"
  | "RECEIPT_AMOUNT_FIELDS_CONFLICT"
  | "RECEIPT_PAYTO_INVALID"
  | "RECEIPT_PAYTO_FIELDS_CONFLICT"
  | "RECEIPT_ASSET_INVALID"
  | "RECEIPT_EXTRA_INVALID"
  | "CHALLENGE_INVALID"
  | "REQUIREMENT_INDEX_INVALID"
  | "REQUIREMENT_AMBIGUOUS"
  | "NETWORK_MISMATCH"
  | "AMOUNT_MISMATCH"
  | "AMOUNT_EXCEEDS_REQUIRED"
  | "AMOUNT_ABSENT"
  | "PAYTO_MISMATCH"
  | "PAYTO_ABSENT"
  | "ASSET_MISMATCH";

export type ReceiptIssueSeverity = "error" | "warning";

export interface ReceiptIssue {
  readonly code: ReceiptIssueCode;
  readonly severity: ReceiptIssueSeverity;
  /** Path inside the receipt (`network`, `extra.payTo`), the input (`headers.payment-response`), or the challenge (`challenge`). */
  readonly path: string;
  readonly message: string;
}

export type ReceiptSource =
  | "payment-response-header"
  | "x-payment-response-header"
  | "json-body"
  | "json-text"
  | "base64-text"
  | "object";

/** A settlement receipt after validation, with networks and addresses normalized for comparison. */
export interface SettlementReceipt {
  readonly source: ReceiptSource;
  readonly success: boolean;
  readonly errorReason?: string;
  readonly errorMessage?: string;
  /** Transaction hash as reported; empty when a failed settlement broadcast nothing. */
  readonly transaction: string;
  /** Network exactly as reported. */
  readonly network: string;
  /** Canonical CAIP-2 id of `network`. */
  readonly networkId: string;
  readonly payer?: string;
  /** Settled amount in atomic units, when the receipt states one. */
  readonly amount?: string;
  readonly amountAtomic?: bigint;
  /** Recipient, when the receipt (or its `extra`) echoes one. */
  readonly payTo?: string;
  /** Asset, when the receipt (or its `extra`) echoes one. */
  readonly asset?: string;
}

export interface ReceiptParseOptions {
  /** Maximum decoded receipt size in bytes. Defaults to 65536. */
  readonly maxBytes?: number;
}

export type ReceiptParseResult =
  | { readonly ok: true; readonly receipt: SettlementReceipt; readonly issues: readonly ReceiptIssue[] }
  | { readonly ok: false; readonly issues: readonly ReceiptIssue[] };

/** HTTP response carrying a settlement receipt. */
export interface ReceiptResponseInput {
  readonly headers?:
    | Headers
    | Readonly<Record<string, string | readonly string[] | undefined>>;
  /** Raw body text, or an already-parsed JSON value. Used only when it is a settlement receipt object. */
  readonly body?: string | unknown;
}

export type ReceiptInput = string | ReceiptResponseInput | Readonly<Record<string, unknown>>;

/** The challenge side: a normalized requirement, a parsed challenge, a parse result, or a raw challenge object. */
export type ReceiptChallengeInput =
  | NormalizedRequirement
  | ParsedChallenge
  | ChallengeResult
  | Readonly<Record<string, unknown>>;

export interface VerifyReceiptOptions extends ReceiptParseOptions {
  /** `accepts[]` index of the requirement that was paid. Default: the only valid requirement, or the only one on the receipt's network. */
  readonly requirementIndex?: number;
  /** Treat a receipt that does not state the settled amount as an error. Default false. */
  readonly requireAmount?: boolean;
  /** Treat a receipt that does not echo `payTo` as an error. Default false. */
  readonly requirePayTo?: boolean;
}

export type FieldCheck = "match" | "mismatch" | "absent" | "invalid";

export interface ReceiptChecks {
  readonly network: FieldCheck;
  readonly amount: FieldCheck;
  readonly payTo: FieldCheck;
  /** `absent` when the receipt does not echo an asset. */
  readonly asset: FieldCheck;
}

export interface ReceiptExpectation {
  readonly index: number;
  readonly scheme: string;
  readonly networkId: string;
  readonly asset: string;
  readonly amountAtomic: bigint;
  readonly payTo: string;
}

export interface ReceiptVerification {
  /** True when the receipt is valid, reports success, and matches the requirement. */
  readonly verified: boolean;
  readonly receipt?: SettlementReceipt;
  readonly expected?: ReceiptExpectation;
  readonly checks: ReceiptChecks;
  readonly issues: readonly ReceiptIssue[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const EVM_TX = /^0x[0-9a-fA-F]{64}$/;
const SOLANA_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_EVM = /^0x0{40}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function issue(
  code: ReceiptIssueCode,
  path: string,
  message: string,
  severity: ReceiptIssueSeverity = "error",
): ReceiptIssue {
  return { code, severity, path, message };
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function headerValue(
  headers: ReceiptResponseInput["headers"],
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  for (const [key, value] of Object.entries(
    headers as Record<string, string | readonly string[] | undefined>,
  )) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined;
  }
  return undefined;
}

interface Candidate {
  source: ReceiptSource;
  value: unknown;
}

/** Stable JSON used only to compare two copies of the same receipt. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (isObject(value)) {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "undefined";
}

function decodeHeader(
  text: string,
  path: string,
  source: ReceiptSource,
  maxBytes: number,
  errors: ReceiptIssue[],
): Candidate | undefined {
  const trimmed = text.trim();
  if (trimmed.length > Math.ceil(maxBytes / 3) * 4) {
    errors.push(issue("RECEIPT_TOO_LARGE", path, "Settlement receipt header exceeds the size limit"));
    return undefined;
  }
  const bytes = decodeBase64Strict(trimmed);
  const decoded = bytes ? decodeUtf8(bytes) : undefined;
  if (!bytes || decoded === undefined) {
    errors.push(issue("RECEIPT_INVALID_BASE64", path, "Settlement receipt header must be canonical base64-encoded UTF-8 JSON"));
    return undefined;
  }
  if (bytes.byteLength > maxBytes) {
    errors.push(issue("RECEIPT_TOO_LARGE", path, "Decoded settlement receipt exceeds the size limit"));
    return undefined;
  }
  try {
    return { source, value: JSON.parse(decoded) };
  } catch {
    errors.push(issue("RECEIPT_INVALID_JSON", path, "Decoded settlement receipt is not valid JSON"));
    return undefined;
  }
}

function looksLikeReceipt(value: unknown): boolean {
  return isObject(value) && ("success" in value || "transaction" in value);
}

function isResponseInput(value: Record<string, unknown>): boolean {
  return "headers" in value || "body" in value;
}

/**
 * Parses a settlement receipt from a base64 header value, JSON text, a decoded
 * receipt object, or an HTTP response (`{ headers, body }`). `PAYMENT-RESPONSE`
 * and `X-PAYMENT-RESPONSE` are both read; when several copies are present they
 * must agree.
 */
export function parseSettlementReceipt(
  input: unknown,
  options: ReceiptParseOptions = {},
): ReceiptParseResult {
  const maxBytes = positiveInt(options.maxBytes, 65536);
  const errors: ReceiptIssue[] = [];
  const candidates: Candidate[] = [];

  if (typeof input === "string") {
    const text = input.trim();
    if (text === "") {
      return { ok: false, issues: [issue("RECEIPT_MISSING", "$", "Settlement receipt is empty")] };
    }
    if (text.startsWith("{") || text.startsWith("[")) {
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        return { ok: false, issues: [issue("RECEIPT_TOO_LARGE", "$", "Settlement receipt exceeds the size limit")] };
      }
      try {
        candidates.push({ source: "json-text", value: JSON.parse(text) });
      } catch {
        return { ok: false, issues: [issue("RECEIPT_INVALID_JSON", "$", "Settlement receipt is not valid JSON")] };
      }
    } else {
      const c = decodeHeader(text, "$", "base64-text", maxBytes, errors);
      if (c) candidates.push(c);
    }
  } else if (isObject(input) && isResponseInput(input) && !("success" in input)) {
    const response = input as ReceiptResponseInput;
    for (const [name, source] of [
      ["payment-response", "payment-response-header"],
      ["x-payment-response", "x-payment-response-header"],
    ] as const) {
      const header = headerValue(response.headers, name);
      if (header === undefined || header.trim() === "") continue;
      const c = decodeHeader(header, "headers." + name, source, maxBytes, errors);
      if (c) candidates.push(c);
    }
    if (response.body !== undefined && response.body !== "") {
      let value: unknown = response.body;
      if (typeof response.body === "string") {
        if (Buffer.byteLength(response.body, "utf8") > maxBytes) {
          if (candidates.length === 0)
            errors.push(issue("RECEIPT_TOO_LARGE", "body", "Response body exceeds the size limit"));
          value = undefined;
        } else {
          try {
            value = JSON.parse(response.body);
          } catch {
            // Resource bodies are usually not receipts; only complain when nothing else carried one.
            if (candidates.length === 0)
              errors.push(issue("RECEIPT_INVALID_JSON", "body", "Response body is not valid JSON"));
            value = undefined;
          }
        }
      }
      if (looksLikeReceipt(value)) candidates.push({ source: "json-body", value });
    }
  } else if (isObject(input)) {
    candidates.push({ source: "object", value: input });
  } else if (input === undefined || input === null) {
    return { ok: false, issues: [issue("RECEIPT_MISSING", "$", "Settlement receipt is missing")] };
  } else {
    return { ok: false, issues: [issue("RECEIPT_NOT_OBJECT", "$", "Settlement receipt must be a JSON object, JSON text, or base64 JSON")] };
  }

  if (errors.length > 0) return { ok: false, issues: errors };
  if (candidates.length === 0) {
    return {
      ok: false,
      issues: [issue("RECEIPT_MISSING", "$", "No settlement receipt found in PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, or body")],
    };
  }
  const first = candidates[0]!;
  for (const other of candidates.slice(1)) {
    if (canonical(other.value) !== canonical(first.value)) {
      return {
        ok: false,
        issues: [issue("RECEIPT_SOURCE_CONFLICT", "$", "Response carries different settlement receipts in " + first.source + " and " + other.source)],
      };
    }
  }
  return validateReceipt(first.value, first.source);
}

function readEcho(
  top: unknown,
  topName: string,
  extra: Record<string, unknown> | undefined,
  issues: ReceiptIssue[],
  conflictCode: ReceiptIssueCode,
): { value: unknown; path: string } | undefined {
  const nested = extra?.[topName];
  if (top !== undefined && nested !== undefined && top !== nested) {
    issues.push(issue(conflictCode, "extra." + topName, topName + " and extra." + topName + " disagree"));
    return undefined;
  }
  if (top !== undefined) return { value: top, path: topName };
  if (nested !== undefined) return { value: nested, path: "extra." + topName };
  return undefined;
}

function validateReceipt(value: unknown, source: ReceiptSource): ReceiptParseResult {
  if (!isObject(value)) {
    return { ok: false, issues: [issue("RECEIPT_NOT_OBJECT", "$", "Settlement receipt must be a JSON object")] };
  }
  // Snapshot each field once so accessor-backed objects cannot change between checks.
  const r = {
    success: value.success,
    errorReason: value.errorReason,
    errorMessage: value.errorMessage,
    transaction: value.transaction,
    network: value.network,
    payer: value.payer,
    amount: value.amount,
    maxAmountRequired: value.maxAmountRequired,
    payTo: value.payTo,
    asset: value.asset,
    extra: value.extra,
  };
  const issues: ReceiptIssue[] = [];

  let success: boolean | undefined;
  if (r.success === undefined) issues.push(issue("RECEIPT_SUCCESS_MISSING", "success", "success is required"));
  else if (typeof r.success !== "boolean") issues.push(issue("RECEIPT_SUCCESS_INVALID", "success", "success must be a boolean"));
  else success = r.success;

  let errorReason: string | undefined;
  if (r.errorReason !== undefined && r.errorReason !== null) {
    if (typeof r.errorReason !== "string")
      issues.push(issue("RECEIPT_ERROR_REASON_INVALID", "errorReason", "errorReason must be a string when present"));
    else if (r.errorReason !== "") errorReason = r.errorReason;
  }
  if (success === true && errorReason !== undefined) {
    issues.push(issue("RECEIPT_ERROR_ON_SUCCESS", "errorReason", "a successful settlement must not carry an errorReason", "warning"));
  }

  const networkResult = r.network === undefined
    ? undefined
    : normalizeNetwork(r.network);
  let networkId: string | undefined;
  let family: string | undefined;
  if (r.network === undefined) {
    issues.push(issue("RECEIPT_NETWORK_MISSING", "network", "network is required"));
  } else if (!networkResult || !networkResult.ok) {
    issues.push(issue("RECEIPT_NETWORK_INVALID", "network", "network must be a known legacy name or a CAIP-2 identifier" + (networkResult && !networkResult.ok ? " (" + networkResult.code + ")" : "")));
  } else {
    networkId = networkResult.value.id;
    family = networkResult.value.family;
  }

  let transaction: string | undefined;
  const pending = errorReason === "settlement_pending";
  if (r.transaction === undefined) {
    issues.push(issue("RECEIPT_TRANSACTION_MISSING", "transaction", "transaction is required (empty string when nothing was broadcast)"));
  } else if (typeof r.transaction !== "string") {
    issues.push(issue("RECEIPT_TRANSACTION_INVALID", "transaction", "transaction must be a string"));
  } else if (r.transaction === "") {
    if (success === true)
      issues.push(issue("RECEIPT_TRANSACTION_INVALID", "transaction", "a successful settlement must report a non-empty transaction"));
    else if (pending)
      issues.push(issue("RECEIPT_TRANSACTION_INVALID", "transaction", "settlement_pending must report the broadcast transaction"));
    else transaction = "";
  } else if (family === "eip155" && !EVM_TX.test(r.transaction)) {
    issues.push(issue("RECEIPT_TRANSACTION_INVALID", "transaction", "transaction must be a 32-byte EVM transaction hash"));
  } else if (family === "solana" && !SOLANA_SIGNATURE.test(r.transaction)) {
    issues.push(issue("RECEIPT_TRANSACTION_INVALID", "transaction", "transaction must be a base58 Solana signature"));
  } else if (r.transaction.length > 256 || /\s/.test(r.transaction)) {
    issues.push(issue("RECEIPT_TRANSACTION_INVALID", "transaction", "transaction must be an identifier without whitespace"));
  } else {
    transaction = r.transaction;
  }

  let payer: string | undefined;
  if (r.payer !== undefined && r.payer !== null && r.payer !== "") {
    if (typeof r.payer !== "string") {
      issues.push(issue("RECEIPT_PAYER_INVALID", "payer", "payer must be a string when present"));
    } else if (networkId !== undefined && !addressLooksValid(r.payer, family)) {
      issues.push(issue("RECEIPT_PAYER_INVALID", "payer", "payer is not a valid address for " + networkId));
    } else {
      payer = r.payer;
    }
  }

  let extra: Record<string, unknown> | undefined;
  if (r.extra !== undefined && r.extra !== null) {
    if (!isObject(r.extra)) issues.push(issue("RECEIPT_EXTRA_INVALID", "extra", "extra must be an object when present"));
    else extra = r.extra;
  }

  // amount (atomic units). v1 servers sometimes use maxAmountRequired.
  let amountAtomic: bigint | undefined;
  let amountEcho = readEcho(r.amount, "amount", extra, issues, "RECEIPT_AMOUNT_FIELDS_CONFLICT");
  if (r.amount === undefined && r.maxAmountRequired !== undefined) {
    amountEcho = { value: r.maxAmountRequired, path: "maxAmountRequired" };
    const nested = extra?.amount;
    if (nested !== undefined && nested !== r.maxAmountRequired) {
      issues.push(issue("RECEIPT_AMOUNT_FIELDS_CONFLICT", "extra.amount", "maxAmountRequired and extra.amount disagree"));
      amountEcho = undefined;
    }
  } else if (r.amount !== undefined && r.maxAmountRequired !== undefined && r.amount !== r.maxAmountRequired) {
    issues.push(issue("RECEIPT_AMOUNT_FIELDS_CONFLICT", "maxAmountRequired", "amount and maxAmountRequired disagree"));
    amountEcho = undefined;
  }
  if (amountEcho) {
    const parsed = parseAtomicAmount(amountEcho.value);
    if (!parsed.ok) {
      issues.push(issue("RECEIPT_AMOUNT_INVALID", amountEcho.path, "settled amount must be a canonical atomic-unit string (" + parsed.code + ")"));
    } else if (parsed.value === 0n && success === true) {
      issues.push(issue("RECEIPT_AMOUNT_INVALID", amountEcho.path, "settled amount must be greater than zero"));
    } else {
      amountAtomic = parsed.value;
    }
  }

  let payTo: string | undefined;
  const payToEcho = readEcho(r.payTo, "payTo", extra, issues, "RECEIPT_PAYTO_FIELDS_CONFLICT");
  if (payToEcho) {
    const normalized = normalizeEchoAddress(payToEcho.value, networkId, family);
    if (normalized === undefined) {
      issues.push(issue("RECEIPT_PAYTO_INVALID", payToEcho.path, "payTo is not a valid recipient for the receipt network"));
    } else {
      payTo = normalized;
    }
  }

  let asset: string | undefined;
  const assetEcho = readEcho(r.asset, "asset", extra, issues, "RECEIPT_ASSET_INVALID");
  if (assetEcho) {
    if (networkId === undefined || typeof assetEcho.value !== "string") {
      issues.push(issue("RECEIPT_ASSET_INVALID", assetEcho.path, "asset must be a string valid for the receipt network"));
    } else {
      const normalized = normalizeAsset(assetEcho.value, networkId);
      if (!normalized.ok) issues.push(issue("RECEIPT_ASSET_INVALID", assetEcho.path, "asset is not valid for " + networkId + " (" + normalized.code + ")"));
      else asset = normalized.value.id;
    }
  }

  if (issues.some((i) => i.severity === "error") || success === undefined || networkId === undefined || transaction === undefined) {
    return { ok: false, issues };
  }

  const receipt: SettlementReceipt = {
    source,
    success,
    ...(errorReason !== undefined ? { errorReason } : {}),
    ...(typeof r.errorMessage === "string" ? { errorMessage: r.errorMessage } : {}),
    transaction,
    network: r.network as string,
    networkId,
    ...(payer !== undefined ? { payer } : {}),
    ...(amountAtomic !== undefined ? { amount: amountAtomic.toString(), amountAtomic } : {}),
    ...(payTo !== undefined ? { payTo } : {}),
    ...(asset !== undefined ? { asset } : {}),
  };
  return { ok: true, receipt, issues };
}

function addressLooksValid(text: string, family: string | undefined): boolean {
  if (family === "eip155") return EVM_ADDRESS.test(text) && !ZERO_EVM.test(text);
  if (family === "solana") return BASE58.test(text);
  return text.length > 0 && text.length <= 256 && !/\s/.test(text);
}

/** Returns the comparison form of an echoed address, or undefined when invalid. */
function normalizeEchoAddress(value: unknown, networkId: string | undefined, family: string | undefined): string | undefined {
  if (typeof value !== "string" || networkId === undefined) return undefined;
  if (family === "eip155" || family === "solana") {
    const normalized = normalizeAsset(value, networkId);
    return normalized.ok ? normalized.value.id : undefined;
  }
  return addressLooksValid(value, family) ? value : undefined;
}

function isRequirement(v: unknown): v is NormalizedRequirement {
  return (
    isObject(v) &&
    typeof v.amountAtomic === "bigint" &&
    typeof v.networkId === "string" &&
    typeof v.payTo === "string" &&
    typeof v.index === "number" &&
    typeof v.scheme === "string" &&
    !("requirements" in v)
  );
}

function isParsedChallenge(v: unknown): v is ParsedChallenge {
  return isObject(v) && Array.isArray(v.requirements) && (v.x402Version === 1 || v.x402Version === 2);
}

function expectationOf(r: NormalizedRequirement): ReceiptExpectation {
  return {
    index: r.index,
    scheme: r.scheme,
    networkId: r.networkId,
    asset: r.asset,
    amountAtomic: r.amountAtomic,
    payTo: r.payTo,
  };
}

function resolveRequirements(
  challenge: unknown,
): { requirements: readonly NormalizedRequirement[] } | { issues: ReceiptIssue[] } {
  if (isRequirement(challenge)) return { requirements: [challenge] };
  let parsed: ParsedChallenge | undefined;
  if (isObject(challenge) && typeof challenge.ok === "boolean" && Array.isArray(challenge.issues) && !("accepts" in challenge)) {
    const result = challenge as unknown as ChallengeResult;
    if (!result.ok || !result.challenge) {
      return { issues: [issue("CHALLENGE_INVALID", "challenge", "challenge did not parse: " + result.issues.map((i) => i.code).join(", "))] };
    }
    parsed = result.challenge;
  } else if (isParsedChallenge(challenge)) {
    parsed = challenge;
  } else {
    const result = parseChallengeObject(challenge);
    if (!result.ok) {
      return { issues: [issue("CHALLENGE_INVALID", "challenge", "challenge is not a valid x402 challenge: " + result.issues.map((i) => i.code).join(", "))] };
    }
    parsed = result.challenge;
  }
  if (parsed.requirements.length === 0) {
    return { issues: [issue("CHALLENGE_INVALID", "challenge", "challenge has no valid payment requirement")] };
  }
  return { requirements: parsed.requirements };
}

const UNCHECKED: ReceiptChecks = { network: "invalid", amount: "invalid", payTo: "invalid", asset: "invalid" };

/**
 * Verifies a settlement receipt against the challenge requirement it pays.
 *
 * Checks that the receipt is well formed and reports success, then matches
 * network (legacy names and CAIP-2 ids compare equal), amount, and `payTo`.
 * `asset` is compared when the receipt echoes one. For the `exact` scheme the
 * settled amount must equal the required amount; for other schemes it must not
 * exceed it.
 */
export function verifySettlementReceipt(
  receiptInput: unknown,
  challenge: unknown,
  options: VerifyReceiptOptions = {},
): ReceiptVerification {
  const issues: ReceiptIssue[] = [];
  const parsedReceipt = parseSettlementReceipt(receiptInput, options);
  issues.push(...parsedReceipt.issues);
  const resolved = resolveRequirements(challenge);
  if ("issues" in resolved) issues.push(...resolved.issues);

  if (!parsedReceipt.ok || "issues" in resolved) {
    return { verified: false, ...(parsedReceipt.ok ? { receipt: parsedReceipt.receipt } : {}), checks: UNCHECKED, issues };
  }
  const receipt = parsedReceipt.receipt;
  const requirements = resolved.requirements;

  let requirement: NormalizedRequirement | undefined;
  if (options.requirementIndex !== undefined) {
    const idx = options.requirementIndex;
    if (!Number.isSafeInteger(idx) || idx < 0) {
      issues.push(issue("REQUIREMENT_INDEX_INVALID", "challenge", "requirementIndex must be a non-negative integer"));
    } else {
      requirement = requirements.find((q) => q.index === idx);
      if (!requirement)
        issues.push(issue("REQUIREMENT_INDEX_INVALID", "challenge", "no valid requirement at accepts[" + idx + "]"));
    }
  } else if (requirements.length === 1) {
    requirement = requirements[0];
  } else {
    const sameNetwork = requirements.filter((q) => q.networkId === receipt.networkId);
    if (sameNetwork.length === 1) requirement = sameNetwork[0];
    else if (sameNetwork.length === 0) {
      issues.push(issue(
        "NETWORK_MISMATCH",
        "network",
        "receipt network " + receipt.networkId + " matches none of the challenge requirements (" + requirements.map((q) => q.networkId).join(", ") + ")",
      ));
    } else {
      issues.push(issue(
        "REQUIREMENT_AMBIGUOUS",
        "challenge",
        "several requirements use " + receipt.networkId + "; pass requirementIndex to choose one",
      ));
    }
  }
  if (!requirement) {
    return {
      verified: false,
      receipt,
      checks: { ...UNCHECKED, network: issues.some((i) => i.code === "NETWORK_MISMATCH") ? "mismatch" : "invalid" },
      issues,
    };
  }
  const expected = expectationOf(requirement);

  if (!receipt.success) {
    if (receipt.errorReason === "settlement_pending") {
      issues.push(issue("RECEIPT_SETTLEMENT_PENDING", "success", "settlement is pending; reconcile transaction " + receipt.transaction + " before treating it as paid"));
    } else {
      issues.push(issue("RECEIPT_SETTLEMENT_FAILED", "success", "settlement failed" + (receipt.errorReason ? ": " + receipt.errorReason : "")));
    }
  }

  let network: FieldCheck = "match";
  if (receipt.networkId !== requirement.networkId) {
    network = "mismatch";
    issues.push(issue("NETWORK_MISMATCH", "network", "receipt network " + receipt.networkId + " does not match challenge network " + requirement.networkId));
  }

  let amount: FieldCheck;
  if (receipt.amountAtomic === undefined) {
    amount = "absent";
    issues.push(issue(
      "AMOUNT_ABSENT",
      "amount",
      "receipt does not state the settled amount; it cannot be matched to the challenge amount " + requirement.amountAtomic,
      options.requireAmount ? "error" : "warning",
    ));
  } else if (requirement.scheme === "exact" ? receipt.amountAtomic === requirement.amountAtomic : receipt.amountAtomic <= requirement.amountAtomic) {
    amount = "match";
  } else {
    amount = "mismatch";
    if (requirement.scheme !== "exact" && receipt.amountAtomic > requirement.amountAtomic) {
      issues.push(issue("AMOUNT_EXCEEDS_REQUIRED", "amount", "settled amount " + receipt.amountAtomic + " exceeds required amount " + requirement.amountAtomic));
    } else {
      issues.push(issue("AMOUNT_MISMATCH", "amount", "settled amount " + receipt.amountAtomic + " does not equal required amount " + requirement.amountAtomic));
    }
  }

  let payTo: FieldCheck;
  if (receipt.payTo === undefined) {
    payTo = "absent";
    issues.push(issue(
      "PAYTO_ABSENT",
      "payTo",
      "receipt does not echo payTo; the recipient cannot be matched to the challenge payTo",
      options.requirePayTo ? "error" : "warning",
    ));
  } else {
    const want = normalizeEchoAddress(requirement.payTo, requirement.networkId, requirement.networkFamily) ?? requirement.payTo;
    if (receipt.payTo === want) {
      payTo = "match";
    } else {
      payTo = "mismatch";
      issues.push(issue("PAYTO_MISMATCH", "payTo", "receipt payTo " + receipt.payTo + " does not match challenge payTo " + want));
    }
  }

  let asset: FieldCheck = "absent";
  if (receipt.asset !== undefined) {
    const wantAsset = normalizeAsset(requirement.asset, requirement.networkId);
    const want = wantAsset.ok ? wantAsset.value.id : requirement.asset;
    if (receipt.asset === want) asset = "match";
    else {
      asset = "mismatch";
      issues.push(issue("ASSET_MISMATCH", "asset", "receipt asset " + receipt.asset + " does not match challenge asset " + want));
    }
  }

  const verified = !issues.some((i) => i.severity === "error");
  return { verified, receipt, expected, checks: { network, amount, payTo, asset }, issues };
}
