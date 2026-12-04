/**
 * Contacts (writes). Reads stay on `client.contacts` (PaginatedSource); this
 * client adds create/update/invite/delete and contact insurances.
 *
 * The JSON:API resource type for a contact is `userClient` (note camelCase),
 * and several attributes are camelCase too (firstName, lastName, isCompany).
 *
 * Endpoints:
 *   POST   /contacts                 create
 *   GET    /contacts?filter[id]={id} read one (GET /contacts/{id} 404s)
 *   GET    /landlord/{tenants|owners|professionals}/{id}   full edit record
 *   PUT    /landlord/{tenants|owners|professionals}/{id}   update - the FULL record
 *          (plain body). This is what TenantCloud's own web app sends; a partial
 *          PATCH does not save phone numbers.
 *   POST   /landlord/professionals  create a service pro - plain body; requires
 *          firstName, lastName and category (a /workorders/categories id)
 *   GET    /workorders/categories   flat category list (also used for pros)
 *   DELETE /contacts/{id}
 *   POST   /contacts/invite          invite to the tenant portal
 *   GET/POST /contacts/insurances (+ /{id})
 */
import { parseContact, type TcContact } from "../models.js";
import {
  jsonApiBody,
  parseJsonApiList,
  parseJsonApiOne,
  withQuery,
  type JsonApiList,
  type JsonApiRecord,
  type TcHttp,
} from "./jsonApi.js";

const CONTACT_TYPE = "userClient";

export interface TcCategory {
  id: number;
  name: string;
  parentId: number | null;
}

/** Update endpoint per contact role (same routes TenantCloud's web app uses). */
const UPDATE_PATHS: Record<string, string> = {
  tenant: "/landlord/tenants",
  owner: "/landlord/owners",
  professional: "/landlord/professionals",
};

export class ContactsClient {
  constructor(private readonly http: TcHttp) {}

  async get(id: number, signal?: AbortSignal): Promise<TcContact | null> {
    const raw = await this.getRaw(id, signal);
    return raw ? parseContact(raw) : null;
  }

  private async getRaw(id: number, signal?: AbortSignal): Promise<JsonApiRecord | null> {
    const { items } = parseJsonApiList(
      await this.http.request("GET", withQuery("/contacts", { "filter[id]": id }), { signal }),
    );
    return items.find((item) => item.id === id) ?? null;
  }

  /**
   * Create a contact. Attribute keys are camelCase for names
   * (firstName, lastName, middleName, company, isCompany) and the email/phone.
   */
  async create(attributes: Record<string, unknown>, signal?: AbortSignal): Promise<TcContact | null> {
    const one = parseJsonApiOne(
      await this.http.request("POST", "/contacts", {
        body: jsonApiBody(CONTACT_TYPE, attributes),
        signal,
      }),
    );
    return one ? parseContact(one) : null;
  }

  /**
   * Update a contact. TenantCloud has no generic contact update route, so this
   * looks up the contact's role, loads the full record from the role endpoint,
   * merges the changes in and PUTs the whole record back - exactly what
   * TenantCloud's own edit form does. Fields not in `attributes` are kept as-is.
   */
  async update(
    id: number,
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TcContact | null> {
    const existing = await this.getRaw(id, signal);
    if (!existing) {
      throw new Error(`Contact ${id} not found`);
    }
    const path = UPDATE_PATHS[String(existing["role"])];
    if (!path) {
      throw new Error(`Updating contacts with role '${String(existing["role"])}' is not supported`);
    }
    const current = await this.http.request<Record<string, unknown> | null>("GET", `${path}/${id}`, {
      signal,
    });
    const record = unwrapRecord(current);
    const updated = await this.http.request<Record<string, unknown> | null>("PUT", `${path}/${id}`, {
      body: { ...record, ...attributes },
      signal,
    });
    const saved = unwrapRecord(updated);
    return Object.keys(saved).length ? parseContact(saved) : null;
  }

  /**
   * Create a service pro (vendor/contractor) the way TenantCloud's own form does.
   * `attributes` needs firstName, lastName and a numeric `category`.
   */
  async createProfessional(
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TcContact | null> {
    const created = await this.http.request<unknown>("POST", "/landlord/professionals", {
      body: attributes,
      signal,
    });
    const record = unwrapRecord(created);
    return Object.keys(record).length ? parseContact(record) : null;
  }

  /** Maintenance / service-pro categories as a flat list (id, name, parent_id). */
  async listCategories(signal?: AbortSignal): Promise<TcCategory[]> {
    const payload = await this.http.request<unknown>("GET", "/workorders/categories", { signal });
    const rows = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { data?: unknown })?.data)
        ? ((payload as { data: unknown[] }).data)
        : [];
    return rows.map((row) => {
      const r = row as Record<string, unknown>;
      const a = (r["attributes"] as Record<string, unknown> | undefined) ?? r;
      const parent = a["parent_id"];
      return {
        id: Number(r["id"]),
        name: String(a["name"] ?? ""),
        parentId: parent === null || parent === undefined ? null : Number(parent),
      };
    });
  }

  async delete(id: number, signal?: AbortSignal): Promise<void> {
    await this.http.request("DELETE", `/contacts/${id}`, { signal });
  }

  /** Invite a contact to the tenant portal. */
  /**
   * Add a tenant the way the web app's "Add tenant" form does:
   * POST /landlord/tenants with a plain body (firstName, lastName, email,
   * phone as 11 digits with the leading 1). Returns the flat record (has id).
   * Verified live 2026-12-04 (Kieana Spearman, contact 3470272).
   */
  async createTenant(attributes: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return (await this.http.request("POST", "/landlord/tenants", {
      body: { isCompany: false, ...attributes },
      signal,
    })) as Record<string, unknown>;
  }

  /**
   * Send a contact the "Send connection" email that invites them to the
   * tenant portal (where they can see invoices and pay online).
   * POST /landlord/connections/request {id, email} -> 201. Verified 2026-12-04.
   * (The old POST /contacts/invite is the tenant-invites-landlord onboarding route.)
   */
  invite(contactId: number, email: string, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("POST", "/landlord/connections/request", {
      body: { id: String(contactId), email },
      signal,
    });
  }

  listInsurances(
    options: { page?: number | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<JsonApiList> {
    return this.http
      .request("GET", withQuery("/contacts/insurances", { page: options.page }), {
        signal: options.signal,
      })
      .then(parseJsonApiList);
  }

  async addInsurance(
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonApiRecord | null> {
    return parseJsonApiOne(
      await this.http.request("POST", "/contacts/insurances", {
        body: jsonApiBody("contact_insurance", attributes),
        signal,
      }),
    );
  }
}

/** The role endpoints answer with a flat object, sometimes wrapped in `data`. */
function unwrapRecord(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  const obj = payload as Record<string, unknown>;
  const data = obj["data"];
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const inner = data as Record<string, unknown>;
    const attrs = inner["attributes"];
    return attrs && typeof attrs === "object" ? { id: inner["id"], ...(attrs as Record<string, unknown>) } : inner;
  }
  return obj;
}
