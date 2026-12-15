/**
 * Financials: transaction writes, recurring transactions, payments, accounts,
 * statistics, reconciliation and reports. All JSON:API.
 *
 * Reads for the transaction list itself stay on `client.transactions`
 * (PaginatedSource); this client adds the create/update/delete and the
 * surrounding financial resources.
 *
 * Endpoints:
 *   POST/GET   /transactions, /transactions/{id} (+ /print)
 *   GET        /transactions/statistics
 *   GET        /transactions/accounts
 *   GET/POST   /transactions/recurrings (+ /{id}, /{id}/next_invoice)
 *   GET        /transactions/payments (+ /{id}, /statistics, /liability)
 *   POST       /transactions/bulk_payments, /transactions/deposit, /transactions/credits
 *   GET        /reconciliation/bank_accounts, /reconciliation/reconciliations
 *   GET        /reconciliation/statement_records (+ match/{id}, skip/{id})
 *   GET        /reports/transactions/{operating_statement|owner_statement|tax_preparation}
 *   GET        /owner/statistics/balances, /owner/reports, /invoices
 */
import { toTcDate } from "../json.js";
import { parseTransaction, type TcTransaction } from "../models.js";
import {
  jsonApiBody,
  parseJsonApiList,
  parseJsonApiOne,
  withQuery,
  type JsonApiList,
  type JsonApiRecord,
  type TcHttp,
} from "./jsonApi.js";

/**
 * TenantCloud's numeric payment method codes (from the web app's payment
 * method enum). Only these are offered in the manual "Mark as paid" form;
 * the online ones (PayPal, Stripe, TenantCloud Payments, Cash App) are set by
 * TenantCloud itself.
 */
export const PAYMENT_METHODS = {
  other: 1,
  cash: 2,
  cashiers_check: 3,
  check: 4,
  credit_card: 5,
  direct_deposit: 6,
  electronic_payment: 7,
  money_order: 8,
  eft: 9,
  ach: 10,
} as const;

export type PaymentMethodName = keyof typeof PAYMENT_METHODS;

/** Methods whose form requires a reference (check / money order number). */
const METHODS_NEEDING_DETAILS: ReadonlySet<number> = new Set([
  PAYMENT_METHODS.cashiers_check,
  PAYMENT_METHODS.check,
  PAYMENT_METHODS.money_order,
]);

/**
 * A payment method name ("check", "money order", "ACH") or code (4) -> the
 * numeric code TenantCloud stores. null/undefined/"" -> null (no method).
 */
