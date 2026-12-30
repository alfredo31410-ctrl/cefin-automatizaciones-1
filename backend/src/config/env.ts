import "dotenv/config";
import { z } from "zod";

const environmentSchema = z
  .object({
    DATABASE_URL: z.string().trim().min(1, "DATABASE_URL es obligatoria"),
    APP_ORIGIN: z.string().trim().default("http://localhost:3000"),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
    HOST: z.string().trim().default("0.0.0.0"),
    SESSION_TTL_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 30)
      .default(8),
    SESSION_COOKIE_SECURE: z.enum(["true", "false"]).optional(),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    FUNNELCHAT_API_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    FUNNELCHAT_API_KEY: z.string().trim().optional().or(z.literal("")),
    FUNNELCHAT_OPERATIONAL_LINK_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
    FUNNELCHAT_GROUP_SYNC_WRITE_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    FUNNELCHAT_MCP_URL: z.string().trim().url().optional().or(z.literal("")),
    FUNNELCHAT_MCP_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    FUNNELCHAT_OAUTH_CALLBACK_URL: z
      .string()
      .trim()
      .url()
      .optional()
      .or(z.literal("")),
    FUNNELCHAT_OAUTH_CLIENT_NAME: z
      .string()
      .trim()
      .min(1)
      .default("CEFIN Automatizaciones"),
    FUNNELCHAT_OAUTH_CLIENT_METADATA_URL: z
      .string()
      .trim()
      .url()
      .optional()
      .or(z.literal("")),
    MCP_CREDENTIALS_ENCRYPTION_KEY: z
      .string()
      .trim()
      .optional()
      .or(z.literal("")),
    MCP_OAUTH_STATE_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(3_600)
      .default(600),
    MCP_CONNECT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(120_000)
      .default(15_000),
    MCP_REQUEST_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(300_000)
      .default(30_000),
    MCP_OAUTH_ALLOWED_ISSUERS: z.string().trim().default(""),
  })
  .superRefine((value, context) => {
    if (value.FUNNELCHAT_OPERATIONAL_LINK_ENABLED && (!value.FUNNELCHAT_API_ENABLED || value.FUNNELCHAT_GROUP_SYNC_WRITE_ENABLED)) {
      context.addIssue({ code: "custom", path: ["FUNNELCHAT_OPERATIONAL_LINK_ENABLED"],
        message: "El vínculo requiere la API de lectura y el sync masivo deshabilitado" });
    }
    if (value.FUNNELCHAT_MCP_ENABLED) {
      for (const key of [
        "FUNNELCHAT_MCP_URL",
        "FUNNELCHAT_OAUTH_CALLBACK_URL",
        "MCP_CREDENTIALS_ENCRYPTION_KEY",
      ] as const) {
        if (!value[key]) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: `${key} es obligatoria cuando Funnelchat MCP está habilitado`,
          });
        }
      }
    }

    if (value.FUNNELCHAT_API_ENABLED && !value.FUNNELCHAT_API_KEY) {
      context.addIssue({
        code: "custom",
        path: ["FUNNELCHAT_API_KEY"],
        message:
          "FUNNELCHAT_API_KEY es obligatoria cuando Funnelchat API está habilitada",
      });
    }
  });

const workerEnvironmentSchema = z.object({
  DATABASE_URL: z.string().trim().min(1, "DATABASE_URL es obligatoria"),
  WORKER_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(5_000),
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
});

export type Environment = z.infer<typeof environmentSchema>;
export type WorkerEnvironment = z.infer<typeof workerEnvironmentSchema>;

function configurationError(result: { error: z.ZodError }): Error {
  const details = result.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  return new Error(`Configuración inválida: ${details}`);
}

export function readEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Environment {
  const result = environmentSchema.safeParse(source);

  if (!result.success) throw configurationError(result);

  return result.data;
}

export function readWorkerEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): WorkerEnvironment {
  const result = workerEnvironmentSchema.safeParse(source);
  if (!result.success) throw configurationError(result);
  return result.data;
}

export function useSecureSessionCookie(environment: Environment): boolean {
  if (environment.SESSION_COOKIE_SECURE)
    return environment.SESSION_COOKIE_SECURE === "true";
  return environment.NODE_ENV === "production";
}

export function parseAllowedOrigins(value: string): string[] {
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function parseAllowedIssuers(value: string): Set<string> {
  return new Set(
    value
      .split(",")
      .map((issuer) => issuer.trim())
      .filter(Boolean),
  );
}
