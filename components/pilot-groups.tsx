"use client";

import { useEffect, useState } from "react";
import { apiClient, type PilotGroup } from "@/lib/api/client";

export function usePilotGroups(lineId?: string) {
  const [snapshot, setSnapshot] = useState<{ lineId: string; data: PilotGroup[]; deliveryEnabled: boolean }>();
  const [failure, setFailure] = useState<{ lineId: string; message: string }>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!lineId) return;
    const controller = new AbortController();
    void apiClient.listPilotGroups(lineId, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setSnapshot({ lineId, ...result });
        setFailure(undefined);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setFailure({ lineId, message: error instanceof Error ? error.message : "No se cargaron los grupos" });
      },
    );
    return () => controller.abort();
  }, [lineId, version]);
  return {
    groups: snapshot?.lineId === lineId ? snapshot?.data : undefined,
    deliveryEnabled: snapshot?.lineId === lineId && snapshot?.deliveryEnabled === true,
    error: failure?.lineId === lineId ? failure?.message : undefined,
    reload: () => setVersion((current) => current + 1),
  };
}

export function PilotGroups({ lineId, canConfirm, visibleIds }: { lineId: string; canConfirm: boolean; visibleIds: string[] }) {
  const { groups, error, reload } = usePilotGroups(lineId);
  const [selected, setSelected] = useState<string[]>([]);
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState("");
  const visible = groups?.filter((group) => visibleIds.includes(group.id)) ?? [];
  const targets = visible.filter((item) => item.confirmable && selected.includes(item.id));
  async function confirm() {
    if (!targets.length || !review || saving) return;
    setSaving(true);
    setResult("");
    try {
      const { data } = await apiClient.confirmSelectedPilotGroups(lineId, targets.map(({ id }) => id));
      setResult(data.map((item) => `${targets.find(({ id }) => id === item.groupId)?.name ?? "Grupo"}: ${item.ok ? "confirmado para WhatsApp" : item.message}`).join(" · "));
      setSelected([]);
      setReview(false);
      reload();
    } catch (error) {
      setResult(error instanceof Error ? error.message : "No se pudo confirmar el grupo.");
    } finally {
      setSaving(false);
    }
  }
  return <section className="card form-section">
    <div className="form-section-content">
      <h2>Grupos registrados para el piloto</h2>
      {error ? <p role="alert">{error}</p> : !groups ? <p>Cargando grupos registrados…</p>
        : visible.length === 0 ? <p>No hay grupos registrados para estos filtros.</p>
          : <ul>{visible.map((item) => <li key={item.id}>
            <label>{canConfirm && item.confirmable && <input type="checkbox" checked={selected.includes(item.id)}
              disabled={saving || review || (!selected.includes(item.id) && targets.length >= 2)}
              onChange={(event) => setSelected(event.target.checked ? [...targets.map(({ id }) => id), item.id] : selected.filter((id) => id !== item.id))} />}
              {item.name} · {item.active ? "Activo" : "Inactivo"} · {item.confirmed ? "Confirmado para WhatsApp" : "Sin aprobación de WhatsApp"}
            </label>
          </li>)}</ul>}
      {canConfirm && targets.length > 0 && (review ? <div>
        <p>Verificar registro y administración de WhatsApp en CEFIN para {targets.map(({ name }) => name).join(", ")}.</p>
        <button className="button button-primary" disabled={saving} onClick={() => void confirm()}>Confirmar para envío real</button>
        <button className="button button-secondary" disabled={saving} onClick={() => setReview(false)}>Volver</button>
      </div> : <button className="button button-secondary" onClick={() => setReview(true)}>Revisar {targets.length} grupos</button>)}
      {result && <p role="status">{result}</p>}
    </div>
  </section>;
}
