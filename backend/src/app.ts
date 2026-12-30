import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { AuthService } from "./auth/auth-service.js";
import type { PasswordHasher } from "./auth/password.js";
import { SESSION_COOKIE_NAME } from "./auth/session.js";
import { AppError } from "./domain/errors.js";
import { registerAuthRoutes } from "./http/auth-routes.js";
import {
  registerFunnelchatRoutes,
  type FunnelchatRoutesOptions,
} from "./http/funnelchat-routes.js";
import {
  registerProtectedMcpOAuthRoutes,
  registerPublicMcpOAuthRoutes,
  type McpOAuthRouteOptions,
} from "./http/mcp-oauth-routes.js";
import { registerPilotRoutes, type PilotRoutesOptions } from "./http/pilot-routes.js";
import { registerApiRoutes } from "./http/routes.js";
import type { AppRepository } from "./repositories/app-repository.js";
import type { AuthRepository } from "./repositories/auth-repository.js";

interface BuildAppOptions {
  pilot?: PilotRoutesOptions;
  repository: AppRepository & AuthRepository;
  healthCheck: () => Promise<void>;
  allowedOrigins: string[];
  sessionTtlHours?: number;
  secureCookie?: boolean;
  passwordHasher?: PasswordHasher;
  logger?: boolean;
  onClose?: () => Promise<void>;
  mcpOAuth?: McpOAuthRouteOptions;
  funnelchat?: FunnelchatRoutesOptions;
}

function publicClientError(statusCode: number) {
  switch (statusCode) {
    case 400:
      return { code: "BAD_REQUEST", message: "La solicitud no es válida" };
    case 401:
      return { code: "UNAUTHORIZED", message: "Autenticación requerida" };
    case 403:
      return { code: "FORBIDDEN", message: "No tienes permiso para realizar esta acción" };
    case 404:
      return { code: "NOT_FOUND", message: "Recurso no encontrado" };
    case 405:
      return { code: "METHOD_NOT_ALLOWED", message: "Método no permitido" };
    case 413:
      return { code: "PAYLOAD_TOO_LARGE", message: "La solicitud excede el tamaño permitido" };
    case 415:
      return { code: "UNSUPPORTED_MEDIA_TYPE", message: "Tipo de contenido no soportado" };
    case 429:
      return { code: "RATE_LIMITED", message: "Demasiadas solicitudes" };
    default:
      return { code: "REQUEST_REJECTED", message: "La solicitud no pudo ser procesada" };
  }
}

function httpStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  return typeof error.statusCode === "number" ? error.statusCode : undefined;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });

  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: () => new AppError(429, "RATE_LIMITED", "Demasiados intentos. Espera antes de volver a intentarlo"),
  });

  await app.register(cors, {
    credentials: true,
    origin(origin, callback) {
      if (!origin || options.allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    const statusCode = httpStatusCode(error);
    if (statusCode !== undefined && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500) {
      request.log.warn({ err: error }, "Rejected request");
      return reply.code(statusCode).send({ error: publicClientError(statusCode) });
    }
    request.log.error({ err: error }, "Unhandled request error");
    return reply.code(500).send({
      error: { code: "INTERNAL_ERROR", message: "Ocurrió un error interno" },
    });
  });

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({
    error: { code: "ROUTE_NOT_FOUND", message: "Ruta no encontrada" },
  }));

  app.get("/health", async (_request, reply) => {
    try {
      await options.healthCheck();
      return { status: "ok", database: "connected" };
    } catch {
      return reply.code(503).send({ status: "error", database: "disconnected" });
    }
  });

  const sessionTtlHours = options.sessionTtlHours ?? 8;
  const authService = new AuthService(options.repository, sessionTtlHours, options.passwordHasher);
  await app.register(async (api) => {
    registerAuthRoutes(api, {
      service: authService,
      secureCookie: options.secureCookie ?? false,
      sessionTtlHours,
    });
    if (options.mcpOAuth) registerPublicMcpOAuthRoutes(api, options.mcpOAuth);

    await api.register((protectedApi, _pluginOptions, done) => {
      protectedApi.decorateRequest("auth");
      protectedApi.addHook("preHandler", async (request) => {
        request.auth = await authService.authenticate(
          request.cookies[SESSION_COOKIE_NAME],
          !request.routeOptions.config.skipSessionTouch,
        );
      });

      registerApiRoutes(protectedApi, options.repository, options.pilot);
      if (options.pilot) registerPilotRoutes(protectedApi, options.pilot);
      if (options.mcpOAuth) registerProtectedMcpOAuthRoutes(protectedApi, options.mcpOAuth);
      if (options.funnelchat) {
        registerFunnelchatRoutes(protectedApi, options.funnelchat);
      }

      done();
    });
  }, { prefix: "/api/v1" });

  if (options.onClose) {
    app.addHook("onClose", options.onClose);
  }

  return app;
}
