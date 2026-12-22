/**
 * Session policy model for Kite Agent Passport spending sessions.
 *
 * A spending session carries per-transaction and total budget limits, a
 * lifetime (`ttl`), an asset/network scope, and optional
 * `execution_constraints` that restrict which endpoints and payees the agent
 * may pay. This module validates an untrusted policy description into a
 * {@link ValidatedSessionPolicy} with exact `bigint` atomic limits, so the
 * evaluation engine in `./evaluator.ts` can compare challenges without
 * re-parsing. Nothing here signs, broadcasts, or settles a payment.
 */

import type { NetworkFamily } from "./networks.ts";
import { NETWORK_PROFILES } from "./networks.ts";
import {
  MAX_TOKEN_DECIMALS,
  normalizeAsset,
  normalizeNetwork,
  normalizePaymentAmount,
  UINT256_MAX,
  type AmountInputMode,
  type NormalizedAsset,
  type NormalizedNetwork,
} from "./normalize.ts";

export type SessionStatus = "active" | "pending" | "paused" | "revoked";

export const SESSION_STATUSES: readonly SessionStatus[] = [
  "active",
  "pending",
  "paused",
  "revoked",
];

/** Decimals assumed for policy limits when none are given (USDC/stablecoins). */
export const DEFAULT_POLICY_DECIMALS = 6;

export const HTTP_METHODS: readonly string[] = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
];

/**
 * Untrusted session description. Field names follow the camelCase form used by
 * this simulator; the snake_case names used by the Passport CLI and delegation
 * JSON (`max_amount_per_tx`, `task.summary`, `payment_policy`, ...) are also
 * accepted. Giving both spellings with different values is an error.
 */
export interface SessionPolicyInput {
  readonly sessionId?: unknown;
  readonly taskSummary?: unknown;
  readonly owner?: unknown;
  readonly status?: unknown;
  readonly maxAmountPerTx?: unknown;
  readonly maxTotalAmount?: unknown;
  readonly createdAtMs?: unknown;
  readonly createdAt?: unknown;
  readonly expiresAtMs?: unknown;
  readonly expiresAt?: unknown;
  readonly ttl?: unknown;
  readonly ttlMs?: unknown;
  readonly assets?: unknown;
  readonly networks?: unknown;
  readonly executionConstraints?: unknown;
  readonly [key: string]: unknown;
}

export interface ValidateSessionPolicyOptions {
  /**
   * Decimals used to scale human decimal limits (`"2"`, `2`, `"0.5"`).
   * Defaults to {@link DEFAULT_POLICY_DECIMALS}.
   */
  readonly decimals?: number;
  /**
   * How to read integer limits. `"decimal"` (default) treats `2` and `"2"`
   * as 2 tokens; `"atomic"` treats them as atomic units. Strings containing a
   * decimal point are always human amounts, and bigints are always atomic.
   */
  readonly amountMode?: AmountInputMode;
  /** Clock used when `createdAtMs` is omitted. Defaults to `Date.now()`. */
  readonly nowMs?: number;
  /** Status assumed when the input omits `status`. Defaults to `"active"`. */
  readonly defaultStatus?: SessionStatus;
}

export type SessionPolicyIssueCode =
  | "POLICY_NOT_OBJECT"
  | "OPTIONS_INVALID"
  | "FIELD_CONFLICT"
  | "SESSION_ID_INVALID"
  | "TASK_SUMMARY_INVALID"
  | "OWNER_INVALID"
  | "STATUS_INVALID"
  | "LIMIT_MISSING"
  | "LIMIT_INVALID"
  | "LIMIT_NOT_POSITIVE"
  | "LIMIT_ORDER_INVALID"
  | "DECIMALS_INVALID"
  | "TTL_MISSING"
  | "TTL_INVALID"
  | "TTL_TOO_LARGE"
  | "TIMESTAMP_INVALID"
  | "EXPIRY_INVALID"
  | "ASSETS_INVALID"
  | "ASSET_INVALID"
  | "NETWORKS_INVALID"
  | "NETWORK_INVALID"
  | "CONSTRAINTS_INVALID"
  | "ENDPOINT_INVALID"
  | "HOST_INVALID"
  | "PATH_INVALID"
  | "METHOD_INVALID"
  | "PAYTO_INVALID"
  | "REDIRECTS_INVALID";

export interface SessionPolicyIssue {
  readonly code: SessionPolicyIssueCode;
  /** Dotted path of the offending field, e.g. `executionConstraints.allowedHosts[0]`. */
  readonly path: string;
  readonly message: string;
}

/** One allowed asset. A symbol entry matches that symbol on any allowed network. */
export interface PolicyAsset {
  /** `symbol`: a known token symbol such as `USDC`. `address`: a token id. */
  readonly kind: "symbol" | "address";
  readonly input: string;
  /** Canonical symbol for `symbol` entries. */
  readonly symbol?: string;
  /** Normalized token id (lowercase for EVM) for `address` entries. */
  readonly id?: string;
  readonly networkId?: string;
  readonly family?: NetworkFamily;
  readonly decimals?: number;
}

