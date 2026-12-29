import {
  findAsset,
  resolveNetwork,
  type AssetProfile,
  type NetworkFamily,
  type ResolvedNetwork,
} from "./networks.ts";

/**
 * Parser and validator for x402 "402 Payment Required" challenges.
 *
 * Supported wire formats:
 * - v1: JSON response body `{ x402Version: 1, error?, accepts: [...] }` where
 *   each entry carries `maxAmountRequired` and a legacy network name.
 * - v2: base64 JSON in the `PAYMENT-REQUIRED` response header, where each
 *   entry carries `amount` and a CAIP-2 network id, and `resource` is an object.
 *
 * The parser never signs or sends anything. It turns an untrusted challenge
 * into normalized requirements, or into structured issues with stable codes.
 */

export type ChallengeIssueCode =
  | "NOT_PAYMENT_REQUIRED"
  | "CHALLENGE_MISSING"
  | "CHALLENGE_TOO_LARGE"
  | "HEADER_INVALID_BASE64"
  | "BODY_INVALID_JSON"
  | "CHALLENGE_NOT_OBJECT"
  | "VERSION_MISSING"
  | "VERSION_UNSUPPORTED"
  | "VERSION_TRANSPORT_MISMATCH"
  | "CHALLENGE_SOURCE_CONFLICT"
  | "ACCEPTS_MISSING"
  | "ACCEPTS_EMPTY"
  | "ACCEPTS_TOO_MANY"
  | "NO_VALID_REQUIREMENT"
  | "RESOURCE_INVALID"
  | "REQUIREMENT_NOT_OBJECT"
  | "SCHEME_MISSING"
  | "SCHEME_UNSUPPORTED"
  | "NETWORK_MISSING"
  | "NETWORK_INVALID"
  | "NETWORK_FORMAT_MISMATCH"
  | "ASSET_MISSING"
  | "ASSET_INVALID"
  | "ASSET_ZERO_ADDRESS"
  | "AMOUNT_MISSING"
  | "AMOUNT_INVALID"
  | "AMOUNT_ZERO"
  | "AMOUNT_EXCEEDS_UINT256"
  | "AMOUNT_FIELDS_CONFLICT"
  | "PAYTO_MISSING"
  | "PAYTO_INVALID"
  | "PAYTO_ZERO_ADDRESS"
  | "TIMEOUT_MISSING"
  | "TIMEOUT_INVALID"
  | "TIMEOUT_TOO_LARGE"
  | "EXTRA_INVALID";

export type IssueSeverity = "error" | "warning";

export interface ChallengeIssue {
  readonly code: ChallengeIssueCode;
  readonly severity: IssueSeverity;
  /** JSON path inside the challenge, e.g. `accepts[1].payTo`. */
  readonly path: string;
  readonly message: string;
  /** Present for issues that belong to one `accepts[]` entry. */
  readonly index?: number;
}

