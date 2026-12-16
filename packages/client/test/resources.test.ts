import { describe, expect, it, vi } from "vitest";
import { StaticTokenProvider } from "../src/auth.js";
import { TcClient } from "../src/tcClient.js";
import {
  jsonApiBody,
  parseJsonApiList,
  parseJsonApiOne,
  parseLaravelList,
  withQuery,
} from "../src/resources/jsonApi.js";
import { parseMessage, parseThread } from "../src/resources/messaging.js";
import { parseMaintenanceRequest } from "../src/resources/maintenance.js";
import { parseLead } from "../src/resources/leasing.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyResponse(status = 204): Response {
  return new Response(null, { status });
}

describe("jsonApi helpers", () => {
  it("builds a JSON:API create body without id", () => {
    expect(jsonApiBody("transaction", { amount: 5 })).toEqual({
      data: { type: "transaction", attributes: { amount: 5 } },
    });
  });

  it("builds a JSON:API update body with stringified id", () => {
    expect(jsonApiBody("transaction", { amount: 5 }, 42)).toEqual({
      data: { type: "transaction", id: "42", attributes: { amount: 5 } },
    });
  });

  it("parses a JSON:API collection and injects ids", () => {
    const { items, pagination } = parseJsonApiList({
      data: [{ type: "t", id: "7", attributes: { name: "x" } }],
      meta: { pagination: { total: 1, current_page: 1, per_page: 100, total_pages: 1 } },
    });
    expect(items).toEqual([{ name: "x", type: "t", id: 7 }]);
    expect(pagination.total).toBe(1);
  });

  it("parses a single JSON:API resource", () => {
    expect(parseJsonApiOne({ data: { type: "t", id: 3, attributes: { a: 1 } } })).toEqual({
      a: 1,
      type: "t",
      id: 3,
    });
    expect(parseJsonApiOne({ data: null })).toBeNull();
  });

  it("parses a Laravel paginator envelope", () => {
    const { items, pagination } = parseLaravelList({
      data: [{ id: 1 }, { id: 2 }],
      pagination: { current_page: 2, last_page: 5, per_page: 20, total: 100 },
    });
    expect(items).toHaveLength(2);
    expect(pagination).toEqual({ total: 100, currentPage: 2, perPage: 20, totalPages: 5 });
  });

  it("appends query parameters, skipping null/undefined", () => {
    expect(withQuery("/x", { a: 1, b: undefined, c: "y" })).toBe("/x?a=1&c=y");
    expect(withQuery("/x?z=1", { a: 2 })).toBe("/x?z=1&a=2");
    expect(withQuery("/x", {})).toBe("/x");
  });
});

describe("parsers", () => {
  it("parses a messenger message", () => {
    const m = parseMessage({
      id: 9,
      thread_id: 4,
      body: "hi",
      sender_name: "Pat",
      system_type: null,
      is_read: true,
      created_at: "2026-01-02T03:04:05.000000Z",
      files: [],
    });
    expect(m.id).toBe(9);
    expect(m.threadId).toBe(4);
    expect(m.body).toBe("hi");
    expect(m.isRead).toBe(true);
    expect(m.createdAt).toBeInstanceOf(Date);
  });

  it("parses a thread with a nested last message", () => {
    const t = parseThread({
      id: 4,
      type: "tenant",
      last_message_id: 9,
      last_message: { id: 9, thread_id: 4, body: "hi" },
      participants: [],
      client: { id: 1 },
    });
    expect(t.id).toBe(4);
    expect(t.lastMessageId).toBe(9);
    expect(t.lastMessage?.body).toBe("hi");
  });

  it("parses a maintenance request", () => {
    const r = parseMaintenanceRequest({
      id: 11,
      title: "Leaky faucet",
      text: "kitchen",
      status: "new",
      priority: "high",
      property_id: 10,
      client_id: 30,
      due: "2026-06-30",
      has_returned_key: false,
      entry_allowed: true,
    });
    expect(r).toMatchObject({
      id: 11,
      title: "Leaky faucet",
      status: "new",
      priority: "high",
      propertyId: 10,
      clientId: 30,
      entryAllowed: true,
    });
    expect(r.dueDate).toBeInstanceOf(Date);
  });

  it("parses a lead", () => {
    const l = parseLead({ id: 2, name: "Jane", email: "j@x.com", phone: null, status: "new" });
    expect(l).toMatchObject({ id: 2, name: "Jane", email: "j@x.com", phone: null, status: "new" });
  });
});