/** `https://host[:port]/path` exact URL, or an origin plus a path prefix. */
export interface AllowedEndpoint {
  readonly input: string;
  readonly origin: string;
  readonly path: string;
  readonly match: "exact" | "prefix";
  /** Uppercase method from a delegation-style `{ method, host, path_prefix }`. */
  readonly method?: string;
}

export interface AllowedHost {
  readonly input: string;
  /** Lowercase host, including `:port` when the entry had a port. */
  readonly host: string;
  /** True for `*.example.com`, which matches subdomains but not `example.com`. */
  readonly wildcard: boolean;
  /** Suffix after `*.` for wildcard entries. */
  readonly suffix?: string;
}

export interface AllowedPath {
  readonly input: string;
  readonly path: string;
  /** `exact` for entries ending in `$`, otherwise `prefix`. */
  readonly match: "exact" | "prefix";
}

export interface AllowedPayTo {
  readonly input: string;
  /** Comparison form: lowercase for EVM addresses, unchanged for Solana. */
  readonly id: string;
  readonly family: "eip155" | "solana";
}

export interface ExecutionConstraints {
  readonly allowedEndpoints: readonly AllowedEndpoint[];
  readonly allowedHosts: readonly AllowedHost[];
  readonly allowedPaths: readonly AllowedPath[];
  /** Uppercase HTTP methods. */
  readonly allowedMethods: readonly string[];
  readonly allowedPayTo: readonly AllowedPayTo[];
  readonly allowRedirects: boolean;
}

export interface ValidatedSessionPolicy {
  readonly sessionId?: string;
  readonly taskSummary?: string;
  readonly owner?: string;
  readonly status: SessionStatus;
  /** Original limit inputs, unchanged. */
  readonly maxAmountPerTx: unknown;
  readonly maxTotalAmount: unknown;
  readonly maxAmountPerTxAtomic: bigint;
  readonly maxTotalAmountAtomic: bigint;
  /** Decimals used to scale human limits. */
  readonly decimals: number;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly ttlMs: number;
  /** Empty means any asset. */
  readonly assets: readonly PolicyAsset[];
  /** Empty means any network. */
  readonly networks: readonly NormalizedNetwork[];
  readonly executionConstraints: ExecutionConstraints;
}

export type SessionPolicyResult =
  | { readonly ok: true; readonly policy: ValidatedSessionPolicy }
  | {
      readonly ok: false;
      readonly issues: readonly SessionPolicyIssue[];
    };

export type TtlParseResult =
  | { readonly ok: true; readonly ttlMs: number; readonly seconds: number }
  | {
      readonly ok: false;
      readonly code: "TTL_INVALID" | "TTL_TOO_LARGE";
      readonly message: string;
    };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

const DURATION_PART = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gy;
const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const UNIT_ORDER: readonly string[] = ["d", "h", "m", "s", "ms"];
const NUMERIC_SECONDS = /^\d+(?:\.\d+)?$/;

function ttlFail(
  code: "TTL_INVALID" | "TTL_TOO_LARGE",
  message: string,
): TtlParseResult {
  return { ok: false, code, message };
}

function finishTtl(ms: number): TtlParseResult {
  if (!Number.isFinite(ms)) {
    return ttlFail("TTL_TOO_LARGE", "ttl is too large");
  }
  const rounded = Math.round(ms);
  if (rounded <= 0) {
    return ttlFail("TTL_INVALID", "ttl must be greater than zero");
  }
  if (!Number.isSafeInteger(rounded)) {
    return ttlFail("TTL_TOO_LARGE", "ttl exceeds the safe integer range in milliseconds");
  }
  return { ok: true, ttlMs: rounded, seconds: rounded / 1000 };
}

/**
 * Parses a session lifetime into milliseconds.
 *
 * Accepts positive finite numbers (seconds), numeric strings of seconds
 * (`"3600"`), and duration strings built from `d`, `h`, `m`, `s` and `ms`
 * parts in descending order, each unit at most once: `"24h"`, `"30m"`,
 * `"7d"`, `"3600s"`, `"1h30m"`, `"1d2h3m4s"`. Whitespace, signs, zero, and
 * out-of-order or repeated units are rejected.
 */
export function parseTtlMs(ttl: unknown): TtlParseResult {
  if (typeof ttl === "number") {
    if (!Number.isFinite(ttl)) {
      return ttlFail("TTL_INVALID", "ttl must be a finite number of seconds");
    }
    if (ttl <= 0) return ttlFail("TTL_INVALID", "ttl must be greater than zero");
    return finishTtl(ttl * 1000);
  }
  if (typeof ttl !== "string") {
    return ttlFail(
      "TTL_INVALID",
      `ttl must be a number of seconds or a duration string, received ${typeName(ttl)}`,
    );
  }
  if (ttl.length === 0) return ttlFail("TTL_INVALID", "ttl must not be empty");
  if (NUMERIC_SECONDS.test(ttl)) {
    const seconds = Number(ttl);
    if (seconds <= 0) return ttlFail("TTL_INVALID", "ttl must be greater than zero");
    return finishTtl(seconds * 1000);
  }
  let total = 0;
  let pos = 0;
  let lastRank = -1;
  let parts = 0;
  while (pos < ttl.length) {
    DURATION_PART.lastIndex = pos;
    const m = DURATION_PART.exec(ttl);
    if (!m || m.index !== pos) {
      return ttlFail(
        "TTL_INVALID",
        'ttl must be seconds or a duration such as "24h", "30m", "7d", or "1h30m"',
      );
    }
    const unit = m[2]!;
    const rank = UNIT_ORDER.indexOf(unit);
    if (rank <= lastRank) {
      return ttlFail(
        "TTL_INVALID",
        "ttl units must appear at most once, in descending order (d, h, m, s, ms)",
      );
    }
    lastRank = rank;
    total += Number(m[1]) * UNIT_MS[unit]!;
    parts++;
    pos = DURATION_PART.lastIndex;
  }
  if (parts === 0) return ttlFail("TTL_INVALID", "ttl must not be empty");
  return finishTtl(total);
}

