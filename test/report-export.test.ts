import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { csvEscape, exportReport, markdownEscape } from "../src/report-export.ts";

describe("report export", () => {
  test("CSV escapes commas, quotes and newlines", () => {
    assert.equal(csvEscape("plain"), "plain");
    assert.equal(csvEscape("a,b"), '"a,b"');
    assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
    assert.equal(csvEscape("line\nbreak"), '"line\nbreak"');
  });

  test("Markdown escapes pipes and newlines", () => {
    assert.equal(markdownEscape("a|b"), "a\\|b");
    assert.equal(markdownEscape("a\nb"), "a<br>b");
  });

  test("exports simulation steps as CSV and Markdown", () => {
    const report = {
      steps: [
        {
          index: 1,
          decision: "allow",
          outcome: "recorded",
          networkId: "eip155:2368",
          amountAtomic: "1000",
          payTo: "0xabc",
        },
        {
          index: 2,
          decision: "deny",
          outcome: "recorded",
          code: "session_rule_exceeded",
          message: "too, much",
        },
      ],
    };
    const csv = exportReport(report, "csv");
    assert.match(csv, /^kind,index,status,network,transaction,amount,payTo,detail\n/);
    assert.match(csv, /simulation,1,allow\/recorded,eip155:2368,,1000,0xabc,/);
    assert.match(csv, /"session_rule_exceeded; too, much"/);

    const md = exportReport(report, "markdown");
    assert.match(md, /^\| kind \| index \| status \|/);
    assert.match(md, /\| simulation \| 2 \| deny\/recorded \|/);
    assert.match(md, /too, much/);
  });

  test("exports receipt verification and on-chain check rows", () => {
    const verification = {
      verified: false,
      receipt: { networkId: "eip155:2368", transaction: "0x" + "ab".repeat(32), amount: "5" },
      issues: [{ code: "AMOUNT_MISMATCH", message: "amount differs" }],
    };
    const csv = exportReport(verification, "csv");
    assert.match(csv, /receipt-verification/);
    assert.match(csv, /not_verified/);
    assert.match(csv, /AMOUNT_MISMATCH: amount differs/);

    const onchain = {
      readOnly: true,
      optional: true,
      status: "confirmed",
      networkId: "eip155:2368",
      transaction: "0x" + "cd".repeat(32),
      issues: [],
    };
    const md = exportReport(onchain, "markdown");
    assert.match(md, /onchain-check/);
    assert.match(md, /confirmed/);
  });
});