describe("TcClient write paths", () => {
  it("POSTs a plain create body for maintenance requests", async () => {
    // The live API answers with a flat object, not a JSON:API document
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 77, title: "X", property_id: 10 }, 201));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const created = await client.maintenance.create({ title: "X", property_id: 10 });

    expect(created?.id).toBe(77);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/maintenance_requests");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ tenants: [], title: "X", property_id: 10 });
  });

  it("PATCHes a plain body to update a maintenance request and verifies by reading back", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 9, title: "New", text: "<p>B</p>", status: 2 }))
      .mockResolvedValueOnce(jsonResponse({ id: 9, title: "New", text: "<p>B</p>", status: 2, priority: 2 }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const updated = await client.maintenance.update(9, { title: "New", text: "<p>B</p>", status: "in_progress" });

    expect(updated.title).toBe("New");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/maintenance_requests/9");
    expect(init.method).toBe("PATCH");
    // Plain body with the numeric status code, not a JSON:API envelope
    expect(JSON.parse(init.body as string)).toEqual({ title: "New", text: "<p>B</p>", status: 2 });
    const [getUrl, getInit] = fetchMock.mock.calls[1]!;
    expect(getUrl).toBe("https://api.tenantcloud.com/maintenance_requests/9");
    expect(getInit.method).toBe("GET");
  });

  it("throws when a maintenance update is accepted but does not stick", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 9, title: "Old", text: "<p>A</p>" }))
      .mockResolvedValueOnce(jsonResponse({ id: 9, title: "Old", text: "<p>A</p>" }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    await expect(client.maintenance.update(9, { text: "<p>B</p>" })).rejects.toThrow(/did not save: text/);
  });

  it("reads a single maintenance request from the flat GET answer", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 9, title: "T", status: 1, priority: 2 }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const item = await client.maintenance.get(9);
    expect(item).toMatchObject({ id: 9, title: "T", status: "new", priority: "normal" });
  });

  it("uploads a file as multipart and attaches it while keeping existing files", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 500, name: "a.pdf", size: 2048 }, 201))
      .mockResolvedValueOnce(jsonResponse({ id: 9, files: [{ id: 400 }] }))
      .mockResolvedValueOnce(jsonResponse({ id: 9 }))
      .mockResolvedValueOnce(jsonResponse({ id: 9, files: [{ id: 400 }, { id: 500 }] }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const file = await client.files.upload(new Uint8Array(2048), "a.pdf", { mimeType: "application/pdf" });
    expect(file.id).toBe(500);
    const [, uploadInit] = fetchMock.mock.calls[0]!;
    expect(uploadInit.body).toBeInstanceOf(FormData);
    expect(uploadInit.headers["Content-Type"]).toBeUndefined();

    const ids = await client.maintenance.attachFiles(9, [500]);
    expect(ids).toEqual([400, 500]);
    const [patchUrl, patchInit] = fetchMock.mock.calls[2]!;
    expect(patchUrl).toBe("https://api.tenantcloud.com/maintenance_requests/9");
    expect(patchInit.method).toBe("PATCH");
    expect(JSON.parse(patchInit.body as string)).toEqual({ files: [{ id: "400" }, { id: "500" }] });
  });

  it("PATCHes a transaction with an id in the body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ data: { type: "transaction", id: "5", attributes: { amount: 9, date: "2026-01-01", created_at: "2026-01-01T00:00:00Z", category: "income", status: "due", currency: "USD", paid: 0, balance: 9 } } }),
    );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    await client.financials.updateTransaction(5, { amount: 9 });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/transactions/5");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({
      data: { type: "transaction", id: "5", attributes: { amount: 9 } },
    });
  });

  it("sends a messenger message with a plain body (not JSON:API)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ data: { id: 1, thread_id: 4, body: "hello" } }),
    );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    await client.messaging.sendMessage(4, "hello");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/messenger/threads/4/messages");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ body: "hello" });
  });

  it("opens a lead thread with POST and parses the bare (non-JSON:API) response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ type: "leads", id: 88002, created_at: "2026-06-12T20:09:51.000000Z", updated_at: "2026-06-12T20:09:51.000000Z" }),
    );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const thread = await client.leasing.openLeadThread(70555);

    expect(thread?.id).toBe(88002);
    expect(thread?.type).toBe("leads");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/leads/70555/thread");
    expect(init.method).toBe("POST");
  });

  it("falls back to GET when the lead thread create is rejected", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ message: "already exists" }, 422))
      .mockResolvedValueOnce(jsonResponse({ type: "leads", id: 42 }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const thread = await client.leasing.openLeadThread(7);

    expect(thread?.id).toBe(42);
    expect(fetchMock.mock.calls[0]![1].method).toBe("POST");
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe("https://api.tenantcloud.com/leads/7/thread");
    expect(init.method).toBe("GET");
  });

  it("handles a 204 No Content response as null (DELETE)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(emptyResponse(204));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    await expect(client.financials.deleteTransaction(5)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/transactions/5");
    expect(init.method).toBe("DELETE");
  });

  it("exposes a generic JSON:API resource accessor", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ data: { type: "task", id: "1", attributes: { title: "t" } } }, 201));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const rec = await client.resource("/tasks", "task").create({ title: "t" });

    expect(rec).toEqual({ title: "t", type: "task", id: 1 });
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(init.body as string)).toEqual({
      data: { type: "task", attributes: { title: "t" } },
    });
  });
});