/** True when the session lifetime has ended at `nowMs` (`nowMs >= expiresAtMs`). */
export function isSessionExpired(
  policy: Pick<ValidatedSessionPolicy, "expiresAtMs">,
  nowMs: number,
): boolean {
  return nowMs >= policy.expiresAtMs;
}

// ---------------------------------------------------------------------------
// Field helpers
// ---------------------------------------------------------------------------

class Issues {
  readonly list: SessionPolicyIssue[] = [];
  add(code: SessionPolicyIssueCode, path: string, message: string): void {
    this.list.push({ code, path, message });
  }
}

function snake(name: string): string {
  return name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a, (_, v: unknown) => (typeof v === "bigint" ? v.toString() + "n" : v)) ===
      JSON.stringify(b, (_, v: unknown) => (typeof v === "bigint" ? v.toString() + "n" : v));
  } catch {
    return false;
  }
}

/**
 * Reads a field by any of its spellings. Reports FIELD_CONFLICT when two
 * spellings disagree.
 */
function pick(
  sources: readonly (readonly [Record<string, unknown>, string])[],
  names: readonly string[],
  issues: Issues,
  label: string,
): unknown {
  let found: unknown;
  let foundAt: string | undefined;
  for (const [obj, prefix] of sources) {
    for (const name of names) {
      for (const key of name === snake(name) ? [name] : [name, snake(name)]) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        const value = obj[key];
        if (value === undefined) continue;
        const at = prefix + key;
        if (foundAt === undefined) {
          found = value;
          foundAt = at;
        } else if (!sameValue(found, value)) {
          issues.add("FIELD_CONFLICT", at, `${label} is given more than once with different values (${foundAt}, ${at})`);
        }
      }
    }
  }
  return found;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) {
      const n = Number(value);
      return Number.isSafeInteger(n) ? n : undefined;
    }
    // ISO-8601 with an explicit zone, so results do not depend on the local zone.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
      const t = Date.parse(value);
      return Number.isFinite(t) && t >= 0 ? t : undefined;
    }
  }
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isSafeInteger(t) && t >= 0 ? t : undefined;
  }
  return undefined;
}

function optionalText(
  value: unknown,
  path: string,
  code: SessionPolicyIssueCode,
  issues: Issues,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    issues.add(code, path, `${path} must be a string, received ${typeName(value)}`);
    return undefined;
  }
  if (value.trim().length === 0) {
    issues.add(code, path, `${path} must not be empty`);
    return undefined;
  }
  if (value.length > maxLength) {
    issues.add(code, path, `${path} must be at most ${maxLength} characters`);
    return undefined;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

function normalizeLimit(
  value: unknown,
  path: string,
  decimals: number,
  mode: AmountInputMode,
  issues: Issues,
): bigint | undefined {
  let amount: unknown = value;
  let useMode: AmountInputMode = mode;
  if (typeof value === "bigint") {
    useMode = "atomic";
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      issues.add("LIMIT_INVALID", path, `${path} must be a finite number`);
      return undefined;
    }
    if (value < 0) {
      issues.add("LIMIT_INVALID", path, `${path} must not be negative`);
      return undefined;
    }
    amount = String(value);
    if (typeof amount === "string" && /[eE]/.test(amount)) {
      issues.add("LIMIT_INVALID", path, `${path} is too small or too large to express as a plain decimal`);
      return undefined;
    }
  } else if (typeof value !== "string") {
    issues.add(
      "LIMIT_INVALID",
      path,
      `${path} must be a decimal string, number, or bigint, received ${typeName(value)}`,
    );
    return undefined;
  }
  const result = normalizePaymentAmount(amount, { mode: useMode, decimals });
  if (!result.ok) {
    const code = result.code === "AMOUNT_NEGATIVE" ? "LIMIT_INVALID" : "LIMIT_INVALID";
    issues.add(code, path, `${path}: ${result.message}`);
    return undefined;
  }
  if (result.value.atomic === 0n) {
    issues.add("LIMIT_NOT_POSITIVE", path, `${path} must be greater than zero`);
    return undefined;
  }
  return result.value.atomic;
}

// ---------------------------------------------------------------------------
// Assets and networks
// ---------------------------------------------------------------------------

const SOLANA_DEFAULT = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

function knownSymbols(): Map<string, { symbol: string; decimals: number }> {
  const map = new Map<string, { symbol: string; decimals: number }>();
  for (const profile of NETWORK_PROFILES) {
    for (const asset of profile.assets) {
      map.set(asset.symbol.toLowerCase(), { symbol: asset.symbol, decimals: asset.decimals });
    }
  }
  return map;
}

