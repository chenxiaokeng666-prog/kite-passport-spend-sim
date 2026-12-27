import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  checkSettlementOnChain,
  ERC20_TRANSFER_TOPIC,
  KITE_TESTNET_RPC_URL,
} from "../src/onchain.ts";

const TX = "0x" + "cd".repeat(32);
const ASSET = "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A";
const PAY_TO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
const AMOUNT = 1000n;

function topic(address: string): string {
  return "0x" + "0".repeat(24) + address.slice(2).toLowerCase();
}

function receiptResult(overrides: Record<string, unknown> = {}) {
  return {
    transactionHash: TX,
    status: "0x1",
    blockNumber: "0x10",
    logs: [
      {
        address: ASSET,
        topics: [ERC20_TRANSFER_TOPIC, topic("0x" + "11".repeat(20)), topic(PAY_TO)],
        data: "0x" + AMOUNT.toString(16),
      },
    ],
    ...overrides,
  };
}

function okResponses(receipt: unknown = receiptResult()) {
  return {
    eth_chainId: { jsonrpc: "2.0", id: 1, result: "0x940" },
    eth_getTransactionReceipt: { jsonrpc: "2.0", id: 1, result: receipt },
  };
}

describe("optional read-only Kite RPC settlement check", () => {
  test("skips when no RPC URL or mock is supplied", async () => {
    const result = await checkSettlementOnChain({ transaction: TX, network: "kite-testnet" });
    assert.equal(result.status, "skipped");
    assert.equal(result.readOnly, true);
    assert.equal(result.optional, true);
    assert.equal(result.confirmed, false);
  });

  test("confirms a successful receipt and matching transfer from a mock", async () => {
    const calls: string[] = [];
    const result = await checkSettlementOnChain(
      {
        transaction: TX,
        network: "eip155:2368",
        asset: ASSET,
        payTo: PAY_TO,
        amountAtomic: AMOUNT,
      },
      {
        transport: async (_url, request) => {
          calls.push(request.method);
          assert.ok(["eth_chainId", "eth_getTransactionReceipt"].includes(request.method));
          return okResponses()[request.method as "eth_chainId" | "eth_getTransactionReceipt"];
        },
      },
    );
    assert.equal(result.status, "confirmed");
    assert.equal(result.confirmed, true);
    assert.equal(result.transferMatched, true);
    assert.equal(result.chainId, "0x940");
    assert.deepEqual(calls, ["eth_chainId", "eth_getTransactionReceipt"]);
    assert.equal(KITE_TESTNET_RPC_URL, "https://rpc-testnet.gokite.ai/");
  });

  test("reports a transfer mismatch", async () => {
    const result = await checkSettlementOnChain(
      { transaction: TX, network: "kite-testnet", asset: ASSET, payTo: PAY_TO, amountAtomic: "1" },
      { rpcResponses: okResponses() },
    );
    assert.equal(result.status, "mismatch");
    assert.equal(result.confirmed, false);
    assert.ok(result.issues.some((item) => item.code === "TRANSFER_MISMATCH"));
  });

  test("reports a chain id mismatch", async () => {
    const responses = okResponses();
    responses.eth_chainId = { jsonrpc: "2.0", id: 1, result: "0x93e" };
    const result = await checkSettlementOnChain(
      { transaction: TX, network: "kite-testnet" },
      { rpcResponses: responses },
    );
    assert.equal(result.status, "mismatch");
    assert.ok(result.issues.some((item) => item.code === "CHAIN_ID_MISMATCH"));
  });

  test("reports a missing transaction", async () => {
    const result = await checkSettlementOnChain(
      { transaction: TX, network: "kite-testnet" },
      { rpcResponses: okResponses(null) },
    );
    assert.equal(result.status, "not_found");
  });

  test("reports a failed transaction status", async () => {
    const result = await checkSettlementOnChain(
      { transaction: TX, network: "kite-testnet" },
      { rpcResponses: okResponses(receiptResult({ status: "0x0" })) },
    );
    assert.equal(result.status, "failed");
  });

  test("rejects malformed RPC responses", async () => {
    const cases: unknown[] = [
      "not-an-object",
      { invalidJson: true },
      { jsonrpc: "2.0", id: 1 },
      { jsonrpc: "1.0", id: 1, result: "0x940" },
      { jsonrpc: "2.0", id: 1, result: 12 },
    ];
    for (const payload of cases) {
      const result = await checkSettlementOnChain(
        { transaction: TX, network: "kite-testnet" },
        {
          transport: async () => payload,
        },
      );
      assert.equal(result.status, "malformed", JSON.stringify(payload));
    }
  });

  test("reports an RPC error object", async () => {
    const result = await checkSettlementOnChain(
      { transaction: TX, network: "kite-testnet" },
      {
        rpcResponses: {
          eth_chainId: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "upstream unavailable" } },
          eth_getTransactionReceipt: { jsonrpc: "2.0", id: 1, result: null },
        },
      },
    );
    assert.equal(result.status, "rpc_error");
    assert.match(result.issues[0]!.message, /upstream unavailable/);
  });

  test("does not check non-Kite networks", async () => {
    const result = await checkSettlementOnChain(
      { transaction: TX, network: "base" },
      { rpcResponses: okResponses() },
    );
    assert.equal(result.status, "unsupported_network");
  });
});
