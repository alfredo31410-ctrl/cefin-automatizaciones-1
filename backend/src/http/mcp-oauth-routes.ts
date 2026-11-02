import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireGlobalAdmin } from "../auth/authorization.js";
import type { McpOAuthController } from "../mcp/oauth-service.js";
import { parseRequest } from "./validation.js";

const connectionSchema = z.object({ connectionId: z.string().uuid() }).strict();
const callbackSchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1),
  iss: z.string().url().optional(),
  error: z.string().min(1).optional(),
  error_description: z.string().optional(),
  error_uri: z.string().url().optional(),
}).strict().superRefine((value, context) => {
  if (!value.code && !value.error) {
    context.addIssue({ code: "custom", message: "code o error es obligatorio" });
  }
});

export interface McpOAuthRouteOptions {
  controller: McpOAuthController;
  successRedirectUrl: string;
  errorRedirectUrl: string;
}

export function registerPublicMcpOAuthRoutes(app: FastifyInstance, options: McpOAuthRouteOptions): void {
  app.get("/integrations/funnelchat/oauth/callback", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const query = parseRequest(callbackSchema, request.query);
    const result = await options.controller.callback(new URLSearchParams(query));
    return reply.redirect(result === "success" ? options.successRedirectUrl : options.errorRedirectUrl);
  });
}

export function registerProtectedMcpOAuthRoutes(app: FastifyInstance, options: McpOAuthRouteOptions): void {
  app.post("/integrations/funnelchat/oauth/start", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request) => {
    requireGlobalAdmin(request.auth.user);
    const { connectionId } = parseRequest(connectionSchema, request.body);
    return { data: await options.controller.start(connectionId, request.auth.user.id) };
  });

  app.post("/integrations/funnelchat/oauth/revoke", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request) => {
    requireGlobalAdmin(request.auth.user);
    const { connectionId } = parseRequest(connectionSchema, request.body);
    await options.controller.revoke(connectionId, request.auth.user.id);
    return { data: { connectionId, authorizationStatus: "REVOKED", remoteRevocation: false } };
  });
}
