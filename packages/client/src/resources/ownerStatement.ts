/**
 * Owner statement: the property-owner report from Reports > Owner statement.
 *
 * - Rows:   GET /reports/transactions/owner_statement (JSON:API, filter[...],
 *           take/page; meta.beginning_balance when a date range is given).
 * - PDF/XLSX: the web app's Download button (report-download-modal):
 *           POST /landlord/reports/generate/property_owner_statement with the
 *           filters + columns + export_type, which queues an export; the
 *           finished file appears in GET /export (the Downloads page) with a
 *           short-lived S3 `file_url`.
 * - CSV:    TenantCloud has no CSV for this report, so it is built from the rows
 *           with the same columns and running owner balance as the PDF.
 *
 * Verified live 2026-12-15 on 16171 Stansbury (property 745341): ending owner
 * balance $1,509.04 in both the PDF and the rows.
 */
import { toIsoDate, toTcDate } from "../json.js";
import type { ContactsClient } from "./contacts.js";
import { parseJsonApiList, type TcHttp } from "./jsonApi.js";

export const OWNER_STATEMENT_REPORT = "property_owner_statement";

/** Main table columns the web app checks by default (Lt form in the web app). */
const DEFAULT_COLUMNS = ["date_due", "date_paid", "account_category", "payer_payee", "money_in", "money_out", "balance"];
/** "Bills due" section columns checked by default (xt form). */
const DEFAULT_BILLS_DUE_COLUMNS = [
  "date_due",
  "date_paid",
  "account_category",
  "payer_payee",
  "amount_due",
  "amount_paid",
  "unpaid_balance",
];

export interface OwnerStatementFilter {
  propertyId?: number | undefined;
  ownerId?: number | undefined;
  unitId?: number | undefined;
  /** Start of the period (any date spelling). Omit both for all history. */
  from?: string | undefined;
  /** End of the period (any date spelling). */
  to?: string | undefined;
}

export interface OwnerStatementRow {
  transactionId: number;
  propertyId: number | null;
  unitId: number | null;
  clientId: number | null;
  dateDue: string | null;
  datePaid: string | null;
  category: string | null;
  subCategory: string | null;
  details: string | null;
  type: string | null;
  /** Signed: positive is money in to the owner, negative is money out. */
  amount: number;
}

export interface OwnerStatement {
  rows: OwnerStatementRow[];
  beginningBalance: number;
  moneyIn: number;
  moneyOut: number;
  endingBalance: number;
}

export interface OwnerStatementFile {
  filename: string;
  mimeType: string;
  size: number;
  /** File content, base64 (ready for an email attachment). */
  base64: string;
  /** TenantCloud's download link (expires about 2 hours after it was issued). */
  fileUrl: string | null;
  exportId: number | null;
}

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  zip: "application/zip",
  csv: "text/csv",
};

const round2 = (n: number) => Math.round(n * 100) / 100;

