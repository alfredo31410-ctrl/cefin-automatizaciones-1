import { APIConnectionError, APIConnectionTimeoutError, APIError } from "@funnelchat-hq/sdk";
import { AppError } from "../../domain/errors.js";

export interface DirectoryDevice {
  id: string;
  alias: string | null;
  phoneLast4: string | null;
  connected: boolean | null;
  provider: string | null;
}

export interface RemoteGroup {
  id: string;
  uid: string;
  name: string;
}

export interface GroupCatalog {
  device: DirectoryDevice;
  deviceValidated: true;
  groups: RemoteGroup[];
  complete: boolean;
  pageCount: number;
  rawCount: number;
  normalizedCount: number;
  duplicatesRemoved: number;
  warnings: string[];
  duplicateIds: ReadonlySet<string>;
  duplicateUids: ReadonlySet<string>;
}

interface DirectoryPage {
  body: unknown;
  data: readonly unknown[];
  nextPageQuery(): Record<string, string | number> | null;
  getNextPage(): Promise<DirectoryPage>;
}

interface ReadOptions {
  signal: AbortSignal;
  maxRetries: number;
  timeoutMs: number;
}

export interface DirectoryClient {
  devices: { list(query: { perPage: number }, options: ReadOptions): PromiseLike<DirectoryPage> };
  groups: { list(query: { deviceId: string; perPage: number; orderBy: "id"; orderByMethod: "asc" }, options: ReadOptions): PromiseLike<DirectoryPage> };
}

const MAX_PAGES = 100;
const MAX_ROWS = 20_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function identifier(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 255 ? trimmed : undefined;
}

function text(value: unknown, limit = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= limit ? trimmed : null;
}

function integer(value: unknown): number | undefined {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/u.test(value))) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

class DirectoryReadError extends AppError {
  constructor(status: number, code: string, message: string, readonly retryAfter?: number) {
    super(status, code, message);
  }
}

function sanitizeError(error: unknown, signal: AbortSignal): AppError {
  if (error instanceof AppError) return error;
  if (signal.aborted || error instanceof APIConnectionTimeoutError) {
    return new AppError(504, "FUNNELCHAT_TIMEOUT", "Funnelchat no respondió a tiempo");
  }
  if (error instanceof APIError) {
    switch (error.status) {
      case 401: return new AppError(502, "FUNNELCHAT_AUTHENTICATION_FAILED", "Funnelchat rechazó la credencial");
      case 403: return new AppError(502, "FUNNELCHAT_PERMISSION_DENIED", "Faltan permisos de lectura en Funnelchat");
      case 404: return new AppError(502, "FUNNELCHAT_REMOTE_NOT_FOUND", "Funnelchat no encontró el recurso solicitado");
      case 429: {
        const retryAfter = integer(error.retryAfter);
        const code = error.code === "daily_cap_exceeded" ? "FUNNELCHAT_DAILY_CAP_EXCEEDED" : "FUNNELCHAT_RATE_LIMITED";
        return new DirectoryReadError(429, code, "Funnelchat limitó las consultas", retryAfter);
      }
      default: return new AppError(502, "FUNNELCHAT_UPSTREAM_ERROR", "Funnelchat rechazó la consulta");
    }
  }
  if (error instanceof APIConnectionError) {
    return new AppError(502, "FUNNELCHAT_NETWORK_ERROR", "Falló la conexión con Funnelchat");
  }
  return new AppError(502, "FUNNELCHAT_DIRECTORY_ERROR", "No se pudo leer el directorio de Funnelchat");
}

export function directoryRetryAfter(error: unknown): number | undefined {
  return error instanceof DirectoryReadError ? error.retryAfter : undefined;
}

function incomplete(): AppError {
  return new AppError(502, "FUNNELCHAT_INCOMPLETE_CATALOG", "No se pudo confirmar la completitud del catálogo");
}

// The pinned spec declares numbered pages with totals for these endpoints.
// Only devices.list also permits a bare array. The SDK may otherwise stop
// early on an empty page, so verify numbering and counts independently.
async function readPages(start: () => PromiseLike<DirectoryPage>, allowDeviceArray = false) {
  const rows: unknown[] = [];
  let page = await start();
  let expected: { total: number; last: number; perPage: number } | undefined;
  for (let pageCount = 1; pageCount <= MAX_PAGES; pageCount += 1) {
    if (rows.length + page.data.length > MAX_ROWS) throw incomplete();
    if (Array.isArray(page.body)) {
      if (!allowDeviceArray || pageCount !== 1 || page.body.length !== page.data.length) throw incomplete();
      return { rows: [...page.data], pageCount };
    }
    const body = object(page.body);
    const meta = object(body?.meta);
    if (!Array.isArray(body?.data) || !meta || body.data.length !== page.data.length) throw incomplete();
    const current = integer(meta.current_page);
    const last = integer(meta.last_page);
    const perPage = integer(meta.per_page);
    const total = integer(meta.total);
    if (current !== pageCount || last === undefined || last < current ||
        perPage === undefined || perPage === 0 || total === undefined ||
        last !== Math.max(1, Math.ceil(total / perPage))) throw incomplete();
    if (expected && (total !== expected.total || last !== expected.last || perPage !== expected.perPage)) throw incomplete();
    expected = { total, last, perPage };
    if (page.data.length !== Math.min(perPage, total - rows.length)) throw incomplete();
    rows.push(...page.data);
    const next = page.nextPageQuery();
    const link = object(body.links)?.next;
    if (link !== undefined && (link !== null && (typeof link !== "string" || !link))) throw incomplete();
    if (current === last) {
      if (next || link || rows.length !== total) throw incomplete();
      return { rows, pageCount };
    }
    if (link === null || integer(next?.page) !== current + 1 || pageCount === MAX_PAGES) throw incomplete();
    page = await page.getNextPage();
  }
  throw incomplete();
}

