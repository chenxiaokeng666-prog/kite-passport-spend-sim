/**
 * Optional, read-only check of a settlement transaction through a Kite JSON-RPC.
 *
 * This never signs, broadcasts, or sends a transaction, and it never needs a
 * private key. The only methods used are `eth_chainId` and
 * `eth_getTransactionReceipt`.
 *
 * The check is optional: callers that do not supply an RPC URL or a mock
 * transport get status `skipped`. Tests inject a transport, so the default
 * test path does not contact a live network.
 *
 * Documented Kite endpoints (https://docs.gokite.ai/kite-chain/1-getting-started/network-information):
 * - mainnet eip155:2366: https://rpc.gokite.ai/
 * - testnet eip155:2368: https://rpc-testnet.gokite.ai/
 * The URL is configurable. Nothing here calls those endpoints unless the
 * caller asks for a live read.
 */

import { KITE_MAINNET_CAIP2, KITE_TESTNET_CAIP2, resolveNetwork } from "./networks.ts";

export const KITE_MAINNET_RPC_URL = "https://rpc.gokite.ai/";
export const KITE_TESTNET_RPC_URL = "https://rpc-testnet.gokite.ai/";

/** ERC-20 Transfer(address,address,uint256) topic. */
export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export type RpcTransport = (
  url: string,
  request: { readonly method: string; readonly params: readonly unknown[] },
) => Promise<unknown>;

export type OnchainStatus =
  | "skipped"
  | "confirmed"
  | "mismatch"
  | "not_found"
  | "failed"
  | "malformed"
  | "unsupported_network"
  | "rpc_error";

export interface OnchainIssue {
  readonly code: string;
  readonly message: string;
}

export interface OnchainCheckResult {
  /** Always true: this helper only reads chain state. */
  readonly readOnly: true;
  /** Always true: the check is optional and is skipped when no RPC source is given. */
  readonly optional: true;
  readonly status: OnchainStatus;
  readonly confirmed: boolean;
  readonly networkId?: string;
  readonly rpcUrl?: string;
  readonly transaction?: string;
  readonly chainId?: string;
  readonly receiptStatus?: string;
  readonly blockNumber?: string;
  readonly transferMatched?: boolean;
  readonly issues: readonly OnchainIssue[];
}

export interface OnchainExpectation {
  readonly transaction: string;
  readonly network: string;
  readonly asset?: string;
  readonly payTo?: string;
  readonly amountAtomic?: string | bigint;
}

export interface OnchainCheckOptions {
  /** JSON-RPC URL. Required for a live read unless `transport` or `rpcResponse` is supplied. */
  readonly rpcUrl?: string;
  /** Injected transport. When set, no network request is made by this module. */
  readonly transport?: RpcTransport;
  /**
   * Mock JSON-RPC payloads keyed by method, or a single receipt response.
   * Used by tests and by the CLI `--rpc-response` file.
   */
  readonly rpcResponses?: Readonly<Record<string, unknown>>;
  /** Compare an ERC-20 Transfer log when asset, payTo, or amount is known. Default true when any of those is present. */
  readonly checkTransfer?: boolean;
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export function defaultKiteRpcUrl(networkId: string): string | undefined {
  if (networkId === KITE_MAINNET_CAIP2) return KITE_MAINNET_RPC_URL;
  if (networkId === KITE_TESTNET_CAIP2) return KITE_TESTNET_RPC_URL;
  return undefined;
}

function issue(code: string, message: string): OnchainIssue {
  return { code, message };
}

function result(
  status: OnchainStatus,
  issues: readonly OnchainIssue[],
  extra: Partial<OnchainCheckResult> = {},
): OnchainCheckResult {
  return {
    readOnly: true,
    optional: true,
    status,
    confirmed: status === "confirmed",
    issues,
    ...extra,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hexChainId(networkId: string): string | undefined {
  if (networkId === KITE_MAINNET_CAIP2) return "0x93e";
  if (networkId === KITE_TESTNET_CAIP2) return "0x940";
  return undefined;
}

function normalizeHex(value: string): string {
  return value.toLowerCase();
}

function parseQuantity(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return undefined;
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

function topicAddress(topic: unknown): string | undefined {
  if (typeof topic !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return undefined;
  return "0x" + topic.slice(26).toLowerCase();
}

async function defaultTransport(
  url: string,
  request: { readonly method: string; readonly params: readonly unknown[] },
): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: request.method, params: request.params }),
  });
  const text = await response.text();
  if (!response.ok) {
    return { httpStatus: response.status, body: text };
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { invalidJson: true, body: text };
  }
}

function mockTransport(responses: Readonly<Record<string, unknown>>): RpcTransport {
  return async (_url, request) => {
    if (!Object.hasOwn(responses, request.method)) {
      return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "mock has no response for " + request.method } };
    }
    return responses[request.method];
  };
}

