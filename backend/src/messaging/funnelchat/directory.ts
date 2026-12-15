import { APIConnectionError, APIConnectionTimeoutError, APIError } from "@funnelchat-hq/sdk";
import { AppError } from "../../domain/errors.js";

export interface DirectoryDevice {
  id: string;
  alias: string | null;
  phoneLast4: string | null;
  connected: boolean | null;
  provider: string | null;
}

interface RegisteredGroup {
  uid: string;
  name: string | null;
  registeredGroupId: string;
  registeredDeviceId: string | null;
  status: string | number | null;
  type: string | null;
}

export interface RemoteGroup {
  uid: string;
  name: string | null;
  visibleFromConnection: true;
  queriedDeviceId: string;
  registrationStatus: "REGISTERED" | "VISIBLE_UNREGISTERED";
  registeredGroupId: string | null;
  registeredDeviceId: string | null;
  status: string | number | null;
  type: string | null;
}

export interface GroupCatalog {
  device: DirectoryDevice;
  deviceValidated: true;
  groups: RemoteGroup[];
  registeredNotVisible: Pick<RegisteredGroup, "uid" | "registeredGroupId">[];
  complete: boolean;
  pageCount: number;
  registeredPageCount: number;
  rawCount: number;
  registeredTotal: number;
  warnings: string[];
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
  groups: {
    listByDevice(deviceId: string, query: { page: number; pageSize: number }, options: ReadOptions): PromiseLike<DirectoryPage>;
    list(query: { perPage: number; orderBy: "id"; orderByMethod: "asc" }, options: ReadOptions): PromiseLike<DirectoryPage>;
  };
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

class IncompleteCatalog extends AppError {
  constructor(code = "FUNNELCHAT_INCOMPLETE_CATALOG") {
    super(502, code, "No se pudo confirmar la completitud del catálogo");
  }
}

function groupUid(value: unknown): string {
  const uid = text(value, 255);
  if (!uid || uid !== value) throw new IncompleteCatalog("FUNNELCHAT_INVALID_GROUP_UID");
  return uid;
}

function addGroup<T>(groups: Map<string, T>, uid: string, group: T): void {
  if (groups.has(uid)) throw new IncompleteCatalog("REMOTE_DUPLICATE_UID");
  groups.set(uid, group);
}

function registeredGroup(row: unknown): RegisteredGroup {
  const value = object(row);
  const uid = groupUid(value?.uid);
  const registeredGroupId = identifier(value?.id);
  if (!registeredGroupId) throw new IncompleteCatalog("FUNNELCHAT_INVALID_GROUP_RESPONSE");

  const camel = value?.deviceId;
  const snake = value?.device_id;
  const camelId = identifier(camel);
  const snakeId = identifier(snake);
  if ((camel != null && !camelId) || (snake != null && !snakeId) ||
      (camelId && snakeId && camelId !== snakeId)) {
    throw new IncompleteCatalog("FUNNELCHAT_UNVERIFIED_GROUP_DEVICE");
  }
  const status = value?.status;
  return {
    uid, name: text(value?.name), registeredGroupId, registeredDeviceId: camelId ?? snakeId ?? null,
    status: typeof status === "number" && Number.isFinite(status) ? status : text(status),
    type: text(value?.type),
  };
}

// The pinned spec declares numbered pages with totals for these endpoints.
// Only devices.list also permits a bare array. The SDK may otherwise stop
// early on an empty page, so verify numbering and counts independently.
async function readPages(start: () => PromiseLike<DirectoryPage>, allowDeviceArray = false) {
  const rows: unknown[] = [];
  let page = await start();
  let expected: { total: number; last: number; perPage: number } | undefined;
  for (let pageCount = 1; pageCount <= MAX_PAGES; pageCount += 1) {
    if (rows.length + page.data.length > MAX_ROWS) throw new IncompleteCatalog();
    if (Array.isArray(page.body)) {
      if (!allowDeviceArray || pageCount !== 1 || page.body.length !== page.data.length) throw new IncompleteCatalog();
      return { rows: [...page.data], pageCount };
    }
    const body = object(page.body);
    const meta = object(body?.meta);
    if (!Array.isArray(body?.data) || !meta || body.data.length !== page.data.length) throw new IncompleteCatalog();
    const current = integer(meta.current_page);
    const last = integer(meta.last_page);
    const perPage = integer(meta.per_page);
    const total = integer(meta.total);
    if (current !== pageCount || last === undefined || last < current ||
        perPage === undefined || perPage === 0 || total === undefined ||
        last !== Math.max(1, Math.ceil(total / perPage))) throw new IncompleteCatalog();
    if (expected && (total !== expected.total || last !== expected.last || perPage !== expected.perPage)) throw new IncompleteCatalog();
    expected = { total, last, perPage };
    if (page.data.length !== Math.min(perPage, total - rows.length)) throw new IncompleteCatalog();
    rows.push(...page.data);
    const next = page.nextPageQuery();
    const link = object(body.links)?.next;
    if (link !== undefined && (link !== null && (typeof link !== "string" || !link))) throw new IncompleteCatalog();
    if (current === last) {
      if (next || link || rows.length !== total) throw new IncompleteCatalog();
      return { rows, pageCount };
    }
    if (link === null || integer(next?.page) !== current + 1 || pageCount === MAX_PAGES) throw new IncompleteCatalog();
    page = await page.getNextPage();
  }
  throw new IncompleteCatalog();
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

      const warnings = device.connected === true ? [] : ["FUNNELCHAT_DEVICE_CONNECTION_UNCONFIRMED"];
      const catalog: GroupCatalog = {
        device, deviceValidated: true, groups: [], registeredNotVisible: [], complete: false,
        pageCount: 0, registeredPageCount: 0, rawCount: 0, registeredTotal: 0, warnings,
      };
      let source = "VISIBLE_CATALOG";
      try {
        const visible = await readPages(() => this.client.groups.listByDevice(deviceId, {
          page: 1, pageSize: 100,
        }, options));
        catalog.pageCount = visible.pageCount;
        catalog.rawCount = visible.rows.length;
        const visibleByUid = new Map<string, string | null>();
        for (const row of visible.rows) {
          const value = object(row);
          const uid = groupUid(value?.uid);
          addGroup(visibleByUid, uid, text(value?.name));
        }

        source = "REGISTERED_CATALOG";
        // Scope visibility to the validated device path. The workspace list enriches
        // those UIDs only, since its device association can refer to another device.
        const registered = await readPages(() => this.client.groups.list({
          perPage: 100, orderBy: "id", orderByMethod: "asc",
        }, options));
        catalog.registeredPageCount = registered.pageCount;
        catalog.registeredTotal = registered.rows.length;
        const registeredByUid = new Map<string, RegisteredGroup>();
        const registeredIds = new Set<string>();
        for (const row of registered.rows) {
          const group = registeredGroup(row);
          addGroup(registeredByUid, group.uid, group);
          if (registeredIds.has(group.registeredGroupId)) throw new IncompleteCatalog("REMOTE_DUPLICATE_ID");
          registeredIds.add(group.registeredGroupId);
        }

        catalog.groups = [...visibleByUid].map(([uid, name]) => {
          const registration = registeredByUid.get(uid);
          return {
            uid, name: name ?? registration?.name ?? null, visibleFromConnection: true, queriedDeviceId: deviceId,
            registrationStatus: registration ? "REGISTERED" : "VISIBLE_UNREGISTERED",
            registeredGroupId: registration?.registeredGroupId ?? null,
            registeredDeviceId: registration?.registeredDeviceId ?? null,
            status: registration?.status ?? null,
            type: registration?.type ?? null,
          };
        });
        catalog.registeredNotVisible = [...registeredByUid.values()]
          .filter(({ uid }) => !visibleByUid.has(uid))
          .map(({ uid, registeredGroupId }) => ({ uid, registeredGroupId }));
        if (catalog.groups.length === 0) warnings.push("EMPTY_REMOTE_CATALOG");
        catalog.complete = true;
      } catch (error) {
        if (!(error instanceof IncompleteCatalog)) throw error;
        warnings.push(source, error.code);
      }
      return catalog;
    });
  }
}
