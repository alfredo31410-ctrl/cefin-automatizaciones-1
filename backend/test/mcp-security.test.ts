import { describe, expect, it } from "vitest";
import { readEnvironment } from "../src/config/env.js";
import { assertAllowedFunnelchatTool } from "../src/mcp/client-factory.js";
import { InProcessRefreshCoordinator } from "../src/mcp/refresh-coordinator.js";
import { hashOAuthState, safeStateMatches } from "../src/mcp/oauth-service.js";

describe("MCP security boundaries", () => {
  it("mantiene MCP deshabilitado por defecto y exige configuración completa al habilitarlo", () => {
    expect(readEnvironment({ DATABASE_URL: "postgresql://local/test" }).FUNNELCHAT_MCP_ENABLED).toBe(false);
    expect(() => readEnvironment({ DATABASE_URL: "postgresql://local/test", FUNNELCHAT_MCP_ENABLED: "true" })).toThrow("FUNNELCHAT_MCP_URL");
  });

  it("usa hash SHA-256 y comparación segura para state", () => {
    const hash = hashOAuthState("state-secret");
    expect(hash).toHaveLength(64);
    expect(hash).not.toContain("state-secret");
    expect(safeStateMatches("state-secret", hash)).toBe(true);
    expect(safeStateMatches("wrong", hash)).toBe(false);
  });

  it.each(["create_scheduled_message", "execute_scheduled_message", "reply_to_group_chat", "upload_image_from_url"])(
    "bloquea la tool de escritura %s",
    (tool) => expect(() => assertAllowedFunnelchatTool(tool)).toThrow("MCP_TOOL_NOT_ALLOWED"),
  );

  it.each(["check_account_health", "list_groups"])("permite únicamente la tool read-only %s", (tool) => {
    expect(() => assertAllowedFunnelchatTool(tool)).not.toThrow();
  });

  it("serializa refresh concurrente por credentialReference", async () => {
    const coordinator = new InProcessRefreshCoordinator();
    let active = 0;
    let maximum = 0;
    const task = () => coordinator.runExclusive("credential-a", async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    await Promise.all([task(), task(), task(), task()]);
    expect(maximum).toBe(1);
  });
});