function unwrapRpc(payload: unknown): { ok: true; result: unknown } | { ok: false; status: OnchainStatus; issue: OnchainIssue } {
  if (!isRecord(payload)) {
    return { ok: false, status: "malformed", issue: issue("RPC_RESPONSE_NOT_OBJECT", "RPC response must be a JSON object") };
  }
  if (payload["invalidJson"] === true) {
    return { ok: false, status: "malformed", issue: issue("RPC_RESPONSE_INVALID_JSON", "RPC response was not valid JSON") };
  }
  if (typeof payload["httpStatus"] === "number") {
    return {
      ok: false,
      status: "rpc_error",
      issue: issue("RPC_HTTP_ERROR", "RPC HTTP status " + String(payload["httpStatus"])),
    };
  }
  if (payload["error"] !== undefined) {
    const err = payload["error"];
    const message = isRecord(err) && typeof err["message"] === "string" ? err["message"] : "RPC returned an error";
    return { ok: false, status: "rpc_error", issue: issue("RPC_ERROR", message) };
  }
  if (!Object.hasOwn(payload, "result")) {
    return { ok: false, status: "malformed", issue: issue("RPC_RESULT_MISSING", "RPC response has no result") };
  }
  if (payload["jsonrpc"] !== undefined && payload["jsonrpc"] !== "2.0") {
    return { ok: false, status: "malformed", issue: issue("RPC_VERSION_INVALID", "RPC response jsonrpc must be 2.0") };
  }
  return { ok: true, result: payload["result"] };
}

function findTransfer(
  logs: unknown,
  expected: { asset?: string; payTo?: string; amount?: bigint },
): { matched: boolean; reason?: string } {
  if (!Array.isArray(logs)) return { matched: false, reason: "transaction receipt logs must be an array" };
  let sawTransfer = false;
  for (const log of logs) {
    if (!isRecord(log)) continue;
    const topics = log["topics"];
    if (!Array.isArray(topics) || topics.length < 3) continue;
    if (typeof topics[0] !== "string" || normalizeHex(topics[0]) !== ERC20_TRANSFER_TOPIC) continue;
    sawTransfer = true;
    const address = typeof log["address"] === "string" ? log["address"].toLowerCase() : undefined;
    const to = topicAddress(topics[2]);
    const amount = parseQuantity(log["data"]);
    if (expected.asset && address !== expected.asset.toLowerCase()) continue;
    if (expected.payTo && to !== expected.payTo.toLowerCase()) continue;
    if (expected.amount !== undefined && amount !== expected.amount) continue;
    return { matched: true };
  }
  if (!sawTransfer) return { matched: false, reason: "no ERC-20 Transfer log was found" };
  return { matched: false, reason: "no ERC-20 Transfer log matched the expected asset, recipient, or amount" };
}

/**
 * Optionally checks that a settlement transaction is present and successful
 * on a Kite chain. Read-only. Skipped when no RPC URL, transport, or mock
 * response is provided.
 */