function looksLikeAddress(text: string): boolean {
  return /^0x/i.test(text) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text);
}

function normalizeAssets(
  value: unknown,
  networks: readonly NormalizedNetwork[],
  issues: Issues,
): PolicyAsset[] {
  if (value === undefined) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list)) {
    issues.add("ASSETS_INVALID", "assets", `assets must be an array of strings, received ${typeName(value)}`);
    return [];
  }
  const symbols = knownSymbols();
  const out: PolicyAsset[] = [];
  list.forEach((entry: unknown, i: number) => {
    const path = `assets[${i}]`;
    let text: unknown = entry;
    let networkHint: unknown;
    if (isRecord(entry)) {
      text = entry.asset ?? entry.symbol ?? entry.address;
      networkHint = entry.network;
    }
    if (typeof text !== "string" || text.length === 0) {
      issues.add("ASSET_INVALID", path, "asset must be a known symbol, token address, or { asset, network }");
      return;
    }
    const known = symbols.get(text.toLowerCase());
    if (known && networkHint === undefined) {
      if (!out.some((a) => a.kind === "symbol" && a.symbol === known.symbol)) {
        out.push({ kind: "symbol", input: text, symbol: known.symbol, decimals: known.decimals });
      }
      return;
    }
    if (!looksLikeAddress(text)) {
      issues.add(
        "ASSET_INVALID",
        path,
        `asset "${text}" is neither a known symbol (${[...symbols.values()].map((s) => s.symbol).join(", ")}) nor a token address`,
      );
      return;
    }
    const candidates: unknown[] = [];
    if (networkHint !== undefined) candidates.push(networkHint);
    else {
      for (const n of networks) candidates.push(n.id);
      for (const p of NETWORK_PROFILES) candidates.push(p.caip2);
      candidates.push(SOLANA_DEFAULT);
    }
    let normalized: NormalizedAsset | undefined;
    let networkId: string | undefined;
    let lastMessage = "asset could not be normalized";
    for (const candidate of candidates) {
      const net = normalizeNetwork(candidate);
      if (!net.ok) {
        lastMessage = `network: ${net.message}`;
        continue;
      }
      const asset = normalizeAsset(text, net.value.id);
      if (asset.ok && (asset.value.known || networkHint !== undefined)) {
        normalized = asset.value;
        networkId = net.value.id;
        break;
      }
      // Valid on this network but unknown there: keep it as a fallback.
      if (asset.ok && !normalized) {
        normalized = asset.value;
        networkId = net.value.id;
      } else if (!asset.ok) {
        lastMessage = asset.message;
      }
    }
    if (!normalized || networkId === undefined) {
      issues.add("ASSET_INVALID", path, `asset "${text}": ${lastMessage}`);
      return;
    }
    const asset: NormalizedAsset = normalized;
    const existing = out.find(
      (a) => a.kind === "address" && a.id === asset.id && (networkHint === undefined || a.networkId === networkId),
    );
    if (existing) return;
    out.push({
      kind: "address",
      input: text,
      id: asset.id,
      family: asset.family,
      // Without an explicit network the address matches on any network.
      ...(networkHint !== undefined ? { networkId } : {}),
      ...(asset.symbol !== undefined ? { symbol: asset.symbol } : {}),
      ...(asset.decimals !== undefined ? { decimals: asset.decimals } : {}),
    });
  });
  return out;
}

