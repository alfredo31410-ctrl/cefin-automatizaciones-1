"use client";

import Link from "next/link";
import { use, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { mapAutomation, useApp } from "@/components/app-provider";
import { LinePill, LoadingState, StatusBadge, TriggerStatusBadge, TypeBadge } from "@/components/ui";
import { getNextTrigger, sortTriggers } from "@/lib/domain/automation";
import { apiClient, type ApiAutomation } from "@/lib/api/client";
import { formatDateTime } from "@/lib/domain/date";

export default function AutomationDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const { database, selectedLine, selectedLineId, loading, saving, canWriteSelectedLine, selectLine, duplicateAutomation, togglePause, cancelAutomation, simulateTrigger } = useApp();
  const [menuOpen, setMenuOpen] = useState(false);
  const stored = database?.automations.find((item) => item.id === id);
  const [live, setLive] = useState<ApiAutomation>();
  const [refreshError, setRefreshError] = useState(false);
  const real = stored?.realDelivery === true && stored.lineId === selectedLineId;
  useEffect(() => {
    if (!real) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const { data } = await apiClient.getAutomation(id, controller.signal);
        if (controller.signal.aborted) return;
        setLive(data);
        setRefreshError(false);
      } catch {
        if (!controller.signal.aborted) setRefreshError(true);
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void update(), 5000);
    }
    void update();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, real]);
  if (loading || !database || !selectedLine) return <div className="page"><LoadingState /></div>;
  const automation = real && live?.id === id && stored && live.updatedAt >= stored.updatedAt ? mapAutomation(live) : stored;
  if (!automation) return <div className="page"><div className="card empty-state"><strong>Automatización no encontrada</strong><Link className="button button-secondary" href="/automatizaciones">Volver al listado</Link></div></div>;
  const owner = database.lines.find((line) => line.id === automation.lineId);
  if (automation.lineId !== selectedLineId) return <div className="page"><div className="card line-mismatch"><span className="empty-icon" aria-hidden>↔</span><div><strong>Esta automatización pertenece a {owner?.name ?? "otra línea"}.</strong><p>El contexto activo es {selectedLine.name}. No mostramos datos de otra línea dentro del contexto actual.</p></div>{owner?.active ? <button className="button button-primary" onClick={() => void selectLine(owner.id)}>Cambiar a {owner.name}</button> : <Link className="button button-secondary" href="/lineas">La línea está inactiva</Link>}</div></div>;

  const groups = automation.groupIds.map((groupId) => database.groups.find((group) => group.id === groupId && group.lineId === automation.lineId)).filter(Boolean);
  const triggers = sortTriggers(automation.triggers);
  const next = getNextTrigger(automation);
  const first = triggers[0];
  const last = triggers.at(-1);
  const canToggle = ["ACTIVE", "SCHEDULED", "PAUSED"].includes(automation.status);
  const canCancel = !["COMPLETED", "CANCELLED"].includes(automation.status) && !(real && automation.status === "ERROR");
  async function duplicate() { const nextId = await duplicateAutomation(id); router.push(`/automatizaciones/${nextId}`); }
  async function cancel() { if (window.confirm("¿Cancelar esta automatización y sus disparos pendientes?")) await cancelAutomation(id); }

  return <div className="page">
    <header className="detail-header"><div><Link className="back-link" href="/automatizaciones">← Volver a automatizaciones</Link><div className="detail-title"><h1>{automation.name}</h1><TypeBadge type={automation.type} /><StatusBadge status={automation.status} /></div><p>Actualizada {formatDateTime(automation.updatedAt, "long")}</p><LinePill name={selectedLine.name} /></div>{canWriteSelectedLine && <div className="detail-actions">{!real && <Link className="button button-secondary" href={`/automatizaciones/${id}/editar`}>Editar</Link>}<button className="button button-secondary" onClick={() => void duplicate()} disabled={saving}>Duplicar</button>{canToggle && <button className="button button-primary" onClick={() => void togglePause(id)} disabled={saving}>{automation.status === "PAUSED" ? "Reactivar" : "Pausar"}</button>}<div className="more-menu"><button className="button button-icon" aria-label="Más acciones" onClick={() => setMenuOpen(!menuOpen)}>•••</button>{menuOpen && <div>{canCancel ? <button onClick={() => void cancel()}>Cancelar automatización</button> : <span>Sin acciones adicionales</span>}</div>}</div></div>}</header>
    <section className="summary-grid"><article className="card"><small>Grupos</small><strong>{groups.length}</strong><span>incluidos</span></article><article className="card"><small>Disparos</small><strong>{triggers.length}</strong><span>programados</span></article><article className="card"><small>Inicio</small><strong>{formatDateTime(first?.scheduledAt)}</strong><span>primer disparo</span></article><article className="card"><small>Último disparo</small><strong>{formatDateTime(last?.scheduledAt)}</strong><span>fin de secuencia</span></article><article className="card highlight"><small>Próximo disparo</small><strong>{formatDateTime(next?.scheduledAt)}</strong><span>{next ? "pendiente" : "sin pendientes"}</span></article></section>
    <div className="detail-grid"><section><div className="section-heading"><div><h2>Grupos incluidos</h2><p>{groups.length} destinos de {selectedLine.name}.</p></div></div><div className="card included-groups">{groups.map((group) => group && <div key={group.id}><span className="group-avatar">{group.name.split(" ").slice(0, 2).map((word) => word[0]).join("")}</span><span><strong>{group.name}</strong><small>{group.memberCount?.toLocaleString("es-MX")} miembros</small></span><span className="status-badge status-green"><span className="status-dot" />Activo</span></div>)}</div></section>
      <section><div className="section-heading"><div><h2>Timeline de disparos</h2><p>Seguimiento persistido de la secuencia.</p></div></div><div className="card trigger-timeline">{triggers.map((trigger, index) => <article key={trigger.id}><div className="timeline-line"><span>{index + 1}</span></div><div className="timeline-content"><div className="timeline-head"><div><strong>Disparo #{index + 1}</strong><time>{formatDateTime(trigger.scheduledAt, "long")}</time></div><TriggerStatusBadge status={trigger.status} /></div><blockquote>“{trigger.content}”</blockquote>{trigger.attachment && <span className="attachment">📎 {trigger.attachment.name}</span>}{real && !!trigger.deliveries?.length && <ul aria-label="Resultados por grupo">{trigger.deliveries.map((delivery) => <li key={delivery.groupId}>
        {groups.find((group) => group?.id === delivery.groupId)?.name ?? "Grupo registrado"} · {
          ({ CREATED: "Programado", SUBMITTING: "Procesando", ACCEPTED: "Aceptado", PENDING: "Pendiente en Funnelchat",
            COMPLETED: "Acción completada", FAILED: "Fallido", CANCELLED: "Cancelado" })[delivery.status]}
        {delivery.actionId && <small> · Acción {delivery.actionId}</small>}
        {delivery.errorCode && <small> · {delivery.errorCode}</small>}
      </li>)}</ul>}
      {real && trigger.delivery && <p>
        {trigger.delivery.status === "ACCEPTED" ? "Aceptado por Funnelchat" : trigger.delivery.status === "PENDING" ? "Pendiente en Funnelchat" : trigger.delivery.status === "COMPLETED" ? "Acción completada por Funnelchat" : trigger.delivery.status === "FAILED" ? "Operación fallida" : "Preparando envío"}
        {trigger.delivery.actionId && <small> · Acción {trigger.delivery.actionId}</small>}
        {trigger.delivery.errorCode && <small> · {trigger.delivery.errorCode}</small>}
      </p>}{!real && canWriteSelectedLine && trigger.status === "PENDING" && <div className="simulate-actions"><span>Simular resultado:</span><button onClick={() => void simulateTrigger(id, trigger.id, "SENT")}>Marcar enviado</button><button className="danger-text" onClick={() => void simulateTrigger(id, trigger.id, "FAILED")}>Marcar fallido</button></div>}</div></article>)}</div></section>
    </div>
    <div className="simulation-notice"><div><strong>{real ? "WhatsApp real" : "Simulación"}</strong><p>{real ? "Una acción completada indica que Funnelchat terminó el envío. La recepción se comprueba en WhatsApp." : "La simulación no envía mensajes a WhatsApp."}</p>
      {real && refreshError && <p role="status">Por ahora no se pudo actualizar el estado.</p>}</div></div>
  </div>;
}
