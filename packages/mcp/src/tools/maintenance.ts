import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { maintenancePriorityCode, type TcClient } from "tenantcloud-client";
import type { EntityCache } from "../entityCache.js";
import { enrich } from "../entityEnricher.js";
import { compact, maxResultsParam, pageParam, toolError, toolSuccess } from "./helpers.js";

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  pdf: "application/pdf",
  mp4: "video/mp4",
  mov: "video/quicktime",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain",
};

function mimeFor(fileName: string, fallback?: string | null): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? fallback ?? "application/octet-stream";
}

/** Read an attachment from exactly one of filePath / url / base64Data. */
async function loadFileSource(src: {
  filePath?: string | undefined;
  url?: string | undefined;
  base64Data?: string | undefined;
  fileName?: string | undefined;
}): Promise<{ data: Uint8Array; fileName: string; mimeType: string | null } | { error: string }> {
  const { filePath, url, base64Data } = src;
  let fileName = src.fileName;
  const sources = [filePath, url, base64Data].filter((v) => v !== undefined && v !== "");
  if (sources.length !== 1) return { error: "Give exactly one of filePath, url or base64Data" };
  let data: Uint8Array;
  let mimeType: string | null = null;
  if (filePath) {
    data = await readFile(filePath);
    fileName ??= basename(filePath);
  } else if (url) {
    if (!/^https?:\/\//i.test(url)) return { error: "url must start with http:// or https://" };
    const response = await fetch(url);
    if (!response.ok) return { error: `Download failed: HTTP ${response.status}` };
    data = new Uint8Array(await response.arrayBuffer());
    mimeType = response.headers.get("content-type")?.split(";")[0] ?? null;
    fileName ??= basename(new URL(url).pathname) || "attachment";
  } else {
    if (!fileName) return { error: "fileName is required with base64Data" };
    data = Buffer.from(base64Data!, "base64");
  }
  if (data.byteLength < 1024) return { error: "TenantCloud rejects files under 1 KB" };
  return { data, fileName: fileName!, mimeType };
}

export function registerMaintenanceTools(
  server: McpServer,
  client: TcClient,
  cache: EntityCache,
  options: { allowLocalFiles?: boolean } = {},
): void {
  server.registerTool(
    "list_maintenance_requests",
    {
      description:
        "List maintenance requests / work orders. Filter by property, tenant (client), status, priority, or assignee.",
      inputSchema: {
        propertyId: z.number().int().optional().describe("Filter by property ID"),
        clientId: z.number().int().optional().describe("Filter by tenant/contact ID"),
        status: z
          .string()
          .optional()
          .describe("Filter by status: new, in_progress, resolved, archived, canceled, in_review (a numeric code also works)"),
        priority: z
          .string()
          .optional()
          .describe("Filter by priority: low, normal, high, critical (a numeric code also works)"),
        assigneeId: z.number().int().optional().describe("Filter by assignee ID"),
        maxResults: maxResultsParam,
      },
    },
    async ({ propertyId, clientId, status, priority, assigneeId, maxResults }) => {
      try {
        const items = await client.maintenance.listAll(maxResults ?? 100, {
          propertyId,
          clientId,
          status,
          priority,
          assigneeId,
        });
        const result = await enrich(
          { data: items as unknown as Array<Record<string, unknown>>, count: items.length },
          cache,
        );
        return toolSuccess(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "get_maintenance_request",
    {
      description: "Get a single maintenance request by ID, including its full detail.",
      inputSchema: { id: z.number().int().describe("Maintenance request ID") },
    },
    async ({ id }) => {
      try {
        const item = await client.maintenance.get(id);
        return item ? toolSuccess(item) : toolError(`maintenance request ${id} not found`);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "create_maintenance_request",
    {
      description: "Create a new maintenance request / work order.",
      inputSchema: {
        title: z.string().describe("Short title of the issue"),
        text: z.string().optional().describe("Detailed description"),
        propertyId: z.number().int().optional().describe("Property ID the request is for"),
        clientId: z.number().int().optional().describe("Tenant/contact ID who reported it"),
        categoryId: z
          .number()
          .int()
          .optional()
          .describe("Category ID (default 26 = Household / Other; see GET /workorders/categories)"),
        priority: z.string().optional().describe("Priority: low, normal (default), high, critical"),
        assigneeId: z.number().int().optional().describe("Assignee (professional/team member) ID"),
        due: z.string().optional().describe("Due date (MM/DD/YYYY)"),
      },
    },
    async ({ title, text, propertyId, clientId, categoryId, priority, assigneeId, due }) => {
      try {
        const created = await client.maintenance.create(
          compact({
            title,
            text,
            property_id: propertyId,
            client_id: clientId,
            category_id: categoryId ?? 26,
            priority: maintenancePriorityCode(priority ?? "normal") ?? 2,
            assignee_id: assigneeId,
            due,
            initiated_at: new Date().toISOString().slice(0, 10),
          }),
        );
        return toolSuccess({ created: true, request: created });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "update_maintenance_request",
    {
      description:
        "Update fields on an existing maintenance request. Only the fields you give change. " +
        "text is the full HTML description and replaces the old one, so read the request first and send the whole new text. " +
        "The request is read back after saving; if a field did not stick, this returns an error naming it.",
      inputSchema: {
        id: z.number().int().describe("Maintenance request ID"),
        title: z.string().optional(),
        text: z.string().optional(),
        status: z
          .string()
          .optional()
          .describe("New status: new, in_progress, resolved, archived, canceled, in_review"),
        priority: z.string().optional().describe("Priority: low, normal, high, critical"),
        assigneeId: z.number().int().optional(),
        due: z.string().optional().describe("Due date (MM/DD/YYYY)"),
      },
    },
    async ({ id, title, text, status, priority, assigneeId, due }) => {
      try {
        const updated = await client.maintenance.update(id, {
          title,
          text,
          status,
          priority,
          assignee_id: assigneeId,
          due,
        });
        return toolSuccess({ updated: true, verified: true, request: updated });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "attach_maintenance_file",
    {
      description:
        "Upload a photo, video or document and attach it to a maintenance request. Existing attachments are kept. " +
        "Give exactly one source: " +
        (options.allowLocalFiles ? "filePath (a file on this computer), " : "") +
        "url (a public http(s) link to download), or base64Data (the file's contents) with fileName. " +
        "Files must be at least 1 KB.",
      inputSchema: {
        id: z.number().int().describe("Maintenance request ID"),
        ...(options.allowLocalFiles
          ? { filePath: z.string().optional().describe("Absolute path of a file on this computer") }
          : {}),
        url: z.string().optional().describe("Public http(s) link to the file"),
        base64Data: z.string().optional().describe("The file's contents, base64-encoded"),
        fileName: z
          .string()
          .optional()
          .describe("Name to show in TenantCloud, with extension (e.g. leak.jpg). Required with base64Data."),
      },
    },
    async (args) => {
      const { id, url, base64Data } = args;
      const filePath = options.allowLocalFiles ? (args as { filePath?: string }).filePath : undefined;
      try {
        const loaded = await loadFileSource({ filePath, url, base64Data, fileName: args.fileName });
        if ("error" in loaded) return toolError(loaded.error);
        const { data, fileName, mimeType } = loaded;

        const file = await client.files.upload(data, fileName, { mimeType: mimeFor(fileName, mimeType) });
        const attached = await client.maintenance.attachFiles(id, [file.id]);
        if (!attached.includes(file.id)) {
          return toolError(`Uploaded file ${file.id} but it did not attach to request ${id}`);
        }
        return toolSuccess({
          attached: true,
          requestId: id,
          file: { id: file.id, name: file.name, size: file.size },
          totalFilesOnRequest: attached.length,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "attach_transaction_file",
    {
      description:
        "Upload a document or photo (e.g. a city violation notice, utility bill, receipt) and attach it to a " +
        "transaction/invoice on a ledger. Existing attachments are kept. Give exactly one source: " +
        (options.allowLocalFiles ? "filePath (a file on this computer), " : "") +
        "url (a public http(s) link to download), or base64Data (the file's contents) with fileName. " +
        "Files must be at least 1 KB.",
      inputSchema: {
        transactionId: z.number().int().describe("Transaction (invoice) ID"),
        ...(options.allowLocalFiles
          ? { filePath: z.string().optional().describe("Absolute path of a file on this computer") }
          : {}),
        url: z.string().optional().describe("Public http(s) link to the file"),
        base64Data: z.string().optional().describe("The file's contents, base64-encoded"),
        fileName: z
          .string()
          .optional()
          .describe("Name to show in TenantCloud, with extension (e.g. violation.pdf). Required with base64Data."),
      },
    },
    async (args) => {
      const filePath = options.allowLocalFiles ? (args as { filePath?: string }).filePath : undefined;
      try {
        const loaded = await loadFileSource({
          filePath,
          url: args.url,
          base64Data: args.base64Data,
          fileName: args.fileName,
        });
        if ("error" in loaded) return toolError(loaded.error);
        const raw = await client.files.uploadRaw(loaded.data, loaded.fileName, {
          mimeType: mimeFor(loaded.fileName, loaded.mimeType),
          type: 52,
        });
        const names = await client.financials.attachFiles(args.transactionId, [raw]);
        return toolSuccess({
          attached: names.includes(loaded.fileName),
          transactionId: args.transactionId,
          filesOnTransaction: names,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "attach_profile_document",
    {
      description:
        "Upload a document (e.g. a recorded deed, management contract, ID, lease addendum) and add it to the " +
        "Attachments on an owner profile, a property profile, or a tenant profile. Existing attachments are kept. " +
        "Use profile='owner' with the owner's contact ID, 'property' with the property ID, or 'tenant' with the " +
        "tenant's contact ID. To put the same file on several profiles, call once per profile. Give exactly one source: " +
        (options.allowLocalFiles ? "filePath (a file on this computer), " : "") +
        "url (a public http(s) link to download), or base64Data (the file's contents) with fileName. " +
        "Files must be at least 1 KB.",
      inputSchema: {
        profile: z.enum(["owner", "property", "tenant"]).describe("Which kind of profile to attach to"),
        id: z.number().int().describe("Owner contact ID, property ID, or tenant contact ID"),
        ...(options.allowLocalFiles
          ? { filePath: z.string().optional().describe("Absolute path of a file on this computer") }
          : {}),
        url: z.string().optional().describe("Public http(s) link to the file"),
        base64Data: z.string().optional().describe("The file's contents, base64-encoded"),
        fileName: z
          .string()
          .optional()
          .describe("Name to show in TenantCloud, with extension (e.g. Recorded Deed.pdf). Required with base64Data."),
      },
    },
    async (args) => {
      const filePath = options.allowLocalFiles ? (args as { filePath?: string }).filePath : undefined;
      try {
        const loaded = await loadFileSource({
          filePath,
          url: args.url,
          base64Data: args.base64Data,
          fileName: args.fileName,
        });
        if ("error" in loaded) return toolError(loaded.error);
        const names = await client.files.attachToProfile(args.profile, args.id, loaded.data, loaded.fileName, {
          mimeType: mimeFor(loaded.fileName, loaded.mimeType),
        });
        return toolSuccess({
          attached: names.includes(loaded.fileName),
          profile: args.profile,
          id: args.id,
          filesOnProfile: names,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "resolve_maintenance_request",
    {
      description: "Mark a maintenance request as resolved.",
      inputSchema: {
        id: z.number().int().describe("Maintenance request ID"),
        laborTimeHours: z.number().int().optional().describe("Labor time, hours"),
        laborTimeMinutes: z.number().int().optional().describe("Labor time, minutes"),
      },
    },
    async ({ id, laborTimeHours, laborTimeMinutes }) => {
      try {
        const resolved = await client.maintenance.resolve(
          id,
          compact({ labor_time_hours: laborTimeHours, labor_time_minutes: laborTimeMinutes }),
        );
        return toolSuccess({ resolved: true, request: resolved });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "list_inspections",
    {
      description: "List inspection templates/items.",
      inputSchema: { page: pageParam },
    },
    async ({ page }) => {
      try {
        const { items, pagination } = await client.maintenance.listInspectionItems({ page });
        return toolSuccess({ data: items, count: items.length, pagination });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
