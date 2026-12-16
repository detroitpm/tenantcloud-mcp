/**
 * Maintenance: work orders / maintenance requests, their materials and
 * recurring schedules, plus inspections. All JSON:API.
 *
 * Endpoints:
 *   GET/POST   /maintenance_requests
 *   GET/PATCH/DELETE /maintenance_requests/{id}
 *              GET answers with a flat object (not JSON:API). PATCH takes a plain
 *              body of the fields to change (title, text, status, priority, ...);
 *              a JSON:API `{data:{attributes}}` body is accepted with 200 but ignored.
 *   PATCH      /maintenance_requests/{id} with plain `{files:[{id: "<string>"}]}` sets attachments
 *   POST       /maintenance_requests/validate
 *   POST       /maintenance_requests/{id}/resolve
 *   GET        /maintenance_requests/{id}/print
 *   GET/POST   /maintenance_requests/{id}/materials
 *   DELETE     /maintenance_requests/{id}/materials/{mid}
 *   GET/POST   /maintenance_requests/recurring (+ /{id}, /{id}/end)
 *   GET        /maintenance_requests/default_assignees (+ /{id})
 *   GET/POST   /inspections/items (+ /{id}, /{id}/sign)
 *   GET        /inspections/records (+ /{id})
 */
import {
  maintenancePriorityCode,
  maintenanceStatusCode,
  parseMaintenancePriority,
  parseMaintenanceStatus,
  parseTcDateOrNull,
  pick,
  toBoolean,
  toNumber,
  toNumberOrNull,
} from "../json.js";
import {
  jsonApiBody,
  parseJsonApiList,
  parseJsonApiOne,
  withQuery,
  type JsonApiList,
  type JsonApiRecord,
  type TcHttp,
} from "./jsonApi.js";

export interface TcMaintenanceRequest {
  id: number;
  title: string | null;
  text: string | null;
  status: string | null;
  priority: string | null;
  propertyId: number | null;
  clientId: number | null;
  categoryId: number | null;
  assigneeId: number | null;
  assigneeType: string | null;
  professionalId: number | null;
  recurringId: number | null;
  threadId: number | null;
  authorId: number | null;
  dueDate: Date | null;
  availableOn: Date | null;
  createdAt: Date | null;
  statusChangedAt: Date | null;
  laborTimeHours: number | null;
  laborTimeMinutes: number | null;
  hasReturnedKey: boolean;
  entryAllowed: boolean;
}

export function parseMaintenanceRequest(raw: Record<string, unknown>): TcMaintenanceRequest {
  return {
    id: toNumber(pick(raw, "id") ?? 0),
    title: (pick(raw, "title") as string | null) ?? null,
    text: (pick(raw, "text") as string | null) ?? null,
    status: parseMaintenanceStatus(pick(raw, "status")),
    priority: parseMaintenancePriority(pick(raw, "priority")),
    propertyId: toNumberOrNull(pick(raw, "property_id")),
    clientId: toNumberOrNull(pick(raw, "client_id")),
    categoryId: toNumberOrNull(pick(raw, "category_id")),
    assigneeId: toNumberOrNull(pick(raw, "assignee_id")),
    assigneeType: toStr(pick(raw, "assignee_type")),
    professionalId: toNumberOrNull(pick(raw, "professional_id")),
    recurringId: toNumberOrNull(pick(raw, "recurring_id")),
    threadId: toNumberOrNull(pick(raw, "thread_id")),
    authorId: toNumberOrNull(pick(raw, "author_id")),
    dueDate: parseTcDateOrNull(pick(raw, "due")),
    availableOn: parseTcDateOrNull(pick(raw, "available_on")),
    createdAt: parseTcDateOrNull(pick(raw, "created_at")),
    statusChangedAt: parseTcDateOrNull(pick(raw, "status_changed_at")),
    laborTimeHours: toNumberOrNull(pick(raw, "labor_time_hours")),
    laborTimeMinutes: toNumberOrNull(pick(raw, "labor_time_minutes")),
    hasReturnedKey: toBoolean(pick(raw, "has_returned_key")),
    entryAllowed: toBoolean(pick(raw, "entry_allowed")),
  };
}

