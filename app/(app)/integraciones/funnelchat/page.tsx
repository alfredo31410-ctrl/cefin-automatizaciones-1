"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useApp } from "@/components/app-provider";
import { EmptyState, LinePill, LoadingState, PageHeader } from "@/components/ui";
import {
  ApiError, apiClient, type GroupPreview, type MessagingConnection, type MessagingConnectionsResponse,
} from "@/lib/api/client";
import { OperationalGroupCatalog } from "./operational-catalog";
import { PreviewResults } from "./preview-results";
import styles from "./funnelchat.module.css";

const connectionStatus = { ACTIVE: "Activa", INACTIVE: "Inactiva", ERROR: "Con error" };
const oauthStatus = {
  UNAUTHORIZED: "Sin autorización", AUTHORIZING: "Autorizando", AUTHORIZED: "Autorizado",
  REAUTH_REQUIRED: "Requiere autorización", REVOKED: "Revocado", ERROR: "Con error",
};

function requestMessage(error: unknown) {
  if (!(error instanceof ApiError)) return "No fue posible completar la consulta. Intenta de nuevo manualmente.";
  if (error.status === 403) return "Acceso restringido a administradores.";
  if (error.status === 429) {
    const seconds = error.retryAfter && /^\d+$/.test(error.retryAfter) ? Number(error.retryAfter) : null;
    const date = seconds === null && error.retryAfter ? Date.parse(error.retryAfter) : NaN;
    const wait = seconds ?? (Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : null);
    return wait === null ? "Se alcanzó el límite de consultas. Intenta más tarde."
      : `Se alcanzó el límite de consultas. Espera ${wait} s antes de volver a intentarlo.`;
  }
  if (error.status === 504 || error.code === "FUNNELCHAT_TIMEOUT") return "La consulta agotó el tiempo de espera. Intenta de nuevo manualmente.";
  if (error.status === 502) return "Funnelchat no pudo completar la consulta. Intenta de nuevo manualmente.";
  if (error.status === 503) return "La API no respondió a la consulta. Intenta de nuevo manualmente.";
  return "No fue posible completar la consulta.";
}

export default function FunnelchatPage() {
  const { selectedLineId, selectedLine, loading, isAdmin } = useApp();
  return <div className="page">
    <PageHeader title="Integraciones · Funnelchat" action={false} />
    {selectedLine && <LinePill name={selectedLine.name} />}
    <p className={styles.notice}>La vista previa consulta Funnelchat. El vínculo selectivo confirma un solo grupo en el directorio local.</p>
    {loading ? <LoadingState /> : !isAdmin
      ? <EmptyState title="Acceso restringido" description="Esta integración está disponible para administradores." />
      : !selectedLine || !selectedLineId
        ? <EmptyState title="Sin línea seleccionada" description="Selecciona una línea de trabajo activa." />
        : <LineConnections key={selectedLineId} lineId={selectedLineId} />}
  </div>;
}