export class FunnelchatGroupDiscoveryService {
  constructor(private readonly client: DirectoryClient, private readonly deadlineMs = 12_000) {}

  private async read<T>(operation: (options: ReadOptions) => Promise<T>): Promise<T> {
    const signal = AbortSignal.timeout(this.deadlineMs);
    try {
      return await operation({ signal, timeoutMs: this.deadlineMs, maxRetries: 0 });
    } catch (error) {
      throw sanitizeError(error, signal);
    }
  }

  private async readDevices(options: ReadOptions): Promise<DirectoryDevice[]> {
    const { rows } = await readPages(() => this.client.devices.list({ perPage: 100 }, options), true);
    const devices = new Map<string, DirectoryDevice>();
    for (const row of rows) {
      const value = object(row);
      const id = identifier(value?.id);
      if (!value || !id || devices.has(id)) throw new AppError(502, "FUNNELCHAT_AMBIGUOUS_DEVICES", "El directorio de dispositivos no es inequívoco");
      const phone = text(value.normalized_number) ?? text(value.number);
      devices.set(id, {
        id,
        alias: text(value.alias),
        phoneLast4: phone?.replace(/\D/gu, "").match(/\d{4}$/u)?.[0] ?? null,
        connected: value.connected === 1 || value.connected === true ? true
          : value.connected === 0 || value.connected === false ? false : null,
        provider: identifier(value.provider) ?? null,
      });
    }
    return [...devices.values()];
  }

  listDevices(): Promise<DirectoryDevice[]> {
    return this.read((options) => this.readDevices(options));
  }

  readGroupCatalog(externalDeviceId: string | null): Promise<GroupCatalog> {
    return this.read(async (options) => {
      const deviceId = identifier(externalDeviceId);
      if (!deviceId) throw new AppError(409, "FUNNELCHAT_DEVICE_ID_REQUIRED", "La conexión no tiene dispositivo externo");
      const device = (await this.readDevices(options)).find(({ id }) => id === deviceId);
      if (!device) throw new AppError(409, "FUNNELCHAT_DEVICE_NOT_FOUND", "El dispositivo no pertenece al directorio de esta clave");

      const { rows, pageCount } = await readPages(() => this.client.groups.list({
        deviceId, perPage: 100, orderBy: "id", orderByMethod: "asc",
      }, options));
      const unique = new Map<string, RemoteGroup>();
      const ids = new Set<string>();
      const uids = new Set<string>();
      const duplicateIds = new Set<string>();
      const duplicateUids = new Set<string>();
      let duplicatesRemoved = 0;
      for (const row of rows) {
        const value = object(row);
        const camelDevice = identifier(value?.deviceId);
        const snakeDevice = identifier(value?.device_id);
        const groupDeviceId = camelDevice ?? snakeDevice;
        if (!groupDeviceId || (camelDevice && snakeDevice && camelDevice !== snakeDevice)) {
          throw new AppError(502, "FUNNELCHAT_UNVERIFIED_GROUP_DEVICE", "El catálogo contiene grupos de dispositivo indeterminado");
        }
        if (groupDeviceId !== deviceId) {
          throw new AppError(502, "FUNNELCHAT_DEVICE_FILTER_MISMATCH", "Funnelchat devolvió grupos de otro dispositivo");
        }
        const id = identifier(value?.id);
        const uid = text(value?.uid, 255);
        const name = text(value?.name);
        if (!id || !uid || !name) throw new AppError(502, "FUNNELCHAT_INVALID_GROUP_RESPONSE", "Funnelchat devolvió una identidad de grupo incompleta");
        if (ids.has(id)) duplicateIds.add(id);
        if (uids.has(uid)) duplicateUids.add(uid);
        ids.add(id);
        uids.add(uid);
        const key = JSON.stringify([id, uid]);
        if (unique.has(key)) duplicatesRemoved += 1;
        else unique.set(key, { id, uid, name });
      }
      const groups = [...unique.values()];
      const warnings: string[] = [];
      if (device.connected !== true) warnings.push("FUNNELCHAT_DEVICE_CONNECTION_UNCONFIRMED");
      if (groups.length === 0) warnings.push("EMPTY_REMOTE_CATALOG");
      if (duplicateIds.size > 0) warnings.push("REMOTE_DUPLICATE_ID");
      if (duplicateUids.size > 0) warnings.push("REMOTE_DUPLICATE_UID");
      return {
        device, deviceValidated: true, groups, complete: true, pageCount, rawCount: rows.length,
        normalizedCount: groups.length, duplicatesRemoved, warnings, duplicateIds, duplicateUids,
      };
    });
  }
}
