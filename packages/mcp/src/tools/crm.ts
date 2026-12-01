import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { TcClient } from "tenantcloud-client";
import { compact, pageParam, toolError, toolSuccess } from "./helpers.js";

export function registerCrmTools(server: McpServer, client: TcClient): void {
  server.registerTool(
    "create_contact",
    {
      description:
        "Create a contact (tenant, professional, owner, etc.). Use list_contacts to read existing contacts.",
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
    "invite_contact",
    {
      description:
        "Invite a contact to the tenant portal (sends them an email invitation). Confirm intent before sending.",
      inputSchema: {
        email: z.string().describe("Email address to invite"),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
      },
    },
    async ({ email, firstName, lastName }) => {
      try {
        const result = await client.crm.invite(compact({ email, firstName, lastName }));
        return toolSuccess({ invited: true, result });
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