describe("lead listing", () => {
  // Synthetic leads only - never real customer data (see CLAUDE.md).
  function leadsPage(
    leads: Array<{ id: number; name: string; status: string }>,
    total: number,
    perPage = 12,
  ): Response {
    return jsonResponse({
      data: leads.map((l) => ({
        type: "lead",
        id: String(l.id),
        attributes: { name: l.name, email: null, phone: null, status: l.status, type: "hot" },
      })),
      meta: { pagination: { total, count: leads.length, per_page: perPage } },
    });
  }

  it("defaults to most-recent-active sort and only sends honored filters", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(leadsPage([{ id: 1, name: "Jane Doe", status: "new" }], 1));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    await client.leasing.listLeads({ search: "jane", type: "hot" });

    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("sort=-last_action_at");
    expect(url).toContain("filter%5Bsearch%5D=jane");
    expect(url).toContain("filter%5Btype%5D=hot");
    // The API ignores these, so we must never send them.
    expect(url).not.toContain("filter%5Bstatus%5D");
    expect(url).not.toContain("filter%5Bproperty_id%5D");
  });

  it("filters status client-side across pages and reports scan/total", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        leadsPage(
          [
            { id: 1, name: "A One", status: "new" },
            { id: 2, name: "B Two", status: "closed" },
          ],
          4,
          2,
        ),
      )
      .mockResolvedValueOnce(
        leadsPage(
          [
            { id: 3, name: "C Three", status: "new" },
            { id: 4, name: "D Four", status: "closed" },
          ],
          4,
          2,
        ),
      );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const { items, total, scanned } = await client.leasing.listLeadsAll(50, { status: "new" });

    expect(items.map((l) => l.id)).toEqual([1, 3]);
    expect(total).toBe(4);
    expect(scanned).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops paging once maxResults is reached", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        leadsPage(
          [
            { id: 1, name: "A One", status: "new" },
            { id: 2, name: "B Two", status: "new" },
          ],
          100,
          2,
        ),
      );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const { items } = await client.leasing.listLeadsAll(2);

    expect(items).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("scopes leads by listing ids using the indexed-array filter form", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(leadsPage([{ id: 1, name: "Jane Doe", status: "new" }], 1));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    await client.leasing.listLeads({ listingIds: [101, 202] });

    const url = fetchMock.mock.calls[0]![0] as string;
    // filter[listing_ids][0]=101 and filter[listing_ids][1]=202, URL-encoded.
    expect(url).toContain("filter%5Blisting_ids%5D%5B0%5D=101");
    expect(url).toContain("filter%5Blisting_ids%5D%5B1%5D=202");
    // Never the singular form the API ignores.
    expect(url).not.toContain("filter%5Blisting_id%5D");
  });

  it("updates lead status with a plain (non-JSON:API) body and parses the plain reply", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        id: 555,
        name: "Jane Doe",
        status: "working",
        type: "hot",
        meta: { last_action_at: "2026-06-17T16:13:22.000000Z" },
      }),
    );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const lead = await client.leasing.updateLeadStatus(555, "working");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tenantcloud.com/landlord/leads/555");
    expect(init.method).toBe("PATCH");
    // Plain body the web app sends - NOT a JSON:API { data: { type, attributes } } envelope.
    expect(JSON.parse(init.body as string)).toEqual({ status: "working" });
    expect(lead?.status).toBe("working");
    // last_action_at is nested under meta on the landlord detail shape.
    expect(lead?.lastActionAt).toBeInstanceOf(Date);
  });

  it("resolves listing ids for a property/unit by scanning listings", async () => {
    function listingsPage(
      listings: Array<{ id: number; property_id: number; unit_id: number }>,
      total: number,
    ): Response {
      return jsonResponse({
        data: listings.map((l) => ({
          type: "listings",
          id: String(l.id),
          attributes: { property_id: l.property_id, unit_id: l.unit_id, status: 1, statistics: { leads: 3 } },
        })),
        meta: { pagination: { total, count: listings.length, per_page: 10 } },
      });
    }
    // Fresh Response per call - a Response body can only be read once.
    const fetchMock = vi.fn().mockImplementation(() =>
      listingsPage(
        [
          { id: 11, property_id: 700, unit_id: 900 },
          { id: 12, property_id: 700, unit_id: 901 },
          { id: 13, property_id: 701, unit_id: 902 },
        ],
        3,
      ),
    );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    expect(await client.leasing.resolveListingIds({ propertyId: 700 })).toEqual([11, 12]);
    expect(await client.leasing.resolveListingIds({ unitId: 901 })).toEqual([12]);
    expect(await client.leasing.resolveListingIds({})).toEqual([]);
  });
});