/** The single-request endpoints answer with a flat object; tolerate JSON:API too. */
function parseOneRequest(payload: unknown): TcMaintenanceRequest | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  if ("data" in obj) {
    const one = parseJsonApiOne(obj);
    return one ? parseMaintenanceRequest(one) : null;
  }
  return "id" in obj ? parseMaintenanceRequest(obj) : null;
}

/** Fields the update tool can change, in TenantCloud's attribute names. */
export interface MaintenanceUpdate {
  title?: string | undefined;
  text?: string | undefined;
  status?: string | number | undefined;
  priority?: string | number | undefined;
  assignee_id?: number | undefined;
  due?: string | undefined;
}

/** Raised when TenantCloud accepts an update but the re-read shows it did not stick. */
export class MaintenanceUpdateNotSavedError extends Error {
  constructor(
    readonly id: number,
    readonly fields: string[],
    readonly stored: TcMaintenanceRequest | null,
  ) {
    super(
      `TenantCloud answered OK but maintenance request ${id} did not save: ${fields.join(", ")} ` +
        `still differ${fields.length === 1 ? "s" : ""} when read back`,
    );
    this.name = "MaintenanceUpdateNotSavedError";
  }
}

function sameDay(a: Date | null, b: Date | null): boolean {
  if (!a || !b) return a === b;
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

/** Which requested fields the stored request does not match. */
export function unsavedMaintenanceFields(wanted: MaintenanceUpdate, stored: TcMaintenanceRequest): string[] {
  const bad: string[] = [];
  if (wanted.title !== undefined && (stored.title ?? "") !== wanted.title) bad.push("title");
  if (wanted.text !== undefined && (stored.text ?? "").trim() !== wanted.text.trim()) bad.push("text");
  if (wanted.status !== undefined && stored.status !== parseMaintenanceStatus(wanted.status)) bad.push("status");
  if (wanted.priority !== undefined && stored.priority !== parseMaintenancePriority(wanted.priority)) {
    bad.push("priority");
  }
  if (wanted.assignee_id !== undefined && stored.assigneeId !== wanted.assignee_id) bad.push("assignee_id");
  if (wanted.due !== undefined && !sameDay(stored.dueDate, parseTcDateOrNull(wanted.due))) bad.push("due");
  return bad;
}

function toStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

export interface MaintenanceListOptions {
  page?: number | undefined;
  propertyId?: number | undefined;
  clientId?: number | undefined;
  status?: string | undefined;
  priority?: string | undefined;
  assigneeId?: number | undefined;
  sort?: string | undefined;
  signal?: AbortSignal | undefined;
}

export class MaintenanceClient {
  constructor(private readonly http: TcHttp) {}

  private buildQuery(o: MaintenanceListOptions): Record<string, string | number | undefined> {
    const q: Record<string, string | number | undefined> = { page: o.page, sort: o.sort };
    if (o.propertyId !== undefined) q["filter[property_id]"] = o.propertyId;
    if (o.clientId !== undefined) q["filter[client_id]"] = o.clientId;
    // The API filters on numeric status/priority codes; accept a name or a code
    // and send the code when we recognize it, otherwise pass the value through.
    // Status uses the plural array param `filter[statuses][]` (the singular
    // `filter[status]` is silently ignored); priority uses singular `filter[priority]`.
    if (o.status !== undefined) q["filter[statuses][0]"] = maintenanceStatusCode(o.status) ?? o.status;
    if (o.priority !== undefined) q["filter[priority]"] = maintenancePriorityCode(o.priority) ?? o.priority;
    if (o.assigneeId !== undefined) q["filter[assignee_id]"] = o.assigneeId;
    return q;
  }

  /** List maintenance requests (typed). */
  async list(options: MaintenanceListOptions = {}): Promise<{
    items: TcMaintenanceRequest[];
    total: number;
  }> {
    const path = withQuery("/maintenance_requests", this.buildQuery(options));
    const payload = await this.http.request("GET", path, { signal: options.signal });
    const { items, pagination } = parseJsonApiList(payload);
    return { items: items.map(parseMaintenanceRequest), total: pagination.total };
  }

  /** Fetch every page of maintenance requests up to maxResults. */
  async listAll(maxResults = 300, options: MaintenanceListOptions = {}): Promise<TcMaintenanceRequest[]> {
    const result: TcMaintenanceRequest[] = [];
    let page = 1;
    while (result.length <= maxResults) {
      options.signal?.throwIfAborted();
      const { items, total } = await this.list({ ...options, page });
      result.push(...items);
      page += 1;
      if (result.length >= total || items.length === 0) break;
    }
    return result;
  }

  async get(id: number, signal?: AbortSignal): Promise<TcMaintenanceRequest | null> {
    const payload = await this.http.request("GET", `/maintenance_requests/${id}`, { signal });
    return parseOneRequest(payload);
  }

  async create(
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TcMaintenanceRequest | null> {
    // Creation wants a plain body (a JSON:API body is ignored and fails
    // validation) with category_id, numeric priority and initiated_at.
    const payload = (await this.http.request("POST", "/maintenance_requests", {
      body: { tenants: [], ...attributes },
      signal,
    })) as Record<string, unknown> | null;
    if (!payload) return null;
    const one = "data" in payload ? parseJsonApiOne(payload) : payload;
    return one ? parseMaintenanceRequest(one) : null;
  }

  /**
   * Change fields on a request, then read it back and throw
   * MaintenanceUpdateNotSavedError if any requested field did not stick.
   * TenantCloud wants a plain body here (a JSON:API body returns 200 and
   * changes nothing) and numeric status/priority codes.
   */
  async update(id: number, changes: MaintenanceUpdate, signal?: AbortSignal): Promise<TcMaintenanceRequest> {
    const body: Record<string, unknown> = {};
    if (changes.title !== undefined) body["title"] = changes.title;
    if (changes.text !== undefined) body["text"] = changes.text;
    if (changes.status !== undefined) body["status"] = maintenanceStatusCode(changes.status) ?? changes.status;
    if (changes.priority !== undefined) {
      body["priority"] = maintenancePriorityCode(changes.priority) ?? changes.priority;
    }
    if (changes.assignee_id !== undefined) body["assignee_id"] = changes.assignee_id;
    if (changes.due !== undefined) body["due"] = changes.due;
    if (Object.keys(body).length === 0) throw new Error("Nothing to update: give at least one field");

    await this.http.request("PATCH", `/maintenance_requests/${id}`, { body, signal });
    const stored = await this.get(id, signal);
    if (!stored) throw new MaintenanceUpdateNotSavedError(id, Object.keys(body), null);
    const unsaved = unsavedMaintenanceFields(changes, stored);
    if (unsaved.length > 0) throw new MaintenanceUpdateNotSavedError(id, unsaved, stored);
    return stored;
  }

  /** IDs of the files currently attached to a request. */
  async fileIds(id: number, signal?: AbortSignal): Promise<number[]> {
    // The single-request endpoint returns a flat object with a `files` array
    const payload = (await this.http.request("GET", `/maintenance_requests/${id}`, { signal })) as {
      files?: Array<{ id?: unknown }> | null;
    };
    return (payload.files ?? []).map((f) => toNumber(f.id ?? 0)).filter((n) => n > 0);
  }

  /**
   * Attach already-uploaded files (see FilesClient.upload) to a request,
   * keeping the ones already there. TenantCloud treats `files` as the full
   * list, and wants a plain body here rather than JSON:API.
   */
  async attachFiles(id: number, fileIds: number[], signal?: AbortSignal): Promise<number[]> {
    const existing = await this.fileIds(id, signal);
    const all = [...new Set([...existing, ...fileIds])];
    await this.http.request("PATCH", `/maintenance_requests/${id}`, {
      body: { files: all.map((fileId) => ({ id: String(fileId) })) },
      signal,
    });
    return this.fileIds(id, signal);
  }

  async delete(id: number, signal?: AbortSignal): Promise<void> {
    await this.http.request("DELETE", `/maintenance_requests/${id}`, { signal });
  }

  /** Mark a request resolved. Optional body carries labor time, notes, etc. */
  async resolve(
    id: number,
    attributes: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<TcMaintenanceRequest | null> {
    const payload = await this.http.request("POST", `/maintenance_requests/${id}/resolve`, {
      body: jsonApiBody("maintenance_request", attributes, id),
      signal,
    });
    const one = parseJsonApiOne(payload);
    return one ? parseMaintenanceRequest(one) : null;
  }

  /** Server-side validation of a draft request (no side effects). */
  validate(attributes: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("POST", "/maintenance_requests/validate", {
      body: jsonApiBody("maintenance_request", attributes),
      signal,
    });
  }

  listMaterials(requestId: number, signal?: AbortSignal): Promise<JsonApiList> {
    return this.http
      .request("GET", `/maintenance_requests/${requestId}/materials`, { signal })
      .then(parseJsonApiList);
  }

  async addMaterial(
    requestId: number,
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonApiRecord | null> {
    const payload = await this.http.request("POST", `/maintenance_requests/${requestId}/materials`, {
      body: jsonApiBody("maintenance_request_material", attributes),
      signal,
    });
    return parseJsonApiOne(payload);
  }

  async deleteMaterial(requestId: number, materialId: number, signal?: AbortSignal): Promise<void> {
    await this.http.request("DELETE", `/maintenance_requests/${requestId}/materials/${materialId}`, {
      signal,
    });
  }

  /** List recurring maintenance schedules. */
  listRecurring(options: { page?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<JsonApiList> {
    const path = withQuery("/maintenance_requests/recurring", { page: options.page });
    return this.http.request("GET", path, { signal: options.signal }).then(parseJsonApiList);
  }

  async createRecurring(
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonApiRecord | null> {
    const payload = await this.http.request("POST", "/maintenance_requests/recurring", {
      body: jsonApiBody("maintenance_request_recurring", attributes),
      signal,
    });
    return parseJsonApiOne(payload);
  }

  async endRecurring(recurringId: number, signal?: AbortSignal): Promise<void> {
    await this.http.request("POST", `/maintenance_requests/recurring/${recurringId}/end`, { signal });
  }

  defaultAssignees(options: { page?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<unknown> {
    const path = withQuery("/maintenance_requests/default_assignees", { page: options.page });
    return this.http.request("GET", path, { signal: options.signal });
  }

  print(id: number, signal?: AbortSignal): Promise<unknown> {
    return this.http.request("GET", `/maintenance_requests/${id}/print`, { signal });
  }

  // --- Inspections ---

  listInspectionItems(options: { page?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<JsonApiList> {
    const path = withQuery("/inspections/items", { page: options.page });
    return this.http.request("GET", path, { signal: options.signal }).then(parseJsonApiList);
  }

  getInspectionItem(id: number, signal?: AbortSignal): Promise<JsonApiRecord | null> {
    return this.http
      .request("GET", `/inspections/items/${id}`, { signal })
      .then(parseJsonApiOne);
  }

  async createInspectionItem(
    attributes: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonApiRecord | null> {
    const payload = await this.http.request("POST", "/inspections/items", {
      body: jsonApiBody("inspection_item", attributes),
      signal,
    });
    return parseJsonApiOne(payload);
  }

  /** List inspection records. Requires a filter such as property/unit. */
  listInspectionRecords(
    filters: Record<string, string | number> = {},
    options: { page?: number | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<JsonApiList> {
    const query: Record<string, string | number | undefined> = { page: options.page };
    for (const [k, v] of Object.entries(filters)) query[`filter[${k}]`] = v;
    return this.http
      .request("GET", withQuery("/inspections/records", query), { signal: options.signal })
      .then(parseJsonApiList);
  }
}
