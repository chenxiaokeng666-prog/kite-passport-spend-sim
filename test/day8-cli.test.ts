import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCli, EXIT_OK, EXIT_DENIED, EXIT_USAGE } from "../src/cli.ts";
import { ERC20_TRANSFER_TOPIC } from "../src/onchain.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const kite = JSON.parse(readFileSync(join(FIXTURES, "v2-header-kite.json"), "utf8"));
const TX = "0x" + "cd".repeat(32);
const ASSET = kite.accepts[0].asset as string;
const PAY_TO = kite.accepts[0].payTo as string;
const AMOUNT = BigInt(kite.accepts[0].amount);

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "kpss-day8-"));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
function file(name: string, content: string): string {
  const p = join(dir, String(++counter) + "-" + name);
  writeFileSync(p, content);
  return p;
}

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runCli(args, { stdout: (t) => (out += t), stderr: (t) => (err += t) });
  return { code, out, err };
}

function topic(address: string): string {
  return "0x" + "0".repeat(24) + address.slice(2).toLowerCase();
}

function mock(overrides: Record<string, unknown> = {}) {
  return {
    eth_chainId: { jsonrpc: "2.0", id: 1, result: "0x940" },
    eth_getTransactionReceipt: {
      jsonrpc: "2.0",
      id: 1,
      result: {
        transactionHash: TX,
        status: "0x1",
        blockNumber: "0x2a",
        logs: [
          {
            address: ASSET,
            topics: [ERC20_TRANSFER_TOPIC, topic("0x" + "11".repeat(20)), topic(PAY_TO)],
            data: "0x" + AMOUNT.toString(16),
          },
        ],
        ...overrides,
      },
    },
  };
}

const receipt = () => ({
  success: true,
  transaction: TX,
  network: "eip155:2368",
  amount: kite.accepts[0].amount,
  payTo: PAY_TO,
  asset: ASSET,
});

describe("CLI check-settlement and export-report", () => {
  test("help mentions the new commands", async () => {
    const r = await run(["--help"]);
    assert.equal(r.code, EXIT_OK);
    assert.match(r.out, /check-settlement/);
    assert.match(r.out, /export-report/);
    assert.match(r.out, /read-only/);
  });

  test("skips the optional RPC check when no RPC source is given", async () => {
    const rfile = file("receipt.json", JSON.stringify(receipt()));
    const res = await run(["check-settlement", "--receipt", rfile, "--json"]);
    assert.equal(res.code, EXIT_OK, res.out + res.err);
    const json = JSON.parse(res.out);
    assert.equal(json.status, "skipped");
    assert.equal(json.readOnly, true);
    assert.equal(json.optional, true);
  });

  test("confirms a mocked successful settlement", async () => {
    const rfile = file("receipt.json", JSON.stringify(receipt()));
    const cfile = file("challenge.json", JSON.stringify(kite));
    const mfile = file("rpc.json", JSON.stringify(mock()));
    const res = await run([
      "check-settlement",
      "--receipt",
      rfile,
      "--challenge",
      cfile,
      "--rpc-response",
      mfile,
    ]);
    assert.equal(res.code, EXIT_OK, res.out + res.err);
    assert.match(res.out, /OPTIONAL READ-ONLY Kite RPC settlement check: confirmed/);
  });

  test("a mocked transfer mismatch exits 1", async () => {
    const rfile = file("receipt.json", JSON.stringify(receipt()));
    const cfile = file("challenge.json", JSON.stringify(kite));
    const bad = mock();
    bad.eth_getTransactionReceipt.result.logs[0]!.data = "0x1";
    const mfile = file("rpc.json", JSON.stringify(bad));
    const res = await run([
      "check-settlement",
      "--receipt",
      rfile,
      "--challenge",
      cfile,
      "--rpc-response",
      mfile,
      "--json",
    ]);
    assert.equal(res.code, EXIT_DENIED, res.out + res.err);
    assert.equal(JSON.parse(res.out).status, "mismatch");
  });

  test("a malformed mock response exits 1", async () => {
    const rfile = file("receipt.json", JSON.stringify(receipt()));
    const mfile = file("rpc.json", JSON.stringify({ eth_chainId: "nope", eth_getTransactionReceipt: [] }));
    const res = await run(["check-settlement", "--receipt", rfile, "--rpc-response", mfile, "--json"]);
    assert.equal(res.code, EXIT_DENIED, res.out + res.err);
    assert.equal(JSON.parse(res.out).status, "malformed");
  });

  test("usage errors exit 2", async () => {
    assert.equal((await run(["check-settlement"])).code, EXIT_USAGE);
    assert.equal((await run(["export-report", "--format", "csv"])).code, EXIT_USAGE);
    const input = file("report.json", JSON.stringify({ steps: [] }));
    assert.equal((await run(["export-report", "--input", input, "--format", "xml"])).code, EXIT_USAGE);
  });

  test("export-report writes CSV and Markdown", async () => {
    const input = file(
      "sim.json",
      JSON.stringify({
        steps: [{ index: 1, decision: "allow", outcome: "recorded", networkId: "eip155:2368", amountAtomic: "7" }],
      }),
    );
    const csv = await run(["export-report", "--input", input, "--format", "csv"]);
    assert.equal(csv.code, EXIT_OK, csv.err);
    assert.match(csv.out, /^kind,index,status/);
    assert.match(csv.out, /simulation,1,allow\/recorded/);

    const outPath = join(dir, "report.md");
    const md = await run(["export-report", "--input", input, "--format", "markdown", "--output", outPath]);
    assert.equal(md.code, EXIT_OK, md.err);
    assert.equal(md.out, "");
    assert.match(readFileSync(outPath, "utf8"), /\| kind \|/);
  });
});