export interface NormalizedRequirement {
  readonly index: number;
  readonly scheme: string;
  /** Network exactly as advertised by the server. */
  readonly network: string;
  /** Canonical CAIP-2 id when the network is known or already CAIP-2. */
  readonly networkId: string;
  readonly networkFamily: NetworkFamily | "unknown";
  readonly networkKnown: boolean;
  readonly asset: string;
  /** Known asset metadata (symbol, decimals) when the asset is in a profile. */
  readonly assetProfile?: AssetProfile;
  /** Amount in atomic units, as a canonical decimal string. */
  readonly amount: string;
  /** Same amount as bigint, for exact arithmetic in later policy checks. */
  readonly amountAtomic: bigint;
  readonly payTo: string;
  /** Seconds the server allows for completing payment (the challenge validity window). */
  readonly maxTimeoutSeconds: number;
  readonly resource?: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export type ChallengeSource = "payment-required-header" | "json-body" | "object";

export interface ParsedChallenge {
  readonly x402Version: 1 | 2;
  readonly source: ChallengeSource;
  readonly error?: string;
  readonly resource?: string;
  /** Requirements that passed every validation rule, in advertised order. */
  readonly requirements: readonly NormalizedRequirement[];
  /** Indexes of `accepts[]` entries that were rejected. */
  readonly rejectedIndexes: readonly number[];
}

export type ChallengeResult =
  | {
      readonly ok: true;
      readonly challenge: ParsedChallenge;
      readonly issues: readonly ChallengeIssue[];
    }
  | {
      readonly ok: false;
      readonly issues: readonly ChallengeIssue[];
      readonly challenge?: ParsedChallenge;
    };

export interface ParseOptions {
  /** Schemes the caller can pay. Defaults to `["exact"]`, the scheme Passport uses. */
  readonly supportedSchemes?: readonly string[];
  /** Reject `maxTimeoutSeconds` above this bound. Defaults to 86400 (one day). */
  readonly maxTimeoutSecondsLimit?: number;
  /** Maximum number of `accepts[]` entries. Defaults to 100. */
  readonly maxAccepts?: number;
  /** Maximum decoded challenge size in bytes. Defaults to 65536. */
  readonly maxBytes?: number;
  /**
   * Require the v2 CAIP-2 network form for v2 challenges and reject legacy
   * names there. Defaults to true.
   */
  readonly strictV2NetworkFormat?: boolean;
}

export interface ChallengeResponseInput {
  readonly status: number;
  readonly headers?:
    | Headers
    | Readonly<Record<string, string | readonly string[] | undefined>>;
  /** Raw response body text, or an already-parsed JSON value. */
  readonly body?: string | unknown;
}

const UINT256_EXCLUSIVE = 1n << 256n;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_EVM = /^0x0{40}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SCHEME = /^[a-z][a-z0-9-]{0,31}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function issue(
  code: ChallengeIssueCode,
  path: string,
  message: string,
  index?: number,
  severity: IssueSeverity = "error",
): ChallengeIssue {
  return index === undefined
    ? { code, severity, path, message }
    : { code, severity, path, message, index };
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}

/** Decodes strict canonical base64 (standard alphabet, correct padding). */
export function decodeBase64Strict(text: string): Uint8Array | undefined {
  // Untyped callers can pass null or another non-string; that is not base64.
  if (typeof text !== "string") return undefined;
  if (text.length === 0 || text.length % 4 !== 0 || !BASE64.test(text))
    return undefined;
  const bytes = Buffer.from(text, "base64");
  // Buffer's decoder is permissive about unused trailing bits; require a canonical encoding.
  if (bytes.toString("base64") !== text) return undefined;
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

function headerValue(
  headers: ChallengeResponseInput["headers"],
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
  source: ChallengeSource;
  value: unknown;
}

/**
 * Parses an HTTP response that is expected to be an x402 challenge.
 * Non-402 statuses are rejected with `NOT_PAYMENT_REQUIRED`.
 */
export function parseChallengeResponse(
  input: ChallengeResponseInput,
  options: ParseOptions = {},
): ChallengeResult {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      issues: [
        issue(
          "CHALLENGE_NOT_OBJECT",
          "response",
          "Challenge response must be an object",
        ),
      ],
    };
  }
  // A default parameter only replaces undefined. An explicit null used to
  // throw when the parser read options.maxBytes.
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    options = {};
  }
  if (input.status !== 402) {
    return {
      ok: false,
      issues: [
        issue(
          "NOT_PAYMENT_REQUIRED",
          "status",
          `Expected HTTP 402, received ${String(input.status)}`,
        ),
      ],
    };
  }
  const maxBytes = positiveInt(options.maxBytes, 65536);
  const candidates: Candidate[] = [];
  const errors: ChallengeIssue[] = [];

  const header = headerValue(input.headers, "payment-required");
  if (header !== undefined && header.trim() !== "") {
    const trimmed = header.trim();
    if (trimmed.length > Math.ceil(maxBytes / 3) * 4) {
      errors.push(
        issue("CHALLENGE_TOO_LARGE", "headers.payment-required", "PAYMENT-REQUIRED header exceeds the size limit"),
      );
    } else {
      const bytes = decodeBase64Strict(trimmed);
      const text = bytes ? decodeUtf8(bytes) : undefined;
      if (!bytes || text === undefined) {
        errors.push(
          issue("HEADER_INVALID_BASE64", "headers.payment-required", "PAYMENT-REQUIRED must be canonical base64-encoded UTF-8 JSON"),
        );
      } else if (bytes.byteLength > maxBytes) {
        errors.push(
          issue("CHALLENGE_TOO_LARGE", "headers.payment-required", "Decoded PAYMENT-REQUIRED exceeds the size limit"),
        );
      } else {
        try {
          candidates.push({ source: "payment-required-header", value: JSON.parse(text) });
        } catch {
          errors.push(
            issue("BODY_INVALID_JSON", "headers.payment-required", "Decoded PAYMENT-REQUIRED is not valid JSON"),
          );
        }
      }
    }
  }

  if (input.body !== undefined && input.body !== "") {
    let value: unknown = input.body;
    if (typeof input.body === "string") {
      if (Buffer.byteLength(input.body, "utf8") > maxBytes) {
        errors.push(issue("CHALLENGE_TOO_LARGE", "body", "Response body exceeds the size limit"));
        value = undefined;
      } else {
        try {
          value = JSON.parse(input.body);
        } catch {
          // v1 bodies are JSON. A non-JSON body is only an error when no header carried the challenge.
          if (candidates.length === 0 && header === undefined)
            errors.push(issue("BODY_INVALID_JSON", "body", "Response body is not valid JSON"));
          value = undefined;
        }
      }
    }
    // Bodies that are JSON but not challenge-shaped (e.g. {} in v2) are ignored when a header exists.
    if (isObject(value) && ("accepts" in value || "x402Version" in value))
      candidates.push({ source: "json-body", value });
    else if (value !== undefined && candidates.length === 0 && header === undefined)
      candidates.push({ source: "json-body", value });
  }

  if (errors.length > 0) return { ok: false, issues: errors };
  if (candidates.length === 0) {
    return {
      ok: false,
      issues: [issue("CHALLENGE_MISSING", "$", "No x402 challenge found in PAYMENT-REQUIRED header or body")],
    };
  }
  if (candidates.length === 2) {
    const a = JSON.stringify(candidates[0]!.value);
    const b = JSON.stringify(candidates[1]!.value);
    if (a !== b) {
      return {
        ok: false,
        issues: [issue("CHALLENGE_SOURCE_CONFLICT", "$", "PAYMENT-REQUIRED header and response body carry different challenges")],
      };
    }
  }
  const chosen = candidates[0]!;
  return validateChallengeObject(chosen.value, chosen.source, options);
}

