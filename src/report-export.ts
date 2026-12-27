/**
 * Export simulation, receipt-verification, and optional on-chain check results
 * as CSV or Markdown. Offline only: this formats an existing report and does
 * not contact a network.
 */

export type ReportFormat = "csv" | "markdown";

export interface ReportRow {
  readonly kind: string;
  readonly index: string;
  readonly status: string;
  readonly network: string;
  readonly transaction: string;
  readonly amount: string;
  readonly payTo: string;
  readonly detail: string;
}

const COLUMNS = ["kind", "index", "status", "network", "transaction", "amount", "payTo", "detail"] as const;

function cell(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function row(partial: Partial<ReportRow> & { kind: string }): ReportRow {
  return {
    kind: partial.kind,
    index: partial.index ?? "",
    status: partial.status ?? "",
    network: partial.network ?? "",
    transaction: partial.transaction ?? "",
    amount: partial.amount ?? "",
    payTo: partial.payTo ?? "",
    detail: partial.detail ?? "",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function issueDetail(issues: unknown): string {
  if (!Array.isArray(issues)) return "";
  return issues
    .map((item) => {
      if (!isRecord(item)) return cell(item);
      const code = typeof item["code"] === "string" ? item["code"] : "";
      const message = typeof item["message"] === "string" ? item["message"] : "";
      return code && message ? code + ": " + message : code || message;
    })
    .filter(Boolean)
    .join("; ");
}

function rowsFromSimulation(doc: Record<string, unknown>): ReportRow[] {
  const steps = doc["steps"];
  if (!Array.isArray(steps)) return [];
  return steps.map((step, i) => {
    if (!isRecord(step)) return row({ kind: "simulation", index: String(i + 1), status: "invalid", detail: "step is not an object" });
    const decision = cell(step["decision"]);
    const outcome = cell(step["outcome"]);
    const status = outcome && outcome !== decision ? decision + "/" + outcome : decision || outcome;
    const detailParts = [cell(step["code"]), cell(step["reason"]), cell(step["message"]), cell(step["rejection"])].filter(Boolean);
    return row({
      kind: "simulation",
      index: cell(step["index"]) || String(i + 1),
      status,
      network: cell(step["networkId"]),
      amount: cell(step["amountAtomic"]),
      payTo: cell(step["payTo"]),
      detail: detailParts.join("; "),
    });
  });
}

function rowsFromVerification(doc: Record<string, unknown>): ReportRow[] {
  const receipt = isRecord(doc["receipt"]) ? doc["receipt"] : undefined;
  const expected = isRecord(doc["expected"]) ? doc["expected"] : undefined;
  const verified = doc["verified"] === true;
  return [
    row({
      kind: "receipt-verification",
      index: expected ? cell(expected["index"]) : "",
      status: verified ? "verified" : "not_verified",
      network: receipt ? cell(receipt["networkId"] ?? receipt["network"]) : expected ? cell(expected["networkId"]) : "",
      transaction: receipt ? cell(receipt["transaction"]) : "",
      amount: receipt ? cell(receipt["amountAtomic"] ?? receipt["amount"]) : expected ? cell(expected["amountAtomic"]) : "",
      payTo: receipt ? cell(receipt["payTo"]) : expected ? cell(expected["payTo"]) : "",
      detail: issueDetail(doc["issues"]),
    }),
  ];
}

function rowsFromOnchain(doc: Record<string, unknown>): ReportRow[] {
  return [
    row({
      kind: "onchain-check",
      status: cell(doc["status"]),
      network: cell(doc["networkId"]),
      transaction: cell(doc["transaction"]),
      detail: issueDetail(doc["issues"]) || (doc["readOnly"] === true ? "optional read-only Kite RPC check" : ""),
    }),
  ];
}

/** Turn a CLI JSON report, or an array of reports, into export rows. */
export function reportRows(input: unknown): ReportRow[] {
  if (Array.isArray(input)) return input.flatMap((item) => reportRows(item));
  if (!isRecord(input)) throw new Error("report must be a JSON object or array");
  if (Array.isArray(input["steps"])) return rowsFromSimulation(input);
  if (typeof input["verified"] === "boolean" || isRecord(input["checks"])) return rowsFromVerification(input);
  if (input["readOnly"] === true || typeof input["status"] === "string" && input["optional"] === true) {
    return rowsFromOnchain(input);
  }
  if (Array.isArray(input["scenarios"])) {
    return input["scenarios"].flatMap((item) => {
      if (isRecord(item) && isRecord(item["result"]) && Array.isArray(item["result"]["steps"])) {
        return rowsFromSimulation(item["result"]).map((r) => ({ ...r, kind: "scenario" }));
      }
      return reportRows(item);
    });
  }
  if (Array.isArray(input["reports"])) return reportRows(input["reports"]);
  throw new Error("unrecognized report: expected simulate, verify-receipt, or check-settlement JSON");
}

export function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) return '"' + value.replace(/"/g, '""') + '"';
  return value;
}

export function markdownEscape(value: string): string {
  return value.replace(/\r\n|\r|\n/g, "<br>").replace(/\|/g, "\\|");
}

export function renderCsv(rows: readonly ReportRow[]): string {
  const lines = [COLUMNS.join(",")];
  for (const item of rows) {
    lines.push(COLUMNS.map((column) => csvEscape(item[column])).join(","));
  }
  return lines.join("\n") + "\n";
}

export function renderMarkdown(rows: readonly ReportRow[]): string {
  const header = "| " + COLUMNS.join(" | ") + " |";
  const sep = "| " + COLUMNS.map(() => "---").join(" | ") + " |";
  const body = rows.map((item) => "| " + COLUMNS.map((column) => markdownEscape(item[column])).join(" | ") + " |");
  return [header, sep, ...body].join("\n") + "\n";
}

export function exportReport(input: unknown, format: ReportFormat): string {
  const rows = reportRows(input);
  if (format === "csv") return renderCsv(rows);
  if (format === "markdown") return renderMarkdown(rows);
  throw new Error("format must be csv or markdown");
}
