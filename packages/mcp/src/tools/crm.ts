import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { TcCategory, TcClient } from "tenantcloud-client";
import { compact, pageParam, toolError, toolSuccess } from "./helpers.js";

export function registerCrmTools(server: McpServer, client: TcClient): void {
  server.registerTool(
    "create_contact",
    {
      description:
        "Create a contact (tenant, owner, etc.). For a service pro / vendor / contractor use create_service_pro instead. Use list_contacts to read existing contacts.",
      inputSchema: {
        firstName: z.string().describe("First name"),
        lastName: z.string().optional().describe("Last name"),
        email: z.string().optional().describe("Primary email"),
        phone: z.string().optional().describe("Primary phone"),
        company: z.string().optional().describe("Company name"),
        isCompany: z.boolean().optional().describe("Whether this contact is a company"),
        role: z.string().optional().describe("Role: tenant, professional, owner, etc."),
      },
    },
    async ({ firstName, lastName, email, phone, company, isCompany, role }) => {
      try {
        const contact = await client.crm.create(
          compact({ firstName, lastName, email, phone, company, isCompany, role }),
        );
        return toolSuccess({ created: true, contact });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "create_service_pro",
    {
      description:
        "Add a service pro (vendor / contractor: plumber, electrician, HVAC, roofer, handyman, cleaner, " +
        "pest control, etc.) to TenantCloud. Check list_contacts first so you don't create a duplicate. " +
        "`trade` is a plain word like 'plumber' or 'HVAC' and is matched to TenantCloud's category list; " +
        "the result says which category was used.",
      inputSchema: {
        firstName: z.string().describe("First name (for a business with no person, use the business name)"),
        lastName: z
          .string()
          .optional()
          .describe("Last name. TenantCloud requires one; if unknown, the company name (or 'Vendor') is used"),
        trade: z
          .string()
          .describe("What they do, e.g. plumber, electrician, HVAC, roofer, handyman, appliance repair, pest control, or a category id"),
        company: z.string().optional().describe("Business name"),
        phone: z.string().optional().describe("Primary phone, any format"),
        phone_2: z.string().optional(),
        email: z.string().optional(),
        website: z.string().optional(),
        address1: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        zip: z.string().optional(),
      },
    },
    async ({ firstName, lastName, trade, company, phone, phone_2, ...rest }) => {
      try {
        const categories = await client.crm.listCategories();
        const category = matchCategory(trade, categories);
        const body = compact({
          firstName,
          lastName: lastName?.trim() || company?.trim() || "Vendor",
          company,
          isCompany: Boolean(company),
          category: category.id,
          phone: phone ? normalizePhone(phone) : undefined,
          phone_2: phone_2 ? normalizePhone(phone_2) : undefined,
          // TenantCloud demands a full address once country is set, so only send it with one.
          country: rest.address1 ? "US" : undefined,
          ...rest,
        });
        const contact = await client.crm.createProfessional(body);
        return toolSuccess({ created: true, category: category.label, contact });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "update_contact",
    {
      description:
        "Update an existing tenant, owner or professional contact (e.g. change a tenant's phone number or email). " +
        "Find the contact id with list_contacts first. Only the fields you pass change; everything else on the " +
        "contact is kept. Phone numbers in any format, e.g. (313) 555-0123; they are saved as 13135550123.",
      inputSchema: {
        id: z.number().int().describe("Contact ID (from list_contacts)"),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        middleName: z.string().optional(),
        email: z.string().optional().describe("Primary email"),
        email_2: z.string().optional().describe("Additional email"),
        phone: z.string().optional().describe("Primary phone"),
        phone_2: z.string().optional().describe("Second phone (pass \"\" to clear)"),
        phone_3: z.string().optional().describe("Third phone (pass \"\" to clear)"),
        company: z.string().optional(),
        address1: z.string().optional(),
        address2: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        zip: z.string().optional(),
      },
    },
    async ({ id, ...fields }) => {
      try {
        const changes = Object.fromEntries(
          Object.entries(fields)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => [key, /^phone/.test(key) ? normalizePhone(value as string) : value]),
        );
        if (Object.keys(changes).length === 0) {
          return toolError(new Error("Pass at least one field to change"));
        }
        const contact = await client.crm.update(id, changes);
        return toolSuccess({ updated: true, contact });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "create_tenant",
    {
      description:
        "Add a tenant or prospect to TenantCloud (Renters). Check list_contacts first to avoid a duplicate. " +
        "Then use invite_contact to email them the tenant-portal invite so they can pay online.",
      inputSchema: {
        firstName: z.string(),
        lastName: z.string(),
        email: z.string().optional(),
        phone: z.string().optional().describe("Phone, any format"),
      },
    },
    async ({ firstName, lastName, email, phone }) => {
      try {
        const tenant = await client.crm.createTenant(
          compact({ firstName, lastName, email, phone: phone ? normalizePhone(phone) : undefined }),
        );
        return toolSuccess({ created: true, contactId: tenant["id"], tenant });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "invite_contact",
    {
      description:
        "Email a tenant the TenantCloud portal invite (\"Send connection\") so they can create an account, " +
        "see invoices and pay online. Sends an email - confirm intent first.",
      inputSchema: {
        contactId: z.number().int().describe("Tenant contact ID (from create_tenant or list_contacts)"),
        email: z.string().describe("Email address to send the invite to"),
      },
    },
    async ({ contactId, email }) => {
      try {
        await client.crm.invite(contactId, email);
        return toolSuccess({ invited: true, contactId, email });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "list_contact_insurances",
    {
      description: "List tenant insurance policies on file.",
      inputSchema: { page: pageParam },
    },
    async ({ page }) => {
      try {
        const { items, pagination } = await client.crm.listInsurances({ page });
        return toolSuccess({ data: items, count: items.length, pagination });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "list_owner_agreements",
    {
      description: "List owner management agreements (between property owners and the manager).",
      inputSchema: { page: pageParam },
    },
    async ({ page }) => {
      try {
        const { items, pagination } = await client.financials.ownerAgreements({ page });
        return toolSuccess({ data: items, count: items.length, pagination });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}

/**
 * TenantCloud stores phones as digits with the country code (US: 1 + 10 digits,
 * e.g. 13135550123) and rejects a bare 10-digit number as invalid.
 */
export function normalizePhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.length === 10 ? `1${digits}` : digits;
}

/** Plain trade words → TenantCloud category name (checked before exact name matching). */
const TRADE_SYNONYMS: Array<[RegExp, string]> = [
  [/hvac|furnace|heat|a\/?c\b|air cond|cooling|boiler/i, "Heating & Cooling"],
  [/water heater/i, "Water Heater"],
  [/roof|gutter/i, "Roof & Gutters"],
  [/pest|extermin|rodent|bug|roach/i, "Pest control"],
  [/clean|maid|janitor|junk/i, "Cleaning"],
  [/landscap|lawn|tree|snow|yard|mow/i, "Landscaping"],
  [/fenc/i, "Fencing & Roof"],
  [/concrete|mason|driveway|foundation/i, "Concrete"],
  [/door|window|glass|lock/i, "Doors & Windows"],
  [/floor|carpet|tile/i, "Flooring"],
  [/paint|drywall|cabinet|wall/i, "Walls & Cabinets"],
  [/siding/i, "Siding / Exterior"],
  [/garbage|trash|rubbish|dumpster/i, "Garbage / Rubbish"],
  [/applian|fridge|refrig|washer|dryer|stove|oven/i, "Appliances"],
  [/plumb|drain|sewer|pipe/i, "Plumbing"],
  [/electric/i, "Electrical"],
  [/handy|general|contractor|maint/i, "Household"],
];

/** Pick a TenantCloud category for a free-text trade (or a numeric id). Falls back to Household. */
export function matchCategory(
  trade: string,
  categories: TcCategory[],
): { id: number; label: string } {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const label = (c: TcCategory) => {
    const parent = c.parentId != null ? byId.get(c.parentId) : undefined;
    return parent ? `${parent.name} > ${c.name}` : c.name;
  };
  const text = trade.trim();
  if (/^\d+$/.test(text) && byId.has(Number(text))) {
    const c = byId.get(Number(text))!;
    return { id: c.id, label: label(c) };
  }
  const named = (name: string) => {
    const hits = categories.filter((c) => c.name.toLowerCase() === name.toLowerCase());
    return hits.find((c) => c.parentId == null) ?? hits[0];
  };
  const direct = named(text);
  if (direct) return { id: direct.id, label: label(direct) };
  for (const [pattern, name] of TRADE_SYNONYMS) {
    if (pattern.test(text)) {
      const c = named(name);
      if (c) return { id: c.id, label: label(c) };
    }
  }
  const fallback = named("Household") ?? categories[0];
  if (!fallback) throw new Error("TenantCloud returned no categories");
  return { id: fallback.id, label: label(fallback) };
}