/** Validates an already-decoded challenge object (for example loaded from a fixture). */
export function parseChallengeObject(
  value: unknown,
  options: ParseOptions = {},
): ChallengeResult {
  return validateChallengeObject(value, "object", options);
}

function validateChallengeObject(
  value: unknown,
  source: ChallengeSource,
  options: ParseOptions,
): ChallengeResult {
  if (!isObject(value)) {
    return { ok: false, issues: [issue("CHALLENGE_NOT_OBJECT", "$", "Challenge must be a JSON object")] };
  }
  const issues: ChallengeIssue[] = [];
  const version = value.x402Version;
  if (version === undefined) {
    return { ok: false, issues: [issue("VERSION_MISSING", "x402Version", "x402Version is required")] };
  }
  if (version !== 1 && version !== 2) {
    return {
      ok: false,
      issues: [issue("VERSION_UNSUPPORTED", "x402Version", `Unsupported x402Version ${JSON.stringify(version)}`)],
    };
  }
  if (source === "payment-required-header" && version !== 2) {
    issues.push(issue("VERSION_TRANSPORT_MISMATCH", "x402Version", "PAYMENT-REQUIRED header challenges must use x402Version 2", undefined, "warning"));
  }
  if (source === "json-body" && version === 2) {
    issues.push(issue("VERSION_TRANSPORT_MISMATCH", "x402Version", "x402 v2 carries the challenge in the PAYMENT-REQUIRED header; found it in the body", undefined, "warning"));
  }

  let resource: string | undefined;
  if (version === 2 && value.resource !== undefined) {
    if (isObject(value.resource) && typeof value.resource.url === "string") {
      resource = value.resource.url;
    } else {
      issues.push(issue("RESOURCE_INVALID", "resource", "v2 resource must be an object with a string url", undefined, "warning"));
    }
  }

  const accepts = value.accepts;
  if (accepts === undefined)
    return { ok: false, issues: [...issues, issue("ACCEPTS_MISSING", "accepts", "accepts is required")] };
  if (!Array.isArray(accepts))
    return { ok: false, issues: [...issues, issue("ACCEPTS_MISSING", "accepts", "accepts must be an array")] };
  if (accepts.length === 0)
    return { ok: false, issues: [...issues, issue("ACCEPTS_EMPTY", "accepts", "accepts must contain at least one requirement")] };
  const maxAccepts = positiveInt(options.maxAccepts, 100);
  if (accepts.length > maxAccepts)
    return { ok: false, issues: [...issues, issue("ACCEPTS_TOO_MANY", "accepts", `accepts has ${accepts.length} entries, limit is ${maxAccepts}`)] };

  const requirements: NormalizedRequirement[] = [];
  const rejectedIndexes: number[] = [];
  accepts.forEach((entry, index) => {
    const result = validateRequirement(entry, index, version, options);
    issues.push(...result.issues);
    if (result.requirement) requirements.push(result.requirement);
    else rejectedIndexes.push(index);
  });

  const challenge: ParsedChallenge = {
    x402Version: version,
    source,
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(resource === undefined ? {} : { resource }),
    requirements,
    rejectedIndexes,
  };
  if (requirements.length === 0) {
    return {
      ok: false,
      issues: [...issues, issue("NO_VALID_REQUIREMENT", "accepts", "No advertised payment requirement is valid")],
      challenge,
    };
  }
  return { ok: true, challenge, issues };
}