describe("lease signing status", () => {
  function leaseSigningResponse() {
    return jsonResponse({
      data: {
        type: "leases",
        id: "555",
        attributes: { lease_status: "future" },
        relationships: { roommates: { data: [{ id: "1" }, { id: "2" }] } },
      },
      included: [
        {
          type: "lease_roommate",
          id: "1",
          attributes: { is_signature_required: true, is_shared: true, steps_info: { agreement: true } },
          relationships: { contact: { data: { id: "9001" } } },
        },
        {
          type: "lease_roommate",
          id: "2",
          attributes: { is_signature_required: true, is_shared: true, steps_info: { agreement: false } },
          relationships: { contact: { data: { id: "9002" } } },
        },
        { type: "userClient", id: "9001", attributes: { name: "Alice Tenant", email: "alice@x.com" } },
        { type: "userClient", id: "9002", attributes: { name: "Bob Tenant", email: "bob@x.com" } },
      ],
    });
  }

  it("requests roommates and derives per-signer + overall signing state", async () => {
    const fetchMock = vi.fn().mockResolvedValue(leaseSigningResponse());
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const signing = await client.leasing.getLeaseSigning(555);

    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain("/leases/555");
    expect(url).toContain(`${encodeURIComponent("include")}=${encodeURIComponent("roommates,roommates.contact")}`);

    expect(signing?.leaseStatus).toBe("future");
    expect(signing?.signatureRequired).toBe(true);
    expect(signing?.allSigned).toBe(false);
    expect(signing?.pendingSigners).toEqual(["Bob Tenant"]);
    expect(signing?.roommates).toHaveLength(2);
    expect(signing?.roommates[0]).toMatchObject({ name: "Alice Tenant", isSigned: true, signingStatus: "signed" });
    expect(signing?.roommates[1]).toMatchObject({ name: "Bob Tenant", isSigned: false, signingStatus: "not_signed" });
    // future + unsigned reads as an unsigned renewal
    expect(signing?.summary).toContain("renewal");
    expect(signing?.summary).toContain("NOT fully signed");
  });

  it("reports not_required when no roommate needs a signature", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        data: { type: "leases", id: "7", attributes: { lease_status: "active" } },
        included: [
          {
            type: "lease_roommate",
            id: "1",
            attributes: { is_signature_required: false, steps_info: { agreement: true } },
          },
        ],
      }),
    );
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const signing = await client.leasing.getLeaseSigning(7);

    expect(signing?.signatureRequired).toBe(false);
    expect(signing?.allSigned).toBe(false);
    expect(signing?.roommates[0]?.signingStatus).toBe("not_required");
    expect(signing?.summary).toContain("No signatures are required");
  });
});