function LineConnections({ lineId }: { lineId: string }) {
  const router = useRouter();
  const { user } = useApp();
  const [response, setResponse] = useState<MessagingConnectionsResponse>();
  const [failure, setFailure] = useState<{ message: string; restricted: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void apiClient.listMessagingConnections(lineId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setResponse(result);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        router.replace("/login?reason=session");
        return;
      }
      setFailure({ message: requestMessage(error), restricted: error instanceof ApiError && error.status === 403 });
    });
    return () => controller.abort();
  }, [lineId, attempt, router]);

  if (failure) return <div className={styles.stack}>
    <p className="form-error" role="alert">{failure.message}</p>
    {!failure.restricted && <button className="button button-secondary" onClick={() => {
      setFailure(undefined);
      setAttempt(attempt + 1);
    }}>Volver a cargar conexiones</button>}
  </div>;
  if (!response) return <LoadingState />;
  const connections = response.data.filter((row) => row.provider === "FUNNELCHAT");
  const connection = connections.find((row) => row.id === selectedId) ?? connections[0];
  if (!connection) return <EmptyState title="Sin conexión Funnelchat" description="Esta línea aún no tiene una conexión configurada." />;

  return <div className={styles.stack}>
    {connections.length > 1 && <label className={styles.field}>
      Conexión Funnelchat
      <select value={connection.id} onChange={(event) => setSelectedId(event.target.value)}>
        {connections.map((row) => <option key={row.id} value={row.id}>
          {row.connectionType} · {row.externalDeviceIdMasked ?? "Sin dispositivo"} · {connectionStatus[row.status]}
        </option>)}
      </select>
    </label>}
    <ConnectionPreview key={connection.id} connection={connection} enabled={response.capabilities.funnelchatPreview} />
    {response.capabilities.operationalCatalog && connection.status === "ACTIVE" &&
      user?.lineAccess.some((access) => access.lineId === connection.lineId && access.role === "ADMIN") &&
      <OperationalGroupCatalog key={connection.id} connectionId={connection.id} />}
  </div>;
}

function ConnectionPreview({ connection, enabled }: { connection: MessagingConnection; enabled: boolean }) {
  const router = useRouter();
  const request = useRef<AbortController | null>(null);
  const [result, setResult] = useState<GroupPreview>();
  const [updatedAt, setUpdatedAt] = useState<string>();
  const [incomplete, setIncomplete] = useState<GroupPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [restricted, setRestricted] = useState(false);

  useEffect(() => () => request.current?.abort(), []);

  async function refresh() {
    if (!enabled || connection.status !== "ACTIVE" || restricted || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    setIncomplete(undefined);
    try {
      const { data } = await apiClient.previewFunnelchatGroups(connection.id, controller.signal);
      if (controller.signal.aborted) return;
      if (data.connection.id !== connection.id || data.connection.lineId !== connection.lineId) {
        setError("La respuesta no corresponde a la conexión seleccionada.");
        return;
      }
      if (!data.catalog.complete) {
        setIncomplete(data);
        return;
      }
      setResult(data);
      setUpdatedAt(new Date().toLocaleString("es-MX"));
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && [401, 403].includes(failure.status)) {
        setResult(undefined);
        setUpdatedAt(undefined);
        setRestricted(true);
        if (failure.status === 401) {
          router.replace("/login?reason=session");
          return;
        }
      }
      setError(requestMessage(failure));
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  return <>
    <section className={`card ${styles.connection}`} aria-label="Conexión Funnelchat">
      <div>
        <h2>Funnelchat</h2>
        <p>{connection.connectionType} · {connectionStatus[connection.status]}</p>
        <p>Dispositivo: {result?.device.alias || connection.externalDeviceIdMasked || "Sin dispositivo"}</p>
        <p>OAuth MCP: {oauthStatus[connection.authorizationStatus]}</p>
      </div>
      {connection.status === "ACTIVE" && enabled && !restricted && <button className="button button-primary"
        disabled={busy} onClick={() => void refresh()}>
        {busy ? "Consultando…" : result || incomplete ? "Actualizar vista previa" : "Ejecutar vista previa"}
      </button>}
    </section>
    {!enabled && <p className={styles.notice}>Conexión configurada. La vista previa está deshabilitada.</p>}
    {connection.status !== "ACTIVE" && <p className={styles.notice}>La vista previa requiere una conexión activa.</p>}
    {busy && <LoadingState />}
    {error && <p className="form-error" role="alert">{error}{result && " Se conserva el resultado anterior."}</p>}
    {incomplete && <>
      {result && <p className={styles.notice}>La última consulta quedó incompleta. Se conserva el resultado anterior.</p>}
      <PreviewResults preview={incomplete} />
    </>}
    {result && <>
      <p className={styles.timestamp}>Resultado {error || incomplete ? "anterior" : "consultado"} · {updatedAt}</p>
      <PreviewResults preview={result} />
    </>}
  </>;
}