function validateRequirement(
  entry: unknown,
  index: number,
  version: 1 | 2,
  options: ParseOptions,
): { requirement?: NormalizedRequirement; issues: ChallengeIssue[] } {
  const issues: ChallengeIssue[] = [];
  const at = (field: string) => `accepts[${index}].${field}`;
  if (!isObject(entry)) {
    return { issues: [issue("REQUIREMENT_NOT_OBJECT", `accepts[${index}]`, "Requirement must be an object", index)] };
  }
  // Read each field once so accessor-backed objects cannot change between checks.
  // Snapshot of the entry: each field is read exactly once.
  const e = {
    scheme: entry.scheme,
    network: entry.network,
    asset: entry.asset,
    amount: entry.amount,
    maxAmountRequired: entry.maxAmountRequired,
    payTo: entry.payTo,
    maxTimeoutSeconds: entry.maxTimeoutSeconds,
    resource: entry.resource,
    description: entry.description,
    mimeType: entry.mimeType,
    extra: entry.extra,
  };

  // scheme
  let scheme: string | undefined;
  const supported = options.supportedSchemes ?? ["exact"];
  if (e.scheme === undefined) issues.push(issue("SCHEME_MISSING", at("scheme"), "scheme is required", index));
  else if (typeof e.scheme !== "string" || !SCHEME.test(e.scheme))
    issues.push(issue("SCHEME_UNSUPPORTED", at("scheme"), "scheme must be a lowercase identifier", index));
  else if (!supported.includes(e.scheme))
    issues.push(issue("SCHEME_UNSUPPORTED", at("scheme"), `scheme ${e.scheme} is not supported`, index));
  else scheme = e.scheme;

  // network
  let network: ResolvedNetwork | undefined;
  if (e.network === undefined) issues.push(issue("NETWORK_MISSING", at("network"), "network is required", index));
  else if (typeof e.network !== "string" || !(network = resolveNetwork(e.network)))
    issues.push(issue("NETWORK_INVALID", at("network"), "network must be a known legacy name or a CAIP-2 identifier", index));
  else if (version === 2 && (options.strictV2NetworkFormat ?? true) && !e.network.includes(":")) {
      issues.push(issue("NETWORK_FORMAT_MISMATCH", at("network"), "x402 v2 networks must use CAIP-2 format", index));
      network = undefined;
    }

  // asset
  let asset: string | undefined;
  if (e.asset === undefined) issues.push(issue("ASSET_MISSING", at("asset"), "asset is required", index));
  else if (typeof e.asset !== "string") issues.push(issue("ASSET_INVALID", at("asset"), "asset must be a string", index));
  else if (network) {
    if (network.family === "eip155") {
      if (!EVM_ADDRESS.test(e.asset)) issues.push(issue("ASSET_INVALID", at("asset"), "asset must be a 20-byte EVM token address", index));
      else if (ZERO_EVM.test(e.asset)) issues.push(issue("ASSET_ZERO_ADDRESS", at("asset"), "asset must not be the zero address", index));
      else asset = e.asset;
    } else if (network.family === "solana") {
      if (!BASE58.test(e.asset)) issues.push(issue("ASSET_INVALID", at("asset"), "asset must be a base58 SPL mint", index));
      else asset = e.asset;
    } else if (e.asset.length === 0 || e.asset.length > 256 || /\s/.test(e.asset))
      issues.push(issue("ASSET_INVALID", at("asset"), "asset must be a non-empty identifier without whitespace", index));
    else asset = e.asset;
  }

  // amount
  let amountAtomic: bigint | undefined;
  const amountField = version === 1 ? "maxAmountRequired" : "amount";
  let rawAmount: unknown = version === 1 ? e.maxAmountRequired : e.amount;
  if (rawAmount === undefined) {
    const other = version === 1 ? e.amount : e.maxAmountRequired;
    if (other !== undefined) rawAmount = other; // tolerate servers that use the other version's field name
    else issues.push(issue("AMOUNT_MISSING", at(amountField), `${amountField} is required`, index));
  }
  if (e.amount !== undefined && e.maxAmountRequired !== undefined && e.amount !== e.maxAmountRequired) {
    issues.push(issue("AMOUNT_FIELDS_CONFLICT", at(amountField), "amount and maxAmountRequired disagree", index));
    rawAmount = undefined;
  }
  if (rawAmount !== undefined) {
    if (typeof rawAmount !== "string" || !/^(0|[1-9][0-9]*)$/.test(rawAmount) || rawAmount.length > 78)
      issues.push(issue("AMOUNT_INVALID", at(amountField), "amount must be a canonical decimal string of atomic units", index));
    else {
      const n = BigInt(rawAmount);
      if (n === 0n) issues.push(issue("AMOUNT_ZERO", at(amountField), "amount must be greater than zero", index));
      else if (n >= UINT256_EXCLUSIVE) issues.push(issue("AMOUNT_EXCEEDS_UINT256", at(amountField), "amount exceeds the uint256 range", index));
      else amountAtomic = n;
    }
  }

  // payTo
  let payTo: string | undefined;
  if (e.payTo === undefined) issues.push(issue("PAYTO_MISSING", at("payTo"), "payTo is required", index));
  else if (typeof e.payTo !== "string") issues.push(issue("PAYTO_INVALID", at("payTo"), "payTo must be a string", index));
  else if (network) {
    if (network.family === "eip155") {
      if (!EVM_ADDRESS.test(e.payTo)) issues.push(issue("PAYTO_INVALID", at("payTo"), "payTo must be a 20-byte EVM address", index));
      else if (ZERO_EVM.test(e.payTo)) issues.push(issue("PAYTO_ZERO_ADDRESS", at("payTo"), "payTo must not be the zero address", index));
      else payTo = e.payTo;
    } else if (network.family === "solana") {
      if (!BASE58.test(e.payTo)) issues.push(issue("PAYTO_INVALID", at("payTo"), "payTo must be a base58 Solana address", index));
      else payTo = e.payTo;
    } else if (e.payTo.length === 0 || e.payTo.length > 256 || /\s/.test(e.payTo))
      issues.push(issue("PAYTO_INVALID", at("payTo"), "payTo must be a non-empty identifier without whitespace", index));
    else payTo = e.payTo;
  }

  // expiry window
  let timeout: number | undefined;
  const limit = positiveInt(options.maxTimeoutSecondsLimit, 86400);
  if (e.maxTimeoutSeconds === undefined)
    issues.push(issue("TIMEOUT_MISSING", at("maxTimeoutSeconds"), "maxTimeoutSeconds is required", index));
  else if (typeof e.maxTimeoutSeconds !== "number" || !Number.isSafeInteger(e.maxTimeoutSeconds) || e.maxTimeoutSeconds <= 0)
    issues.push(issue("TIMEOUT_INVALID", at("maxTimeoutSeconds"), "maxTimeoutSeconds must be a positive integer number of seconds", index));
  else if (e.maxTimeoutSeconds > limit)
    issues.push(issue("TIMEOUT_TOO_LARGE", at("maxTimeoutSeconds"), `maxTimeoutSeconds exceeds the ${limit}s limit`, index));
  else timeout = e.maxTimeoutSeconds;

  if (e.extra !== undefined && !isObject(e.extra))
    issues.push(issue("EXTRA_INVALID", at("extra"), "extra must be an object when present", index));

  if (
    issues.some((i) => i.severity === "error") ||
    scheme === undefined ||
    network === undefined ||
    asset === undefined ||
    amountAtomic === undefined ||
    payTo === undefined ||
    timeout === undefined
  ) {
    return { issues };
  }

  const resource = typeof e.resource === "string" ? e.resource : undefined;
  const assetProfile = findAsset(network.profile, asset);
  const requirement: NormalizedRequirement = {
    index,
    scheme,
    network: e.network as string,
    networkId: network.id,
    networkFamily: network.family,
    networkKnown: network.known,
    asset,
    ...(assetProfile ? { assetProfile } : {}),
    amount: amountAtomic.toString(),
    amountAtomic,
    payTo,
    maxTimeoutSeconds: timeout,
    ...(resource === undefined ? {} : { resource }),
    ...(typeof e.description === "string" ? { description: e.description } : {}),
    ...(typeof e.mimeType === "string" ? { mimeType: e.mimeType } : {}),
    ...(isObject(e.extra) ? { extra: Object.freeze({ ...e.extra }) } : {}),
  };
  return { requirement, issues };
}

/** True when the requirement is denominated in a Kite network (mainnet or testnet). */
export function isKiteRequirement(r: NormalizedRequirement): boolean {
  return r.networkId === "eip155:2366" || r.networkId === "eip155:2368";
}