export async function checkSettlementOnChain(
  expectation: OnchainExpectation,
  options: OnchainCheckOptions = {},
): Promise<OnchainCheckResult> {
  const resolved = resolveNetwork(expectation.network);
  const networkId = resolved?.id;
  const base = {
    ...(networkId ? { networkId } : {}),
    transaction: expectation.transaction,
  };

  if (!TX_HASH.test(expectation.transaction)) {
    return result("mismatch", [issue("TX_HASH_INVALID", "transaction must be a 0x-prefixed 32-byte hash")], base);
  }
  if (!networkId || (networkId !== KITE_MAINNET_CAIP2 && networkId !== KITE_TESTNET_CAIP2)) {
    return result(
      "unsupported_network",
      [issue("NETWORK_NOT_KITE", "on-chain settlement checks are only defined for Kite mainnet (eip155:2366) and testnet (eip155:2368)")],
      base,
    );
  }

  const mocked = options.rpcResponses !== undefined;
  const transport = options.transport ?? (mocked ? mockTransport(options.rpcResponses!) : undefined);
  const rpcUrl = options.rpcUrl ?? (transport ? "mock://kite-rpc" : undefined);
  if (!transport && !options.rpcUrl) {
    return result(
      "skipped",
      [issue("RPC_NOT_REQUESTED", "optional read-only Kite RPC check skipped because no RPC URL or mock response was supplied")],
      base,
    );
  }
  const call = transport ?? defaultTransport;
  const url = rpcUrl!;

  let chainPayload: unknown;
  let receiptPayload: unknown;
  try {
    chainPayload = await call(url, { method: "eth_chainId", params: [] });
    receiptPayload = await call(url, { method: "eth_getTransactionReceipt", params: [expectation.transaction] });
  } catch (err) {
    const message = err instanceof Error ? err.message : "RPC transport failed";
    return result("rpc_error", [issue("RPC_TRANSPORT_FAILED", message)], { ...base, rpcUrl: url });
  }

  const chain = unwrapRpc(chainPayload);
  if (!chain.ok) return result(chain.status, [chain.issue], { ...base, rpcUrl: url });
  if (typeof chain.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(chain.result)) {
    return result("malformed", [issue("CHAIN_ID_INVALID", "eth_chainId result must be a hex quantity")], { ...base, rpcUrl: url });
  }
  const expectedChain = hexChainId(networkId)!;
  const chainId = normalizeHex(chain.result);
  if (BigInt(chainId) !== BigInt(expectedChain)) {
    return result(
      "mismatch",
      [issue("CHAIN_ID_MISMATCH", "RPC chain id " + chainId + " does not match " + networkId)],
      { ...base, rpcUrl: url, chainId },
    );
  }

  const receipt = unwrapRpc(receiptPayload);
  if (!receipt.ok) return result(receipt.status, [receipt.issue], { ...base, rpcUrl: url, chainId });
  if (receipt.result === null) {
    return result("not_found", [issue("TX_NOT_FOUND", "eth_getTransactionReceipt returned null")], {
      ...base,
      rpcUrl: url,
      chainId,
    });
  }
  if (!isRecord(receipt.result)) {
    return result("malformed", [issue("TX_RECEIPT_INVALID", "transaction receipt must be an object or null")], {
      ...base,
      rpcUrl: url,
      chainId,
    });
  }

  const txHash = receipt.result["transactionHash"];
  if (typeof txHash !== "string" || !TX_HASH.test(txHash)) {
    return result("malformed", [issue("TX_RECEIPT_HASH_INVALID", "transaction receipt hash is missing or malformed")], {
      ...base,
      rpcUrl: url,
      chainId,
    });
  }
  if (normalizeHex(txHash) !== normalizeHex(expectation.transaction)) {
    return result("mismatch", [issue("TX_HASH_MISMATCH", "RPC receipt transaction hash does not match the settlement transaction")], {
      ...base,
      rpcUrl: url,
      chainId,
    });
  }

  const status = receipt.result["status"];
  if (typeof status !== "string" || !/^0x[0-9a-fA-F]+$/.test(status)) {
    return result("malformed", [issue("TX_STATUS_INVALID", "transaction receipt status is missing or malformed")], {
      ...base,
      rpcUrl: url,
      chainId,
    });
  }
  const blockNumber = typeof receipt.result["blockNumber"] === "string" ? receipt.result["blockNumber"] : undefined;
  if (BigInt(status) !== 1n) {
    return result("failed", [issue("TX_FAILED", "transaction receipt status is not success")], {
      ...base,
      rpcUrl: url,
      chainId,
      receiptStatus: normalizeHex(status),
      ...(blockNumber ? { blockNumber } : {}),
    });
  }

  const amount =
    expectation.amountAtomic === undefined
      ? undefined
      : typeof expectation.amountAtomic === "bigint"
        ? expectation.amountAtomic
        : /^\d+$/.test(expectation.amountAtomic)
          ? BigInt(expectation.amountAtomic)
          : undefined;
  if (expectation.amountAtomic !== undefined && amount === undefined) {
    return result("mismatch", [issue("AMOUNT_INVALID", "expected amount must be a decimal atomic integer")], {
      ...base,
      rpcUrl: url,
      chainId,
    });
  }

  const wantTransfer =
    options.checkTransfer ??
    (expectation.asset !== undefined || expectation.payTo !== undefined || amount !== undefined);
  let transferMatched: boolean | undefined;
  if (wantTransfer) {
    const transfer = findTransfer(receipt.result["logs"], {
      ...(expectation.asset ? { asset: expectation.asset } : {}),
      ...(expectation.payTo ? { payTo: expectation.payTo } : {}),
      ...(amount !== undefined ? { amount } : {}),
    });
    transferMatched = transfer.matched;
    if (!transfer.matched) {
      return result("mismatch", [issue("TRANSFER_MISMATCH", transfer.reason ?? "transfer log mismatch")], {
        ...base,
        rpcUrl: url,
        chainId,
        receiptStatus: normalizeHex(status),
        transferMatched: false,
        ...(blockNumber ? { blockNumber } : {}),
      });
    }
  }

  return result("confirmed", [], {
    ...base,
    rpcUrl: url,
    chainId,
    receiptStatus: normalizeHex(status),
    ...(transferMatched !== undefined ? { transferMatched } : {}),
    ...(blockNumber ? { blockNumber } : {}),
  });
}