function str(v: unknown): string | null {
  return v === null || v === undefined || v === "" ? null : String(v);
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isoDate(value: string | undefined, label: string): string | undefined {
  if (!value) return undefined;
  const iso = toIsoDate(value);
  if (!iso) throw new Error(`Invalid ${label} date "${value}" (use MM/DD/YYYY)`);
  return iso;
}

function csvCell(v: string | number | null): string {
  if (v === null) return "";
  const s = typeof v === "number" ? v.toFixed(2) : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** "2026-12-15T17:00:00.000000Z" / "2026-12-15" -> "12/15/2026". */
function usDate(v: string | null): string | null {
  if (!v) return null;
  return toTcDate(v.slice(0, 10)) ?? v;
}

export class OwnerStatementClient {
  constructor(
    private readonly http: TcHttp,
    private readonly fetchImpl: typeof fetch,
    private readonly contacts: ContactsClient,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private requireScope(filter: OwnerStatementFilter): void {
    if (filter.propertyId === undefined && filter.ownerId === undefined) {
      throw new Error("Give a propertyId or an ownerId");
    }
  }

  /** All statement rows for the filter, with beginning/ending owner balance. */
  async rows(filter: OwnerStatementFilter, signal?: AbortSignal): Promise<OwnerStatement> {
    this.requireScope(filter);
    const from = isoDate(filter.from, "from");
    const to = isoDate(filter.to, "to");
    const query: Record<string, string | number> = { take: 200 };
    if (filter.propertyId !== undefined) query["filter[property_id]"] = filter.propertyId;
    if (filter.ownerId !== undefined) query["filter[owner_id]"] = filter.ownerId;
    if (filter.unitId !== undefined) query["filter[unit_id]"] = filter.unitId;
    if (from) query["filter[date][gte]"] = from;
    if (to) query["filter[date][lte]"] = to;

    const rows: OwnerStatementRow[] = [];
    let beginningBalance = 0;
    for (let page = 1; page <= 100; page++) {
      const qs = new URLSearchParams(
        Object.entries({ ...query, page }).map(([k, v]): [string, string] => [k, String(v)]),
      ).toString();
      const payload = await this.http.request<Record<string, unknown>>(
        "GET",
        `/reports/transactions/owner_statement?${qs}`,
        { signal },
      );
      if (page === 1) {
        const meta = (payload?.["meta"] ?? {}) as Record<string, unknown>;
        beginningBalance = num(meta["beginning_balance"]) ?? 0;
      }
      const list = parseJsonApiList(payload);
      for (const r of list.items) {
        rows.push({
          transactionId: r.id,
          propertyId: num(r["property_id"]),
          unitId: num(r["unit_id"]),
          clientId: num(r["client_id"]),
          dateDue: str(r["date_due"]),
          datePaid: str(r["date_paid"]),
          category: str(r["account_category"]),
          subCategory: str(r["account_sub_category"]),
          details: str(r["details"]),
          type: str(r["category"]),
          amount: num(r["amount_paid"]) ?? 0,
        });
      }
      if (list.pagination.currentPage >= list.pagination.totalPages || list.items.length === 0) break;
    }
    const moneyIn = round2(rows.reduce((s, r) => s + (r.amount > 0 ? r.amount : 0), 0));
    const moneyOut = round2(rows.reduce((s, r) => s + (r.amount < 0 ? -r.amount : 0), 0));
    return {
      rows,
      beginningBalance: round2(beginningBalance),
      moneyIn,
      moneyOut,
      endingBalance: round2(beginningBalance + moneyIn - moneyOut),
    };
  }

  /** Payer/payee names for the rows' client ids (best effort: unknown ids are left out). */
  private async names(ids: number[], signal?: AbortSignal): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const c = await this.contacts.get(id, signal);
          const name = c?.name || [c?.firstName, c?.lastName].filter(Boolean).join(" ");
          if (name) out.set(id, name);
        } catch {
          // a vendor/contact we cannot read: show no name rather than fail the statement
        }
      }),
    );
    return out;
  }

  /** The statement as CSV: same columns as the PDF, with a running owner balance. */
  async csv(filter: OwnerStatementFilter, signal?: AbortSignal): Promise<OwnerStatementFile & OwnerStatement> {
    const statement = await this.rows(filter, signal);
    const ids = [...new Set(statement.rows.map((r) => r.clientId).filter((id): id is number => id !== null))];
    const names = await this.names(ids, signal);

    const lines: string[] = [];
    lines.push(
      ["Date due", "Date paid", "Category", "Sub-category", "Payer/Payee", "Details", "Type", "Money in", "Money out", "Owner(s) balance", "Transaction ID"]
        .map(csvCell)
        .join(","),
    );
    let balance = statement.beginningBalance;
    if (filter.from) {
      lines.push(
        [usDate(isoDate(filter.from, "from") ?? null), null, "Beginning balance", null, null, null, null, null, null, balance, null]
          .map(csvCell)
          .join(","),
      );
    }
    for (const r of statement.rows) {
      balance = round2(balance + r.amount);
      lines.push(
        [
          usDate(r.dateDue),
          usDate(r.datePaid),
          r.category,
          r.subCategory,
          r.clientId !== null ? (names.get(r.clientId) ?? null) : null,
          r.details,
          r.type,
          r.amount > 0 ? r.amount : null,
          r.amount < 0 ? -r.amount : null,
          balance,
          String(r.transactionId),
        ]
          .map(csvCell)
          .join(","),
      );
    }
    lines.push(
      [null, null, "Total (USD)", null, null, null, null, statement.moneyIn, statement.moneyOut, statement.endingBalance, null]
        .map(csvCell)
        .join(","),
    );
    const csv = lines.join("\r\n") + "\r\n";
    const bytes = new TextEncoder().encode(csv);
    return {
      ...statement,
      filename: this.filename(filter, "csv"),
      mimeType: MIME["csv"]!,
      size: bytes.length,
      base64: Buffer.from(bytes).toString("base64"),
      fileUrl: null,
      exportId: null,
    };
  }

  private filename(filter: OwnerStatementFilter, ext: string): string {
    const scope = filter.propertyId !== undefined ? `property_${filter.propertyId}` : `owner_${filter.ownerId}`;
    const from = filter.from ? isoDate(filter.from, "from") : undefined;
    const to = filter.to ? isoDate(filter.to, "to") : undefined;
    const period = from || to ? `_${from ?? "start"}_to_${to ?? "today"}` : "";
    return `Owner_Statement_${scope}${period}.${ext}`;
  }

  /**
   * TenantCloud's own PDF or XLSX of the statement, generated like the web
   * app's Download button and fetched once the export finishes.
   */
  async exportFile(
    filter: OwnerStatementFilter & { format: "pdf" | "xlsx"; summary?: boolean | undefined },
    options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<OwnerStatementFile> {
    this.requireScope(filter);
    const from = filter.from ? toTcDate(filter.from) : null;
    const to = filter.to ? toTcDate(filter.to) : null;
    if (filter.from && !from) throw new Error(`Invalid from date "${filter.from}" (use MM/DD/YYYY)`);
    if (filter.to && !to) throw new Error(`Invalid to date "${filter.to}" (use MM/DD/YYYY)`);
    const hasDate = Boolean(from || to);

    const created = await this.http.request<Record<string, unknown>>(
      "POST",
      `/landlord/reports/generate/${OWNER_STATEMENT_REPORT}`,
      {
        body: {
          date: hasDate ? { gte: from, lte: to } : null,
          property_id: filter.propertyId ?? null,
          unit_id: filter.unitId ?? null,
          owner_id: filter.ownerId ?? null,
          active_leases: null,
          show_beginning_balance: hasDate ? true : null,
          property: { archived: null },
          columns: DEFAULT_COLUMNS,
          section_columns: { bills_due: DEFAULT_BILLS_DUE_COLUMNS },
          export_type: filter.format,
          generate_in_one_file: false,
          download_type: filter.summary ? "summary" : "details",
        },
        signal: options.signal,
      },
    );
    const exportId = num((created?.["export"] as Record<string, unknown> | undefined)?.["id"]);
    const reportId = num(created?.["id"]);
    if (exportId === null && reportId === null) {
      throw new Error("TenantCloud did not start the report export");
    }

    const deadline = Date.now() + (options.timeoutMs ?? 90_000);
    for (;;) {
      const page = await this.http.request<{ list?: Array<Record<string, unknown>> }>("GET", "/export", {
        signal: options.signal,
      });
      const entry = (page?.list ?? []).find((e) => {
        const ex = (e["exportable"] ?? {}) as Record<string, unknown>;
        return (exportId !== null && num(e["id"]) === exportId) || (reportId !== null && num(ex["id"]) === reportId);
      });
      const exportable = (entry?.["exportable"] ?? {}) as Record<string, unknown>;
      const file = exportable["file"] as Record<string, unknown> | undefined;
      if (file && file["processing"] === "finished" && typeof file["file_url"] === "string") {
        const url = file["file_url"];
        const response = await this.fetchImpl(url, { signal: options.signal ?? null });
        if (!response.ok) throw new Error(`Downloading the statement failed (HTTP ${response.status})`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const ext = String(file["ext"] ?? filter.format);
        return {
          filename: String(file["name"] ?? this.filename(filter, ext)),
          mimeType: MIME[ext] ?? "application/octet-stream",
          size: bytes.length,
          base64: Buffer.from(bytes).toString("base64"),
          fileUrl: url,
          exportId,
        };
      }
      if (file && file["processing"] === "failed") throw new Error("TenantCloud failed to generate the statement");
      if (Date.now() >= deadline) {
        throw new Error("The statement is still generating; it will appear in TenantCloud's Downloads page");
      }
      await this.sleep(1500);
    }
  }
}
