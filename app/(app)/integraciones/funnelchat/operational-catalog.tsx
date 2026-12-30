"use client";

import { useEffect, useRef, useState } from "react";
import { apiClient, type OperationalCatalog } from "@/lib/api/client";
import styles from "./funnelchat.module.css";

const states = {
  CONFLICT: "Conflicto de identidad o pertenencia",
  OWNERSHIP_CONFLICT: "Conflicto de pertenencia",
  CONFIRMED: "Pertenencia confirmada",
  SUGGESTED: "Sugerencia por nombre",
  REVIEW_REQUIRED: "Requiere revisión",
  UNASSIGNED: "Sin asignar",
};

export function OperationalGroupCatalog({ connectionId }: { connectionId: string }) {
  const [catalog, setCatalog] = useState<OperationalCatalog>();
  const [search, setSearch] = useState("");
  const [registration, setRegistration] = useState("");
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [review, setReview] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const saving = useRef(false);
  useEffect(() => () => request.current?.abort(), []);

  async function preview() {
    if (request.current || saving.current) return;
    const current = new AbortController();
    request.current = current;
    setBusy(true);
    setError("");
    setMessage("");
    setChoices({});
    setReview(false);
    setConfirmed(false);
    setCatalog(undefined);
    try {
      const { data } = await apiClient.previewOperationalGroups(connectionId, current.signal);
      if (!current.signal.aborted && data.connectionId === connectionId) setCatalog(data);
    } catch (error) {
      if (!current.signal.aborted) setError(error instanceof Error ? error.message : "No se pudo consultar Funnelchat.");
    } finally {
      if (!current.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  const rows = catalog?.rows.filter((row) =>
    (!registration || row.registration === registration) &&
    [row.name, row.uid, row.parsed?.campaign, row.parsed?.lineCode].some((value) =>
      value?.toLowerCase().includes(search.trim().toLowerCase()))) ?? [];
  const selected = (catalog?.rows ?? []).flatMap((row) =>
    Object.hasOwn(choices, row.uid) && row.name ? [{ row, name: row.name, lineId: choices[row.uid] }] : []);
  const valid = selected.length > 0 && selected.every(({ row, lineId }) => row.targetLineIds.includes(lineId));
  function toggle(uid: string, lineId: string) {
    setChoices((current) => {
      const next = { ...current };
      if (Object.hasOwn(next, uid)) delete next[uid];
      else if (Object.keys(next).length < 10) next[uid] = lineId;
      return next;
    });
    setConfirmed(false);
  }
  const lineName = (id: string | null) => catalog?.lines.find((line) => line.id === id)?.name ?? "—";

  async function link() {
    if (!catalog?.linkingEnabled || !valid || !confirmed || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const { data } = await apiClient.linkOperationalGroups(connectionId, selected.map(({ row, name, lineId }) => ({ uid: row.uid, name, lineId })));
      const count = data.filter(({ result }) => result === "LINKED").length;
      setMessage(`${count} vínculos confirmados · ${data.length - count} ya existentes.`);
      const saved = new Set(data.map(({ uid }) => uid));
      setCatalog({ ...catalog, rows: catalog.rows.map((row) => saved.has(row.uid) ? {
        ...row, status: "CONFIRMED", assigned: true, active: row.active ?? true,
        assignedLineId: choices[row.uid], whatsappConfirmed: row.whatsappConfirmed ?? false, targetLineIds: [],
      } : row) });
      setChoices({});
    setReview(false);
      setConfirmed(false);
    } catch (error) {
      setError(error instanceof Error ? error.message : "No se pudo vincular el grupo.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <section className={`card ${styles.stack}`} style={{ padding: "1rem" }} aria-label="Catálogo operativo por línea">
    <div><h2>Catálogo operativo por línea</h2><p>Formato de nombre: TEMA - TIPO DE EVENTO - [FECHA ISO opcional] - GNN - LÍNEA.</p></div>
    <button className="button button-secondary" onClick={() => void preview()} disabled={busy}>{busy ? "Procesando…" : "Consultar catálogo operativo"}</button>
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {catalog && <>
      <p>Conexión física: {catalog.device.alias ?? "Sin alias"} {catalog.device.phoneLast4 && `· número …${catalog.device.phoneLast4}`}</p>
      {!catalog.complete && <p role="status">Vista previa incompleta. Actualízala antes de vincular un grupo.</p>}
      {!catalog.linkingEnabled && <p>Vínculo selectivo deshabilitado.</p>}
      {catalog.registeredOutsideDevice > 0 && <p>{catalog.registeredOutsideDevice} registrados fuera del catálogo visible de este dispositivo.</p>}
      <div className={styles.field}>
        <label>Buscar por grupo, UID o campaña <input value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <label>Registro en Funnelchat <select value={registration} onChange={(event) => setRegistration(event.target.value)}>
          <option value="">Todos</option><option value="REGISTERED">Registrados</option><option value="VISIBLE_UNREGISTERED">No registrados</option>
        </select></label>
      </div>
      {rows.length === 0 ? <p>Sin resultados.</p> : <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%" }} cellPadding={8}>
          <thead><tr><th>Grupo / UID</th><th>Registro</th><th>Campaña · Evento · Fecha · Grupo</th><th>Línea</th><th>Activo</th><th>Confirmado para WhatsApp real</th><th>Acción</th></tr></thead>
          <tbody>{rows.map((row) => <tr key={row.uid}>
            <td>{row.name ?? "Sin nombre"}<br /><small>{row.uid}</small></td>
            <td>{row.registration === "REGISTERED" ? "Registrado" : "No registrado"}</td>
            <td>{row.parsed ? `${row.parsed.campaign} · ${row.parsed.eventType}${row.parsed.date ? ` · ${row.parsed.date}` : ""} · G${row.parsed.groupNumber}` : "Nombre histórico"}</td>
            <td>{states[row.status]}<br />{row.assignedLineId && `Actual: ${lineName(row.assignedLineId)}`}
              {row.suggestedLineId && <><br />Sugerida: {lineName(row.suggestedLineId)}</>}</td>
            <td>{row.active === null ? "—" : row.active ? "Sí" : "No"}</td>
            <td>{row.whatsappConfirmed === null ? "—" : row.whatsappConfirmed ? "Sí" : "No"}</td>
            <td>{catalog.linkingEnabled && row.name && !row.assigned && row.targetLineIds.length > 0 &&
              <label><input type="checkbox" aria-label={`Seleccionar ${row.name}`} checked={Object.hasOwn(choices, row.uid)}
                disabled={busy || review || (!Object.hasOwn(choices, row.uid) && selected.length >= 10)}
                onChange={() => toggle(row.uid, row.targetLineIds.length === 1 ? row.targetLineIds[0] : "")} /> Seleccionar</label>}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {selected.length > 0 && <button className="button button-secondary" disabled={busy || review}
        onClick={() => setReview(true)}>Revisar {selected.length} seleccionados</button>}
      {review && <fieldset className={styles.field}>
        <legend>Revisar vínculos locales</legend>
        <p>Conexión: {catalog.device.alias ?? connectionId} · {connectionId}</p>
        <ul>{selected.map(({ row, name, lineId }) => <li key={row.uid}>
          <strong>{name}</strong> · UID {row.uid}
          <label>Línea operativa <select value={lineId} disabled={busy} onChange={(event) => {
            setChoices({ ...choices, [row.uid]: event.target.value }); setConfirmed(false);
          }}>
            <option value="">Seleccionar línea</option>
            {row.targetLineIds.map((id) => <option key={id} value={id}>{lineName(id)}</option>)}
          </select></label>
        </li>)}</ul>
        <label><input type="checkbox" checked={confirmed} disabled={busy || !valid} onChange={(event) => setConfirmed(event.target.checked)} /> Confirmo estas asignaciones al directorio local.</label>
        <button className="button button-primary" onClick={() => void link()} disabled={busy || !confirmed || !valid}>Vincular grupos seleccionados</button>
        <button className="button button-secondary" disabled={busy} onClick={() => { setReview(false); setConfirmed(false); }}>Volver a la selección</button>
      </fieldset>}
    </>}
  </section>;
}
