import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Permission labels for every tool, so Claude apps can tell lookups apart from
 * changes and only ask before the risky ones.
 *
 *  - read:  only looks things up (readOnlyHint)
 *  - write: adds or edits records (readOnlyHint false, destructiveHint false)
 *  - risky: messages people, deletes, runs paid screenings, or a raw request
 *           that could do anything (destructiveHint true)
 */
export type ToolRisk = "read" | "write" | "risky";

const READ_PREFIXES = ["list_", "get_", "find_"];
const READ_NAMES = new Set(["owner_balances", "company_pnl", "tc_get", "owner_statement_export"]);
const RISKY_NAMES = new Set([
  "send_message",
  "message_lead",
  "invite_contact",
  "create_screening",
  "cancel_screening",
  "submit_application",
  "create_lease_notice",
  "tc_request",
]);

export function toolRisk(name: string): ToolRisk {
  if (RISKY_NAMES.has(name) || name.startsWith("delete_")) return "risky";
  if (READ_NAMES.has(name) || READ_PREFIXES.some((prefix) => name.startsWith(prefix))) return "read";
  return "write";
}

export function toolAnnotations(name: string): Record<string, boolean> {
  switch (toolRisk(name)) {
    case "read":
      return { readOnlyHint: true, openWorldHint: false };
    case "write":
      return { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
    case "risky":
      return { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  }
}

/** Make every tool registered on `server` from now on carry its permission label. */
export function labelToolsByRisk(server: McpServer): void {
  const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (
    name: unknown,
    config: unknown,
    ...rest: unknown[]
  ) => {
    const cfg = (config ?? {}) as { annotations?: Record<string, unknown> };
    const merged = { ...cfg, annotations: { ...toolAnnotations(String(name)), ...(cfg.annotations ?? {}) } };
    return original(name, merged, ...rest);
  };
}
