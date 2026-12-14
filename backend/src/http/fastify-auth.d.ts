import type { SessionPrincipal } from "../domain/types.js";

declare module "fastify" {
  interface FastifyContextConfig {
    skipSessionTouch?: boolean;
  }

  interface FastifyRequest {
    auth: SessionPrincipal;
  }
}
