import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCli, EXIT_OK, EXIT_DENIED, EXIT_USAGE } from "../src/cli.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const kite = JSON.parse(readFileSync(join(FIXTURES, "v2-header-kite.json"), "utf8"));
const TX = "0x" + "cd".repeat(32);
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64");

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "kpss-receipt-cli-"));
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

const goodReceipt = () => ({
  success: true,
  transaction: TX,
  network: "eip155:2368",
  amount: kite.accepts[0].amount,
  payTo: kite.accepts[0].payTo,
});

describe("CLI verify-receipt", async () => {
  test("--help mentions verify-receipt", async () => {
    const r = await run(["--help"]);
    assert.equal(r.code, EXIT_OK);
    assert.match(r.out, /verify-receipt --challenge/);
  });

  test("verifies a matching base64 receipt and exits 0", async () => {
    const c = file("challenge.json", JSON.stringify(kite));
    const r = file("receipt.txt", b64(goodReceipt()) + "\n");
    const res = await run(["verify-receipt", "--challenge", c, "--receipt", r]);
    assert.equal(res.code, EXIT_OK, res.out + res.err);
    assert.match(res.out, /^VERIFIED settlement receipt/);
    assert.match(res.out, /checks: network=match amount=match payTo=match asset=absent/);
  });

  test("accepts a base64 challenge file and a { headers } receipt response", async () => {
    const c = file("challenge.b64", b64(kite));
    const r = file("receipt.json", JSON.stringify({ headers: { "PAYMENT-RESPONSE": b64(goodReceipt()) }, body: { data: 1 } }));
    const res = await run(["verify-receipt", "--challenge", c, "--receipt", r, "--json"]);
    assert.equal(res.code, EXIT_OK, res.out + res.err);
    const json = JSON.parse(res.out);
    assert.equal(json.ok, true);
    assert.equal(json.exitCode, 0);
    assert.equal(json.receipt.source, "payment-response-header");
    assert.equal(json.expected.amountAtomic, kite.accepts[0].amount);
  });

  test("a tampered amount exits 1 and names the mismatch", async () => {
    const c = file("challenge.json", JSON.stringify(kite));
    const r = file("receipt.json", JSON.stringify({ ...goodReceipt(), amount: "1" }));
    const res = await run(["verify-receipt", "--challenge", c, "--receipt", r]);
    assert.equal(res.code, EXIT_DENIED);
    assert.match(res.out, /^NOT VERIFIED/);
    assert.match(res.out, /error AMOUNT_MISMATCH/);
  });

  test("--requirement selects the paid option", async () => {
    const c = file("challenge.json", JSON.stringify(kite));
    const r = file("receipt.json", JSON.stringify(goodReceipt()));
    assert.equal((await run(["verify-receipt", "--challenge", c, "--receipt", r, "--requirement", "0"])).code, EXIT_OK);
    const other = await run(["verify-receipt", "--challenge", c, "--receipt", r, "--requirement", "1", "--json"]);
    assert.equal(other.code, EXIT_DENIED);
    assert.ok(JSON.parse(other.out).issues.some((i: { code: string }) => i.code === "NETWORK_MISMATCH"));
  });

  test("--require-amount and --require-pay-to fail a standard receipt that omits them", async () => {
    const c = file("challenge.json", JSON.stringify(kite));
    const { amount, payTo, ...standard } = goodReceipt();
    const r = file("receipt.json", JSON.stringify(standard));
    const relaxed = await run(["verify-receipt", "--challenge", c, "--receipt", r]);
    assert.equal(relaxed.code, EXIT_OK);
    assert.match(relaxed.out, /warning AMOUNT_ABSENT/);
    assert.equal((await run(["verify-receipt", "--challenge", c, "--receipt", r, "--require-amount"])).code, EXIT_DENIED);
    assert.equal((await run(["verify-receipt", "--challenge", c, "--receipt", r, "--require-pay-to"])).code, EXIT_DENIED);
  });

  test("usage and input errors exit 2", async () => {
    const c = file("challenge.json", JSON.stringify(kite));
    const r = file("receipt.json", JSON.stringify(goodReceipt()));
    assert.equal((await run(["verify-receipt"])).code, EXIT_USAGE);
    assert.equal((await run(["verify-receipt", "--challenge", c])).code, EXIT_USAGE);
    assert.equal((await run(["verify-receipt", "--challenge", c, "--receipt", r, "extra"])).code, EXIT_USAGE);
    assert.equal((await run(["verify-receipt", "--challenge", c, "--receipt", r, "--requirement", "x"])).code, EXIT_USAGE);
    const missing = await run(["verify-receipt", "--challenge", join(dir, "nope.json"), "--receipt", r]);
    assert.equal(missing.code, EXIT_USAGE);
    assert.match(missing.err, /cannot read challenge file/);
    const badJson = await run(["verify-receipt", "--challenge", file("bad.json", "{oops"), "--receipt", r, "--json"]);
    assert.equal(badJson.code, EXIT_USAGE);
    assert.equal(JSON.parse(badJson.out).exitCode, EXIT_USAGE);
  });

  test("a malformed receipt is not verified (exit 1), not a usage error", async () => {
    const c = file("challenge.json", JSON.stringify(kite));
    const r = file("receipt.txt", "%%%not-base64%%%");
    const res = await run(["verify-receipt", "--challenge", c, "--receipt", r, "--json"]);
    assert.equal(res.code, EXIT_DENIED);
    assert.ok(JSON.parse(res.out).issues.some((i: { code: string }) => i.code === "RECEIPT_INVALID_BASE64"));
  });
});