describe("lease renewal", () => {
  // Minimal lease attributes; created_at and rent_from are required by parseLease.
  function leaseAttrs(over: Record<string, unknown>): Record<string, unknown> {
    return {
      created_at: "2025-06-01T00:00:00Z",
      rent_from: "2025-06-01",
      lease_status: 0,
      ...over,
    };
  }

  // Routes the three calls getLeaseRenewal makes by URL: single lease (getLease),
  // the unit's lease list (filter[unit_id]), and the signing fetch (include=).
  function renewalFetch(opts: {
    base: { id: number; attributes: Record<string, unknown> };
    unitLeases: Array<{ id: number; attributes: Record<string, unknown> }>;
    signing?: { roommates: Array<Record<string, unknown>>; leaseStatus?: string };
  }) {
    return vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("include=")) {
        const included = (opts.signing?.roommates ?? []).map((a, i) => ({
          type: "lease_roommate",
          id: String(i + 1),
          attributes: a,
        }));
        return jsonResponse({
          data: { type: "leases", id: "0", attributes: { lease_status: opts.signing?.leaseStatus ?? "future" } },
          included,
        });
      }
      if (url.includes("unit_id")) {
        const data = opts.unitLeases.map((l) => ({ type: "leases", id: String(l.id), attributes: l.attributes }));
        return jsonResponse({
          data,
          meta: { pagination: { total: data.length, count: data.length, per_page: 50, current_page: 1, total_pages: 1 } },
        });
      }
      return jsonResponse({ data: { type: "leases", id: String(opts.base.id), attributes: opts.base.attributes } });
    });
  }

  it("reports renewed via previous_lease_id when no signature is required", async () => {
    const fetchMock = renewalFetch({
      base: { id: 100, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9, lease_status: 0 }) },
      unitLeases: [
        { id: 100, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9, lease_status: 0 }) },
        {
          id: 200,
          attributes: leaseAttrs({
            unit_id: 50,
            user_client_id: 9,
            lease_status: 1,
            previous_lease_id: 100,
            rent_from: "2026-06-01",
            rent_to: "2027-05-31",
            temp_transactions: { rent: { amount: 1700 } },
          }),
        },
      ],
      signing: { roommates: [{ is_signature_required: false, steps_info: { agreement: true } }] },
    });
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const renewal = await client.leasing.getLeaseRenewal(100);

    expect(renewal?.found).toBe(true);
    expect(renewal?.renewalLeaseId).toBe(200);
    expect(renewal?.status).toBe("renewed");
    expect(renewal?.rentFrom).toBe("2026-06-01");
    expect(renewal?.rentTo).toBe("2027-05-31");
    expect(renewal?.rent).toBe(1700);
    expect(renewal?.tenantId).toBe(9);
  });

  it("reports awaiting_sig when the renewal still needs signatures", async () => {
    const fetchMock = renewalFetch({
      base: { id: 100, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9 }) },
      unitLeases: [
        {
          id: 200,
          attributes: leaseAttrs({
            unit_id: 50,
            user_client_id: 9,
            lease_status: 1,
            previous_lease_id: 100,
            rent_from: "2026-06-01",
          }),
        },
      ],
      signing: {
        roommates: [
          { is_signature_required: true, steps_info: { agreement: false }, name: "Bob Tenant" },
        ],
      },
    });
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const renewal = await client.leasing.getLeaseRenewal(100);

    expect(renewal?.found).toBe(true);
    expect(renewal?.renewalLeaseId).toBe(200);
    expect(renewal?.status).toBe("awaiting_sig");
    expect(renewal?.pendingSigners).toEqual(["Bob Tenant"]);
  });

  it("falls back to a same-tenant future lease when previous_lease_id is unset", async () => {
    const fetchMock = renewalFetch({
      base: { id: 100, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9, rent_from: "2025-06-01" }) },
      unitLeases: [
        // Different tenant's future lease on a shared unit - must NOT be picked.
        { id: 300, attributes: leaseAttrs({ unit_id: 50, user_client_id: 77, lease_status: 1, rent_from: "2026-06-01" }) },
        // Same tenant, future, starts after the base - the real renewal.
        { id: 200, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9, lease_status: 1, rent_from: "2026-06-01" }) },
      ],
      signing: { roommates: [{ is_signature_required: false, steps_info: { agreement: true } }] },
    });
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const renewal = await client.leasing.getLeaseRenewal(100);

    expect(renewal?.found).toBe(true);
    expect(renewal?.renewalLeaseId).toBe(200);
  });

  it("reports no_renewal when nothing succeeds the lease", async () => {
    const fetchMock = renewalFetch({
      base: { id: 100, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9 }) },
      unitLeases: [
        { id: 100, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9 }) },
        // An older ended lease that does not point back at 100.
        { id: 90, attributes: leaseAttrs({ unit_id: 50, user_client_id: 9, lease_status: 4, rent_from: "2024-06-01" }) },
      ],
    });
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const renewal = await client.leasing.getLeaseRenewal(100);

    expect(renewal?.found).toBe(false);
    expect(renewal?.status).toBe("no_renewal");
    expect(renewal?.renewalLeaseId).toBeUndefined();
  });

  it("returns null when the base lease does not exist", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: null }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    expect(await client.leasing.getLeaseRenewal(999)).toBeNull();
  });
});

