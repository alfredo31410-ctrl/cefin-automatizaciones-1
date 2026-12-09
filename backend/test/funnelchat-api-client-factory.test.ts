import { describe, expect, it } from "vitest";
import { createFunnelchatApiTransportFromEnv } from "../src/messaging/funnelchat/api-client-factory.js";

describe("Funnelchat API client factory", () => {
  it("requiere la API key explícitamente", () => {
    const previous = process.env.FUNNELCHAT_API_KEY;
    delete process.env.FUNNELCHAT_API_KEY;

    try {
      expect(() => createFunnelchatApiTransportFromEnv()).toThrow(
        "FUNNELCHAT_API_KEY_REQUIRED",
      );
    } finally {
      if (previous === undefined) {
        delete process.env.FUNNELCHAT_API_KEY;
      } else {
        process.env.FUNNELCHAT_API_KEY = previous;
      }
    }
  });
});