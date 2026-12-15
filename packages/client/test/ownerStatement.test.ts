import { describe, expect, it, vi } from "vitest";
import { StaticTokenProvider } from "../src/auth.js";
import { TcClient } from "../src/tcClient.js";
import { OwnerStatementClient } from "../src/resources/ownerStatement.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const row = (id: number, amountPaid: number, extra: Record<string, unknown> = {}) => ({
  type: "owner_statement",
  id: String(id),
  attributes: {
    property_id: 10,
    unit_id: 20,
    client_id: null,
    date_due: "2026-11-01",
    date_paid: "2026-11-01T17:00:00.000000Z",
    account_category: amountPaid > 0 ? "Rent" : "Management fees",
    account_sub_category: null,
    amount_paid: amountPaid,
    details: "",
    category: amountPaid > 0 ? "income" : "expense",
    ...extra,
  },
});

const page = (items: unknown[], current: number, totalPages: number, beginning = 0) => ({
  data: items,
  meta: { beginning_balance: beginning, pagination: { total: 0, count: items.length, per_page: 200, current_page: current, total_pages: totalPages } },
});

function urlOf(call: unknown[]): string {
  return String(call[0]);
}

describe("owner statement rows", () => {
  it("pages through the rows and computes totals and the ending balance", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(page([row(1, 1000), row(2, -100)], 1, 2, 50.5)))
      .mockResolvedValueOnce(jsonResponse(page([row(3, 25.25)], 2, 2)));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const s = await client.ownerStatements.rows({ propertyId: 10, from: "12/01/2026", to: "12/31/2026" });

    expect(s.rows).toHaveLength(3);
    expect(s).toMatchObject({ beginningBalance: 50.5, moneyIn: 1025.25, moneyOut: 100, endingBalance: 975.75 });
    const first = new URL(urlOf(fetchMock.mock.calls[0]!));
    expect(first.pathname).toBe("/reports/transactions/owner_statement");
    expect(first.searchParams.get("filter[property_id]")).toBe("10");
    expect(first.searchParams.get("filter[date][gte]")).toBe("2026-12-01");
    expect(first.searchParams.get("filter[date][lte]")).toBe("2026-12-31");
    expect(new URL(urlOf(fetchMock.mock.calls[1]!)).searchParams.get("page")).toBe("2");
  });

  it("needs a property or an owner", async () => {
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: vi.fn() });
    await expect(client.ownerStatements.rows({})).rejects.toThrow(/propertyId or an ownerId/);
  });
});

describe("owner statement CSV", () => {
  it("writes the PDF's columns with payer names, a running balance and totals", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/contacts")) {
        return jsonResponse({ data: [{ type: "contacts", id: "7", attributes: { name: "Jane Doe", first_name: "Jane", last_name: "Doe" } }] });
      }
      return jsonResponse(page([row(1, 1400, { client_id: 7, details: 'Rent, "Nov"' }), row(2, -140)], 1, 1, 100));
    });
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock as unknown as typeof fetch });

    const file = await client.ownerStatements.csv({ propertyId: 10, from: "2026-11-01", to: "2026-11-30" });

    const text = Buffer.from(file.base64, "base64").toString("utf8");
    const lines = text.trim().split("\r\n");
    expect(lines[0]).toBe(
      "Date due,Date paid,Category,Sub-category,Payer/Payee,Details,Type,Money in,Money out,Owner(s) balance,Transaction ID",
    );
    expect(lines[1]).toBe("11/01/2026,,Beginning balance,,,,,,,100.00,");
    expect(lines[2]).toBe('11/01/2026,11/01/2026,Rent,,Jane Doe,"Rent, ""Nov""",income,1400.00,,1500.00,1');
    expect(lines[3]).toBe("11/01/2026,11/01/2026,Management fees,,,,expense,,140.00,1360.00,2");
    expect(lines[4]).toBe(",,Total (USD),,,,,1400.00,140.00,1360.00,");
    expect(file).toMatchObject({ mimeType: "text/csv", endingBalance: 1360, fileUrl: null });
    expect(file.filename).toBe("Owner_Statement_property_10_2026-11-01_to_2026-11-30.csv");
    expect(file.size).toBe(Buffer.byteLength(text));
  });
});

describe("owner statement PDF/XLSX export", () => {
  it("generates like the web app's Download button, waits for the export and returns the file", async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const exportEntry = (finished: boolean) => ({
      list: [
        { id: 999, exportable: { id: 1, file: { processing: "finished", file_url: "https://s3.example/old.pdf", name: "old.pdf", ext: "pdf" } } },
        {
          id: 555,
          exportable: {
            id: 444,
            ...(finished
              ? { file: { processing: "finished", file_url: "https://s3.example/stmt.pdf", name: "Owner_Statement.pdf", ext: "pdf" } }
              : {}),
          },
        },
      ],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 444, export: { id: 555 } }))
      .mockResolvedValueOnce(jsonResponse(exportEntry(false)))
      .mockResolvedValueOnce(jsonResponse(exportEntry(true)))
      .mockResolvedValueOnce(new Response(pdf, { status: 200 }));
    const http = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });
    const sleep = vi.fn(async () => {});
    const statements = new OwnerStatementClient(http, fetchMock, http.crm, sleep);

    const file = await statements.exportFile({ propertyId: 10, from: "2026-12-01", to: "12/31/2026", format: "pdf" });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/landlord/reports/generate/property_owner_statement");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      date: { gte: "12/01/2026", lte: "12/31/2026" },
      property_id: 10,
      owner_id: null,
      show_beginning_balance: true,
      export_type: "pdf",
      download_type: "details",
      generate_in_one_file: false,
      columns: ["date_due", "date_paid", "account_category", "payer_payee", "money_in", "money_out", "balance"],
    });
    expect(body.section_columns.bills_due).toContain("unpaid_balance");
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[3]![0]).toBe("https://s3.example/stmt.pdf");
    expect(file).toMatchObject({ filename: "Owner_Statement.pdf", mimeType: "application/pdf", size: 4, exportId: 555 });
    expect(Buffer.from(file.base64, "base64")).toEqual(Buffer.from(pdf));
  });

  it("stops waiting after the timeout", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 1, export: { id: 2 } }))
      .mockResolvedValue(jsonResponse({ list: [] }));
    const http = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });
    const statements = new OwnerStatementClient(http, fetchMock, http.crm, async () => {});
    await expect(
      statements.exportFile({ ownerId: 3, format: "xlsx" }, { timeoutMs: 0 }),
    ).rejects.toThrow(/still generating/);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toMatchObject({ date: null, owner_id: 3, export_type: "xlsx" });
  });
});