describe("mark transaction paid", () => {
  const txn = (balance: number, paid: number, status: number) =>
    jsonResponse({
      data: {
        type: "transaction",
        id: "900",
        attributes: { client_id: 77, amount: 1000, paid, balance, status, void_at: null, category: "income" },
      },
    });

  it("posts the open balance like the web app's Mark as paid modal and reads the result back", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(txn(360, 640, 2))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 1 }] }))
      .mockResolvedValueOnce(txn(0, 1000, 1));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const result = await client.financials.markTransactionPaid(900, {
      date: "2026-12-15",
      method: "money order",
      methodDetails: "MO-1",
    });

    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe("https://api.tenantcloud.com/landlord/transactions/payments");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      payments: [
        {
          amount: 360,
          client_id: 77,
          transaction_id: 900,
          date: "12/15/2026",
          details: null,
          files: [],
          bank_account_id: null,
          method: 8,
          method_details: "MO-1",
        },
      ],
    });
    expect(result).toMatchObject({ amountApplied: 360, balanceBefore: 360, balanceAfter: 0, paidAfter: 1000 });
  });

  it("defaults the date to today as MM/DD/YYYY and allows no method", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(txn(50, 950, 2))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(txn(0, 1000, 1));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    await client.financials.markTransactionPaid(900, { amount: 20 });
    const body = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(body.payments[0]).toMatchObject({ amount: 20, method: null, method_details: null });
    expect(body.payments[0].date).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
  });

  it("refuses overpayment, paid invoices and checks without a number, without posting", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => txn(100, 900, 2));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });
    await expect(client.financials.markTransactionPaid(900, { amount: 101 })).rejects.toThrow(/open balance/);
    await expect(client.financials.markTransactionPaid(900, { method: "check" })).rejects.toThrow(/methodDetails/);
    await expect(client.financials.markTransactionPaid(900, { method: "bitcoin" })).rejects.toThrow(/Unknown payment method/);

    const paid = vi.fn().mockImplementation(async () => txn(0, 1000, 1));
    const client2 = new TcClient(new StaticTokenProvider("tok"), { fetch: paid });
    await expect(client2.financials.markTransactionPaid(900)).rejects.toThrow(/already paid/);

    for (const c of [...fetchMock.mock.calls, ...paid.mock.calls]) expect(c[1].method).toBe("GET");
  });

  it("marks an expense with no payee paid without a client_id, like past management fee payments", async () => {
    const expense = (balance: number) =>
      jsonResponse({
        data: {
          type: "transaction",
          id: "901",
          attributes: { client_id: null, amount: 140, paid: 140 - balance, balance, status: balance ? 0 : 1, void_at: null, category: "expense" },
        },
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(expense(140))
      .mockResolvedValueOnce(jsonResponse([{ id: 2 }]))
      .mockResolvedValueOnce(expense(0));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });

    const result = await client.financials.markTransactionPaid(901, { date: "12/15/2026", method: "other" });

    const body = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(body.payments[0]).not.toHaveProperty("client_id");
    expect(body.payments[0]).toMatchObject({ amount: 140, transaction_id: 901, method: 1, date: "12/15/2026" });
    expect(result).toMatchObject({ balanceBefore: 140, balanceAfter: 0 });
  });

  it("pays an expense to its payee when it has one", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: { type: "transaction", id: "902", attributes: { client_id: 55, balance: 100, category: "expense" } } }))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse({ data: { type: "transaction", id: "902", attributes: { client_id: 55, balance: 0, category: "expense" } } }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });
    await client.financials.markTransactionPaid(902);
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string).payments[0].client_id).toBe(55);
  });

  it("still refuses an income invoice with no tenant, without posting", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ data: { type: "transaction", id: "903", attributes: { client_id: null, balance: 10, category: "income" } } }));
    const client = new TcClient(new StaticTokenProvider("tok"), { fetch: fetchMock });
    await expect(client.financials.markTransactionPaid(903)).rejects.toThrow(/no payer/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