function normalizeNetworks(value: unknown, issues: Issues): NormalizedNetwork[] {
  if (value === undefined) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list)) {
    issues.add("NETWORKS_INVALID", "networks", `networks must be an array of strings, received ${typeName(value)}`);
    return [];
  }
  const out: NormalizedNetwork[] = [];
  list.forEach((entry: unknown, i: number) => {
    const net = normalizeNetwork(entry);
    if (!net.ok) {
      issues.add("NETWORK_INVALID", `networks[${i}]`, net.message);
      return;
    }
    if (!out.some((n) => n.id === net.value.id)) out.push(net.value);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Execution constraints
// ---------------------------------------------------------------------------

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_EVM = /^0x0{40}$/i;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function parseHttpUrl(text: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  return url;
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

function normalizeEndpointEntry(
  entry: unknown,
  path: string,
  issues: Issues,
): AllowedEndpoint | undefined {
  if (isRecord(entry)) {
    // Delegation form: { method, host, path_prefix }.
    const host = entry.host;
    const prefix = entry.pathPrefix ?? entry.path_prefix ?? entry.path ?? "/";
    const method = entry.method;
    if (typeof host !== "string" || host.length === 0) {
      issues.add("ENDPOINT_INVALID", path, "endpoint object needs a host");
      return undefined;
    }
    if (typeof prefix !== "string" || !prefix.startsWith("/")) {
      issues.add("ENDPOINT_INVALID", path, "endpoint path_prefix must start with /");
      return undefined;
    }
    let m: string | undefined;
    if (method !== undefined && method !== "*") {
      if (typeof method !== "string" || !HTTP_METHODS.includes(method.toUpperCase())) {
        issues.add("METHOD_INVALID", path + ".method", "endpoint method must be an HTTP method");
        return undefined;
      }
      m = method.toUpperCase();
    }
    const scheme = typeof entry.scheme === "string" ? entry.scheme.replace(/:$/, "") : "https";
    const base = parseHttpUrl(`${scheme}://${host}`);
    if (!base || base.pathname !== "/" || host.includes("/")) {
      issues.add("ENDPOINT_INVALID", path, `endpoint host "${host}" is invalid`);
      return undefined;
    }
    return {
      input: `${m ?? "*"} ${base.origin}${prefix}`,
      origin: base.origin,
      path: prefix,
      match: "prefix",
      ...(m !== undefined ? { method: m } : {}),
    };
  }
  if (typeof entry !== "string" || entry.length === 0) {
    issues.add("ENDPOINT_INVALID", path, "endpoint must be a URL string or { method, host, path_prefix }");
    return undefined;
  }
  let text = entry;
  let match: "exact" | "prefix" = "exact";
  if (text.endsWith("*")) {
    match = "prefix";
    text = text.slice(0, -1);
  } else if (text.length > "https://x".length && text.endsWith("/") && !/^https?:\/\/[^/]+\/$/i.test(text)) {
    match = "prefix";
  }
  if (/^https?:\/\/[^/]+\/?$/i.test(text)) match = "prefix";
  const url = parseHttpUrl(text);
  if (!url || text.includes("?") || text.includes("#")) {
    issues.add("ENDPOINT_INVALID", path, `endpoint "${entry}" must be an absolute http(s) URL without query or fragment`);
    return undefined;
  }
  return { input: entry, origin: url.origin, path: url.pathname, match };
}

function normalizeHostEntry(entry: unknown, path: string, issues: Issues): AllowedHost | undefined {
  if (typeof entry !== "string" || entry.length === 0) {
    issues.add("HOST_INVALID", path, "host must be a non-empty string");
    return undefined;
  }
  const lower = entry.toLowerCase();
  if (lower.startsWith("*.")) {
    const suffix = lower.slice(2);
    const hostPart = suffix.split(":")[0] ?? "";
    if (!HOSTNAME.test(hostPart) || !hostPart.includes(".") || !/^[^:]+(:\d{1,5})?$/.test(suffix)) {
      issues.add("HOST_INVALID", path, `wildcard host "${entry}" must look like *.example.com`);
      return undefined;
    }
    return { input: entry, host: suffix, wildcard: true, suffix };
  }
  if (!/^[^:/?#@\s]+(:\d{1,5})?$/.test(lower) || lower.includes("*")) {
    issues.add("HOST_INVALID", path, `host "${entry}" is invalid (wildcards are only allowed as a leading *.)`);
    return undefined;
  }
  const probe = parseHttpUrl("https://" + lower);
  if (!probe || probe.host !== lower.replace(/:443$/, "")) {
    issues.add("HOST_INVALID", path, `host "${entry}" is invalid`);
    return undefined;
  }
  return { input: entry, host: probe.host, wildcard: false };
}

function normalizePathEntry(entry: unknown, path: string, issues: Issues): AllowedPath | undefined {
  if (typeof entry !== "string" || !entry.startsWith("/")) {
    issues.add("PATH_INVALID", path, "path must be a string starting with /");
    return undefined;
  }
  if (/[?#\s]/.test(entry)) {
    issues.add("PATH_INVALID", path, `path "${entry}" must not contain whitespace, ? or #`);
    return undefined;
  }
  if (entry.endsWith("$")) {
    return { input: entry, path: entry.slice(0, -1), match: "exact" };
  }
  return { input: entry, path: entry, match: "prefix" };
}

function normalizePayToEntry(entry: unknown, path: string, issues: Issues): AllowedPayTo | undefined {
  if (typeof entry !== "string") {
    issues.add("PAYTO_INVALID", path, "payTo must be a string address");
    return undefined;
  }
  if (EVM_ADDRESS.test(entry)) {
    if (ZERO_EVM.test(entry)) {
      issues.add("PAYTO_INVALID", path, "payTo must not be the zero address");
      return undefined;
    }
    return { input: entry, id: entry.toLowerCase(), family: "eip155" };
  }
  if (!entry.startsWith("0x") && BASE58.test(entry)) {
    return { input: entry, id: entry, family: "solana" };
  }
  issues.add("PAYTO_INVALID", path, `payTo "${entry}" must be an EVM address or a Solana base58 address`);
  return undefined;
}

function stringList(
  value: unknown,
  path: string,
  code: SessionPolicyIssueCode,
  issues: Issues,
): readonly unknown[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && code !== "CONSTRAINTS_INVALID") return [value];
  if (!Array.isArray(value)) {
    issues.add(code, path, `${path} must be an array, received ${typeName(value)}`);
    return undefined;
  }
  return value;
}

const CONSTRAINT_KEYS: Readonly<Record<string, string>> = {
  allowedEndpoints: "allowedEndpoints",
  allowed_endpoints: "allowedEndpoints",
  allowedHosts: "allowedHosts",
  allowed_hosts: "allowedHosts",
  allowedPaths: "allowedPaths",
  allowed_paths: "allowedPaths",
  allowedMethods: "allowedMethods",
  allowed_methods: "allowedMethods",
  allowedPayTo: "allowedPayTo",
  allowed_pay_to: "allowedPayTo",
  allowRedirects: "allowRedirects",
  allow_redirects: "allowRedirects",
};

interface RawConstraints {
  [key: string]: { value: unknown; path: string } | undefined;
}

function collectConstraints(value: unknown, path: string, issues: Issues, out: RawConstraints): void {
  if (!isRecord(value)) {
    issues.add("CONSTRAINTS_INVALID", path, `${path} must be an object`);
    return;
  }
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    const canonical = CONSTRAINT_KEYS[key];
    if (canonical) {
      const prev = out[canonical];
      if (prev && !sameValue(prev.value, v)) {
        issues.add("FIELD_CONFLICT", `${path}.${key}`, `${canonical} is given more than once with different values`);
      } else if (!prev) {
        out[canonical] = { value: v, path: `${path}.${key}` };
      }
      continue;
    }
    if (key === "x402" || key === "x402_http" || key === "x402Http") {
      collectConstraints(v, `${path}.${key}`, issues, out);
      continue;
    }
    if (key === "scope_mode" || key === "scopeMode") {
      if (v !== "scoped" && v !== "unscoped" && v !== "open") {
        issues.add("CONSTRAINTS_INVALID", `${path}.${key}`, 'scope_mode must be "scoped" or "unscoped"');
      }
      continue;
    }
    issues.add("CONSTRAINTS_INVALID", `${path}.${key}`, `unknown execution constraint "${key}"`);
  }
}

function normalizeConstraints(value: unknown, issues: Issues): ExecutionConstraints {
  const raw: RawConstraints = {};
  if (value !== undefined) collectConstraints(value, "executionConstraints", issues, raw);

  const allowedEndpoints: AllowedEndpoint[] = [];
  const endpoints = raw.allowedEndpoints;
  if (endpoints) {
    const list = stringList(endpoints.value, endpoints.path, "ENDPOINT_INVALID", issues);
    list?.forEach((e, i) => {
      const n = normalizeEndpointEntry(e, `${endpoints.path}[${i}]`, issues);
      if (n) allowedEndpoints.push(n);
    });
  }

  const allowedHosts: AllowedHost[] = [];
  const hosts = raw.allowedHosts;
  if (hosts) {
    const list = stringList(hosts.value, hosts.path, "HOST_INVALID", issues);
    list?.forEach((e, i) => {
      const n = normalizeHostEntry(e, `${hosts.path}[${i}]`, issues);
      if (n) allowedHosts.push(n);
    });
  }

  const allowedPaths: AllowedPath[] = [];
  const paths = raw.allowedPaths;
  if (paths) {
    const list = stringList(paths.value, paths.path, "PATH_INVALID", issues);
    list?.forEach((e, i) => {
      const n = normalizePathEntry(e, `${paths.path}[${i}]`, issues);
      if (n) allowedPaths.push(n);
    });
  }

  const allowedMethods: string[] = [];
  const methods = raw.allowedMethods;
  if (methods) {
    const list = stringList(methods.value, methods.path, "METHOD_INVALID", issues);
    list?.forEach((e, i) => {
      if (typeof e !== "string" || !HTTP_METHODS.includes(e.toUpperCase())) {
        issues.add("METHOD_INVALID", `${methods.path}[${i}]`, `method must be one of ${HTTP_METHODS.join(", ")}`);
        return;
      }
      const up = e.toUpperCase();
      if (!allowedMethods.includes(up)) allowedMethods.push(up);
    });
  }

  const allowedPayTo: AllowedPayTo[] = [];
  const payees = raw.allowedPayTo;
  if (payees) {
    const list = stringList(payees.value, payees.path, "PAYTO_INVALID", issues);
    list?.forEach((e, i) => {
      const n = normalizePayToEntry(e, `${payees.path}[${i}]`, issues);
      if (n && !allowedPayTo.some((p) => p.id === n.id)) allowedPayTo.push(n);
    });
  }

  let allowRedirects = false;
  const redirects = raw.allowRedirects;
  if (redirects) {
    if (typeof redirects.value !== "boolean") {
      issues.add("REDIRECTS_INVALID", redirects.path, "allowRedirects must be a boolean");
    } else {
      allowRedirects = redirects.value;
    }
  }

  return { allowedEndpoints, allowedHosts, allowedPaths, allowedMethods, allowedPayTo, allowRedirects };
}

// ---------------------------------------------------------------------------
// Policy validation
// ---------------------------------------------------------------------------

/**
 * Validates and normalizes a session policy.
 *
 * Limits accept atomic bigints, atomic integer strings (with
 * `amountMode: "atomic"`), or human decimal strings and numbers scaled by
 * `decimals` (default 6). `maxTotalAmount` defaults to `maxAmountPerTx` when
 * omitted and must be at least `maxAmountPerTx`. The lifetime comes from
 * `ttl`/`ttlMs`, from `expiresAtMs`, or both (which must agree). Every
 * problem is reported; the result is `{ ok: true, policy }` or
 * `{ ok: false, issues }`.
 */
export function validateSessionPolicy(
  input: unknown,
  options?: ValidateSessionPolicyOptions,
): SessionPolicyResult {
  const issues = new Issues();
  if (!isRecord(input)) {
    issues.add("POLICY_NOT_OBJECT", "", `session policy must be an object, received ${typeName(input)}`);
    return { ok: false, issues: issues.list };
  }

  let decimals = DEFAULT_POLICY_DECIMALS;
  let amountMode: AmountInputMode = "decimal";
  let nowMs = Date.now();
  let defaultStatus: SessionStatus = "active";
  if (options !== undefined) {
    if (!isRecord(options)) {
      issues.add("OPTIONS_INVALID", "options", "options must be an object");
    } else {
      if (options.decimals !== undefined) {
        const d = options.decimals;
        if (typeof d === "number" && Number.isSafeInteger(d) && d >= 0 && d <= MAX_TOKEN_DECIMALS) {
          decimals = d;
        } else {
          issues.add("DECIMALS_INVALID", "options.decimals", `decimals must be an integer from 0 to ${MAX_TOKEN_DECIMALS}`);
        }
      }
      if (options.amountMode !== undefined) {
        if (options.amountMode === "atomic" || options.amountMode === "decimal") {
          amountMode = options.amountMode;
        } else {
          issues.add("OPTIONS_INVALID", "options.amountMode", 'amountMode must be "atomic" or "decimal"');
        }
      }
      if (options.nowMs !== undefined) {
        if (typeof options.nowMs === "number" && Number.isSafeInteger(options.nowMs) && options.nowMs >= 0) {
          nowMs = options.nowMs;
        } else {
          issues.add("OPTIONS_INVALID", "options.nowMs", "nowMs must be a non-negative safe integer");
        }
      }
      if (options.defaultStatus !== undefined) {
        if ((SESSION_STATUSES as readonly unknown[]).includes(options.defaultStatus)) defaultStatus = options.defaultStatus as SessionStatus;
        else issues.add("OPTIONS_INVALID", "options.defaultStatus", "defaultStatus must be a session status");
      }
    }
  }
  if (input.decimals !== undefined) {
    const d = input.decimals;
    if (typeof d === "number" && Number.isSafeInteger(d) && d >= 0 && d <= MAX_TOKEN_DECIMALS) {
      if (options?.decimals !== undefined && options.decimals !== d) {
        issues.add("FIELD_CONFLICT", "decimals", "decimals differs between the policy and options");
      }
      decimals = d;
    } else {
      issues.add("DECIMALS_INVALID", "decimals", `decimals must be an integer from 0 to ${MAX_TOKEN_DECIMALS}`);
    }
  }

  const sources: (readonly [Record<string, unknown>, string])[] = [[input, ""]];
  const paymentPolicy = input.paymentPolicy ?? input.payment_policy;
  if (paymentPolicy !== undefined) {
    if (isRecord(paymentPolicy)) sources.push([paymentPolicy, "payment_policy."]);
    else issues.add("POLICY_NOT_OBJECT", "payment_policy", "payment_policy must be an object");
  }
  const task = input.task;
  if (task !== undefined) {
    if (isRecord(task)) sources.push([task, "task."]);
    else issues.add("POLICY_NOT_OBJECT", "task", "task must be an object");
  }

  const sessionId = optionalText(
    pick(sources, ["sessionId", "session_id"], issues, "sessionId"),
    "sessionId",
    "SESSION_ID_INVALID",
    issues,
    256,
  );
  const summaryRaw = pick(sources, ["taskSummary"], issues, "taskSummary") ??
    (isRecord(task) ? task.summary : undefined);
  const taskSummary = optionalText(summaryRaw, "taskSummary", "TASK_SUMMARY_INVALID", issues, 2000);
  const owner = optionalText(pick(sources, ["owner"], issues, "owner"), "owner", "OWNER_INVALID", issues, 256);

  let status: SessionStatus = defaultStatus;
  const statusRaw = pick(sources, ["status"], issues, "status");
  if (statusRaw !== undefined) {
    if (typeof statusRaw === "string" && (SESSION_STATUSES as readonly string[]).includes(statusRaw.toLowerCase())) {
      status = statusRaw.toLowerCase() as SessionStatus;
    } else {
      issues.add("STATUS_INVALID", "status", `status must be one of ${SESSION_STATUSES.join(", ")}`);
    }
  }

  const perTxRaw = pick(sources, ["maxAmountPerTx"], issues, "maxAmountPerTx");
  const totalRaw = pick(sources, ["maxTotalAmount"], issues, "maxTotalAmount");
  let perTx: bigint | undefined;
  if (perTxRaw === undefined) {
    issues.add("LIMIT_MISSING", "maxAmountPerTx", "maxAmountPerTx is required");
  } else {
    perTx = normalizeLimit(perTxRaw, "maxAmountPerTx", decimals, amountMode, issues);
  }
  let total: bigint | undefined;
  if (totalRaw === undefined) {
    total = perTx;
  } else {
    total = normalizeLimit(totalRaw, "maxTotalAmount", decimals, amountMode, issues);
  }
  if (perTx !== undefined && total !== undefined && perTx > total) {
    issues.add("LIMIT_ORDER_INVALID", "maxAmountPerTx", "maxAmountPerTx must not exceed maxTotalAmount");
  }

  // Lifetime.
  const createdRaw = pick(sources, ["createdAtMs", "createdAt"], issues, "createdAtMs");
  let createdAtMs = nowMs;
  if (createdRaw !== undefined) {
    const t = parseTimestamp(createdRaw);
    if (t === undefined) issues.add("TIMESTAMP_INVALID", "createdAtMs", "createdAtMs must be epoch milliseconds or an ISO-8601 timestamp with a zone");
    else createdAtMs = t;
  }
  const expiresRaw = pick(sources, ["expiresAtMs", "expiresAt"], issues, "expiresAtMs");
  let expiresAt: number | undefined;
  if (expiresRaw !== undefined) {
    const t = parseTimestamp(expiresRaw);
    if (t === undefined) issues.add("TIMESTAMP_INVALID", "expiresAtMs", "expiresAtMs must be epoch milliseconds or an ISO-8601 timestamp with a zone");
    else expiresAt = t;
  }
  const ttlRaw = pick(sources, ["ttl"], issues, "ttl");
  const ttlSecondsRaw = ttlRaw === undefined ? pick(sources, ["ttlSeconds"], issues, "ttl") : undefined;
  const ttlMsRaw = pick(sources, ["ttlMs"], issues, "ttlMs");
  let ttlMs: number | undefined;
  if (ttlRaw !== undefined || ttlSecondsRaw !== undefined) {
    const parsed = parseTtlMs(ttlRaw !== undefined ? ttlRaw : ttlSecondsRaw);
    if (!parsed.ok) issues.add(parsed.code, "ttl", parsed.message);
    else ttlMs = parsed.ttlMs;
  }
  if (ttlMsRaw !== undefined) {
    if (typeof ttlMsRaw === "number" && Number.isSafeInteger(ttlMsRaw) && ttlMsRaw > 0) {
      if (ttlMs !== undefined && ttlMs !== ttlMsRaw) {
        issues.add("FIELD_CONFLICT", "ttlMs", "ttlMs disagrees with ttl");
      }
      ttlMs = ttlMsRaw;
    } else {
      issues.add("TTL_INVALID", "ttlMs", "ttlMs must be a positive safe integer");
    }
  }

  let expiresAtMs: number;
  if (ttlMs === undefined && expiresAt === undefined) {
    if (ttlRaw === undefined && ttlSecondsRaw === undefined && ttlMsRaw === undefined && expiresRaw === undefined) {
      issues.add("TTL_MISSING", "ttl", "a ttl or expiresAtMs is required");
    }
    expiresAtMs = createdAtMs;
  } else if (ttlMs !== undefined && expiresAt !== undefined) {
    if (createdAtMs + ttlMs !== expiresAt) {
      issues.add("EXPIRY_INVALID", "expiresAtMs", "expiresAtMs must equal createdAtMs + ttl");
    }
    expiresAtMs = expiresAt;
  } else if (ttlMs !== undefined) {
    expiresAtMs = createdAtMs + ttlMs;
    if (!Number.isSafeInteger(expiresAtMs)) {
      issues.add("TTL_TOO_LARGE", "ttl", "createdAtMs + ttl exceeds the safe integer range");
    }
  } else {
    expiresAtMs = expiresAt!;
    ttlMs = expiresAtMs - createdAtMs;
    if (ttlMs <= 0) {
      issues.add("EXPIRY_INVALID", "expiresAtMs", "expiresAtMs must be after createdAtMs");
    }
  }
  const finalTtlMs = ttlMs ?? 0;

  const networks = normalizeNetworks(pick(sources, ["networks"], issues, "networks"), issues);
  const assets = normalizeAssets(pick(sources, ["assets"], issues, "assets"), networks, issues);
  const executionConstraints = normalizeConstraints(
    pick([[input, ""]], ["executionConstraints"], issues, "executionConstraints"),
    issues,
  );

  if (issues.list.length > 0 || perTx === undefined || total === undefined) {
    return { ok: false, issues: issues.list };
  }
  if (perTx > UINT256_MAX || total > UINT256_MAX) {
    return { ok: false, issues: [{ code: "LIMIT_INVALID", path: "maxTotalAmount", message: "limit exceeds uint256" }] };
  }

  const policy: ValidatedSessionPolicy = {
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(taskSummary !== undefined ? { taskSummary } : {}),
    ...(owner !== undefined ? { owner } : {}),
    status,
    maxAmountPerTx: perTxRaw,
    maxTotalAmount: totalRaw ?? perTxRaw,
    maxAmountPerTxAtomic: perTx,
    maxTotalAmountAtomic: total,
    decimals,
    createdAtMs,
    expiresAtMs,
    ttlMs: finalTtlMs,
    assets,
    networks,
    executionConstraints,
  };
  return { ok: true, policy };
}

/** Path prefix test on segment boundaries: `/api` matches `/api` and `/api/x` but not `/apix`. */
export function pathHasPrefix(path: string, prefix: string): boolean {
  if (prefix === "/" || prefix === "") return true;
  const p = stripTrailingSlash(prefix);
  if (path === p) return true;
  return path.startsWith(p.endsWith("/") ? p : p + "/");
}
