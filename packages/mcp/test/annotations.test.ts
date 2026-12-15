import { describe, expect, it } from "vitest";
import { toolAnnotations, toolRisk } from "../src/tools/annotations.js";

describe("toolRisk", () => {
  it.each([
    ["list_leases", "read"],
    ["get_lease", "read"],
    ["find_threads", "read"],
    ["owner_balances", "read"],
    ["company_pnl", "read"],
    ["tc_get", "read"],
    ["owner_statement_export", "read"],
    ["get_owner_statement", "read"],
    ["record_payment", "write"],
    ["mark_transaction_paid", "write"],
    ["create_maintenance_request", "write"],
    ["update_contact", "write"],
    ["create_service_pro", "write"],
    ["mark_thread_read", "write"],
    ["send_message", "risky"],
    ["message_lead", "risky"],
    ["invite_contact", "risky"],
    ["delete_transaction", "risky"],
    ["create_screening", "risky"],
    ["tc_request", "risky"],
    ["create_lease_notice", "risky"],
  ])("%s is %s", (name, risk) => {
    expect(toolRisk(name)).toBe(risk);
  });

  it("marks risky tools destructive and reads read-only", () => {
    expect(toolAnnotations("send_message").destructiveHint).toBe(true);
    expect(toolAnnotations("list_leases").readOnlyHint).toBe(true);
    expect(toolAnnotations("record_payment")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});