export function paymentMethodCode(method: string | number | null | undefined): number | null {
  if (method === null || method === undefined || method === "") return null;
  if (typeof method === "number") {
    if (Object.values(PAYMENT_METHODS).includes(method as never)) return method;
    throw new Error(`Unknown payment method code ${method}`);
  }
  const key = method.trim().toLowerCase().replace(/['\u2019]/g, "").replace(/[\s-]+/g, "_");
  if (/^\d+$/.test(key)) return paymentMethodCode(Number(key));
  const code = (PAYMENT_METHODS as Record<string, number>)[key];
  if (code === undefined) {
    throw new Error(
      `Unknown payment method "${method}". Use one of: ${Object.keys(PAYMENT_METHODS).join(", ")}`,
    );
  }
  return code;
}

/** Today as MM/DD/YYYY in Detroit (the portfolio's time zone). */
function todayTc(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Detroit",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("month")}/${get("day")}/${get("year")}`;
}

export interface MarkPaidOptions {
  /** Amount to apply; defaults to the full open balance. Cannot exceed it. */
  amount?: number | undefined;
  /** Payment date (any date spelling; sent as MM/DD/YYYY). Defaults to today. */
  date?: string | undefined;
  /** Method name or code; see PAYMENT_METHODS. */
  method?: string | number | undefined;
  /** Check / money order number etc. Required for check, cashier's check, money order. */
  methodDetails?: string | undefined;
  /** Note on the payment (max 150 chars). */
  details?: string | undefined;
  /** Reconciliation bank account to deposit into. */
  bankAccountId?: number | undefined;
}

export interface MarkPaidResult {
  transactionId: number;
  amountApplied: number;
  balanceBefore: number;
  balanceAfter: number | null;
  paidAfter: number | null;
  statusAfter: unknown;
  payment: unknown;
}

export class FinancialsClient {
  constructor(private readonly http: TcHttp) {}

  // --- Transactions (writes; reads via client.transactions) ---

  async getTransaction(id: number, signal?: AbortSignal): Promise<TcTransaction | null> {
    const payload = await this.http.request("GET", `/transactions/${id}`, { signal });
    const one = parseJsonApiOne(payload);
    return one ? parseTransaction(one) : null;
  }

  /**
   * Create a property income/expense the way the web app does:
   * POST /landlord/transactions with a flat (non-JSON:API) body, the line in a
   * `transactions` array, MM/dd/yyyy dates and the payee/payer as `client.id`.
   * (POST /transactions is read-only and returns 405.)
   */
  /**
   * Create an invoice/charge (income) or expense, the way the web app's
   * "Record income" form does: POST /landlord/transactions with a plain body.
   * A tenant charge must be tied to the lease (item_category
   * "PropertyUnitLease" + item_id) or it won't show on the tenant's ledger;
   * when lease_id is missing but unit_id is given, the unit's active lease is
   * looked up (matching client_id when there are several).
   * Verified live 2026-12-02 (6202 Farmbrook violation, transaction 67569506).
   */
  async createTransaction(
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const a = attributes;
    let date = a["date"];
    const iso = typeof date === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (iso) date = `${iso[2]}/${iso[3]}/${iso[1]}`;
    const isExpense = a["category"] === "expense";
    let leaseId = a["lease_id"] as number | undefined;
    if (!isExpense && leaseId === undefined && a["unit_id"] !== undefined) {
      leaseId = await this.findActiveLease(Number(a["unit_id"]), a["client_id"] as number | undefined, signal);
    }
    const line: Record<string, unknown> = {
      account_id: a["account_id"],
      date,
      amount: a["amount"],
      details: a["details"] ?? a["name"] ?? null,
      files: [],
      is_public: a["is_public"] ?? true,
    };
    const body: Record<string, unknown> = {
      category: a["category"],
      section: isExpense ? "property_expense" : "property_income",
      currency: a["currency"] ?? "USD",
      property_id: a["property_id"] ?? null,
      unit_id: a["unit_id"] ?? null,
      item_category: leaseId !== undefined ? "PropertyUnitLease" : null,
      transactions: [line],
    };
    if (leaseId !== undefined) body["item_id"] = leaseId;
    if (a["client_id"] !== undefined) body["client"] = { id: a["client_id"] };
    const payload = await this.http.request("POST", "/landlord/transactions", { body, signal });
    return Array.isArray(payload) ? payload[0] ?? null : payload;
  }

  /** Active lease on a unit, preferring the one whose primary tenant is clientId. */
  private async findActiveLease(
    unitId: number,
    clientId: number | undefined,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    const payload = (await this.http.request(
      "GET",
      `/leases?filter[unit_id]=${unitId}&filter[lease_status][]=active`,
      { signal },
    )) as { data?: Array<{ id: string; attributes?: Record<string, unknown> }> };
    const leases = payload.data ?? [];
    const match =
      leases.find((l) => clientId !== undefined && l.attributes?.["user_client_id"] === clientId) ??
      (leases.length === 1 ? leases[0] : undefined);
    return match ? Number(match.id) : undefined;
  }

  /**
   * Attach uploaded files (raw records from files.uploadRaw, type 52) to a
   * transaction. The web app's edit form does PUT /landlord/transactions/{id}
   * with the line fields plus the FULL file records (existing + new); a bare
   * {id} is rejected as "Must be a valid attached file". Leaving a file out
   * does NOT detach it. Verified live 2026-12-02. Returns all file names.
   */
  async attachFiles(
    id: number,
    newFiles: Array<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<string[]> {
    type Doc = {
      data: { attributes: Record<string, unknown> };
      included?: Array<{ type: string; id: string; attributes: Record<string, unknown> }>;
    };
    const load = () => this.http.request("GET", `/transactions/${id}?include=files`, { signal }) as Promise<Doc>;
    const doc = await load();
    const a = doc.data.attributes;
    const existing = (doc.included ?? [])
      .filter((i) => i.type === "file")
      .map((i) => ({ ...i.attributes, id: Number(i.id) }));
    const [y, m, d] = String(a["date"]).split("-");
    const body = {
      account_id: a["account_id"],
      date: `${m}/${d}/${y}`,
      amount: a["amount"],
      details: a["details"],
      is_public: a["is_public"],
      files: [...existing, ...newFiles],
    };
    await this.http.request("PUT", `/landlord/transactions/${id}`, { body, signal });
    const after = await load();
    return (after.included ?? []).filter((i) => i.type === "file").map((i) => String(i.attributes["name"]));
  }

  async updateTransaction(
    id: number,
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TcTransaction | null> {
    const payload = await this.http.request("PATCH", `/transactions/${id}`, {
      body: jsonApiBody("transaction", attributes, id),
      signal,
    });
    const one = parseJsonApiOne(payload);
    return one ? parseTransaction(one) : null;
  }

  async deleteTransaction(id: number, signal?: AbortSignal): Promise<void> {
    await this.http.request("DELETE", `/transactions/${id}`, { signal });
  }

  printTransaction(id: number, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("GET", `/transactions/${id}/print`, { signal });
  }

  /**
   * Aggregate income/expense/balance statistics. Accepts the same filters as
   * the transactions list (property_id, unit_id, client_id, date, status...).
   */
  statistics(
    filters: Record<string, string | number> = {},
    signal?: AbortSignal,
  ): Promise<JsonApiRecord[]> {
    const query: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(filters)) query[`filter[${k}]`] = v;
    return this.http
      .request("GET", withQuery("/transactions/statistics", query), { signal })
      .then((p) => parseJsonApiList(p).items);
  }

  /** Bank/cash accounts that transactions post against. */
  accounts(signal?: AbortSignal): Promise<JsonApiList> {
    return this.http.request("GET", "/transactions/accounts", { signal }).then(parseJsonApiList);
  }

  // --- Recurring transactions ---

  listRecurring(options: { page?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<JsonApiList> {
    const path = withQuery("/transactions/recurrings", { page: options.page });
    return this.http.request("GET", path, { signal: options.signal }).then(parseJsonApiList);
  }

  getRecurring(id: number, signal?: AbortSignal): Promise<JsonApiRecord | null> {
    return this.http.request("GET", `/transactions/recurrings/${id}`, { signal }).then(parseJsonApiOne);
  }

  async createRecurring(
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonApiRecord | null> {
    const payload = await this.http.request("POST", "/transactions/recurrings", {
      body: jsonApiBody("transactions_recurring", attributes),
      signal,
    });
    return parseJsonApiOne(payload);
  }

  async updateRecurring(
    id: number,
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonApiRecord | null> {
    const payload = await this.http.request("PATCH", `/transactions/recurrings/${id}`, {
      body: jsonApiBody("transactions_recurring", attributes, id),
      signal,
    });
    return parseJsonApiOne(payload);
  }

  async deleteRecurring(id: number, signal?: AbortSignal): Promise<void> {
    await this.http.request("DELETE", `/transactions/recurrings/${id}`, { signal });
  }

  nextInvoice(recurringId: number, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("GET", `/transactions/recurrings/${recurringId}/next_invoice`, { signal });
  }

  // --- Payments ---

  listPayments(
    filters: Record<string, string | number> = {},
    options: { page?: number | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<JsonApiList> {
    const query: Record<string, string | number | undefined> = { page: options.page };
    for (const [k, v] of Object.entries(filters)) query[`filter[${k}]`] = v;
    return this.http
      .request("GET", withQuery("/transactions/payments", query), { signal: options.signal })
      .then(parseJsonApiList);
  }

  getPayment(id: number, signal?: AbortSignal): Promise<JsonApiRecord | null> {
    return this.http
      .request("GET", `/transactions/payments/${id}`, { signal })
      .then(parseJsonApiOne);
  }

  paymentStatistics(
    filters: Record<string, string | number> = {},
    signal?: AbortSignal,
  ): Promise<JsonApiRecord[]> {
    const query: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(filters)) query[`filter[${k}]`] = v;
    return this.http
      .request("GET", withQuery("/transactions/payments/statistics", query), { signal })
      .then((p) => parseJsonApiList(p).items);
  }

  /**
   * Record a manual payment against an invoice ("Mark as paid").
   * The web app creates payments with POST /landlord/transactions/payments and a
   * plain JSON body `{ payments: [{ transaction_id, client_id, date, amount, ... }] }`.
   * (/transactions/payments is GET-only and rejects POST with 405.)
   * `date` must be MM/dd/yyyy (ISO dates get HTTP 422), so YYYY-MM-DD is converted.
   * Amounts above the invoice balance are capped to the balance by TenantCloud.
   */
  async recordPayment(attributes: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const payment: Record<string, unknown> = {
      method: null,
      method_details: null,
      details: null,
      files: [],
      bank_account_id: null,
      ...attributes,
    };
    const iso = typeof payment["date"] === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(payment["date"]);
    if (iso) payment["date"] = `${iso[2]}/${iso[3]}/${iso[1]}`;
    // TenantCloud stores the method as a number; the form never sends names.
    payment["method"] = paymentMethodCode(payment["method"] as string | number | null | undefined);
    return this.http.request("POST", "/landlord/transactions/payments", {
      body: { payments: [payment] },
      signal,
    });
  }

  /**
   * "Mark as paid": record a manual payment for an invoice's (or expense's)
   * open balance, the
   * way the web app's Mark as paid modal does (bulk-payment-pay-modal): one
   * line per invoice in POST /landlord/transactions/payments with
   * { amount, client_id, transaction_id, date, details, files, bank_account_id,
   * method, method_details }. The payer (client_id) and the amount default to
   * the transaction's own client and open balance; an expense with no payee is
   * paid with client_id left out. The transaction is read
   * back afterwards so the caller sees the new balance/status.
   */
  async markTransactionPaid(
    transactionId: number,
    options: MarkPaidOptions = {},
    signal?: AbortSignal,
  ): Promise<MarkPaidResult> {
    const before = parseJsonApiOne(
      await this.http.request("GET", `/transactions/${transactionId}`, { signal }),
    );
    if (!before) throw new Error(`Transaction ${transactionId} not found`);
    if (before["void_at"]) throw new Error(`Transaction ${transactionId} is void`);
    const balance = Number(before["balance"] ?? 0);
    if (!(balance > 0)) {
      throw new Error(`Transaction ${transactionId} has no open balance (already paid)`);
    }
    const amount = options.amount ?? balance;
    if (!(amount > 0)) throw new Error("amount must be greater than 0");
    if (amount > balance + 1e-9) {
      throw new Error(`amount ${amount} is more than the open balance ${balance}`);
    }
    // Income is paid by its tenant, so it must have one. An expense is paid to
    // its payee (vendor/contact) when it has one; expenses with no payee, such as
    // management fees, are paid with no client at all, the way the web app's
    // modal does it (client_id left out) and as past fee payments are stored.
    const rawClient = before["client_id"];
    const clientId = rawClient === null || rawClient === undefined || rawClient === "" ? null : Number(rawClient);
    if (clientId === null && before["category"] !== "expense") {
      throw new Error(`Transaction ${transactionId} has no payer (client_id)`);
    }
    const method = paymentMethodCode(options.method);
    if (method !== null && METHODS_NEEDING_DETAILS.has(method) && !options.methodDetails) {
      throw new Error("methodDetails (the check / money order number) is required for this method");
    }
    if (options.details && options.details.length > 150) {
      throw new Error("details must be 150 characters or fewer");
    }
    let date = todayTc();
    if (options.date) {
      const tc = toTcDate(options.date);
      if (!tc) throw new Error(`Invalid date "${options.date}" (use MM/DD/YYYY)`);
      date = tc;
    }

    const payment = await this.recordPayment(
      {
        amount: Math.round(amount * 100) / 100,
        ...(clientId !== null ? { client_id: clientId } : {}),
        transaction_id: transactionId,
        date,
        details: options.details ?? null,
        bank_account_id: options.bankAccountId ?? null,
        method,
        method_details: method !== null && options.methodDetails ? options.methodDetails : null,
      },
      signal,
    );

    const after = parseJsonApiOne(
      await this.http.request("GET", `/transactions/${transactionId}`, { signal }),
    );
    return {
      transactionId,
      amountApplied: Math.round(amount * 100) / 100,
      balanceBefore: balance,
      balanceAfter: after ? Number(after["balance"] ?? 0) : null,
      paidAfter: after ? Number(after["paid"] ?? 0) : null,
      statusAfter: after ? after["status"] : null,
      payment,
    };
  }

  bulkPayments(attributes: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("POST", "/transactions/bulk_payments", {
      body: jsonApiBody("transaction_payment", attributes),
      signal,
    });
  }

  // --- Reconciliation ---

  reconciliationBankAccounts(signal?: AbortSignal): Promise<JsonApiList> {
    return this.http
      .request("GET", "/reconciliation/bank_accounts", { signal })
      .then(parseJsonApiList);
  }

  reconciliations(options: { page?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<JsonApiList> {
    const path = withQuery("/reconciliation/reconciliations", { page: options.page });
    return this.http.request("GET", path, { signal: options.signal }).then(parseJsonApiList);
  }

  statementRecords(
    filters: Record<string, string | number> = {},
    options: { page?: number | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<JsonApiList> {
    const query: Record<string, string | number | undefined> = { page: options.page };
    for (const [k, v] of Object.entries(filters)) query[`filter[${k}]`] = v;
    return this.http
      .request("GET", withQuery("/reconciliation/statement_records", query), { signal: options.signal })
      .then(parseJsonApiList);
  }

  matchStatementRecord(id: number, attributes: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("POST", `/reconciliation/statement_records/match/${id}`, {
      body: jsonApiBody("statement_records", attributes, id),
      signal,
    });
  }

  skipStatementRecord(id: number, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("POST", `/reconciliation/statement_records/skip/${id}`, { signal });
  }

  // --- Reports & owner financials ---

  ownerBalances(signal?: AbortSignal): Promise<unknown> {
    return this.http.request("GET", "/owner/statistics/balances", { signal });
  }

  /** Owner management agreements (between property owners and the manager). */
  ownerAgreements(
    options: { page?: number | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<JsonApiList> {
    const path = withQuery("/owner_agreements", { page: options.page });
    return this.http.request("GET", path, { signal: options.signal }).then(parseJsonApiList);
  }

  getOwnerAgreement(id: number, signal?: AbortSignal): Promise<JsonApiRecord | null> {
    return this.http.request("GET", `/owner/agreements/${id}`, { signal }).then(parseJsonApiOne);
  }

  signOwnerAgreement(id: number, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("POST", `/owner/agreements/${id}/sign`, { signal });
  }

  /** Available owner report definitions. */
  ownerReports(signal?: AbortSignal): Promise<unknown> {
    return this.http.request("GET", "/owner/reports", { signal });
  }

  invoices(options: { page?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<JsonApiList> {
    const path = withQuery("/invoices", { page: options.page });
    return this.http.request("GET", path, { signal: options.signal }).then(parseJsonApiList);
  }

  /** Generate a transactions report. `kind` is the report slug. */
  report(
    kind: "operating_statement" | "owner_statement" | "tax_preparation" | "summary/owner_statement",
    filters: Record<string, string | number> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const query: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(filters)) query[`filter[${k}]`] = v;
    return this.http.request("GET", withQuery(`/reports/transactions/${kind}`, query), { signal });
  }
}
