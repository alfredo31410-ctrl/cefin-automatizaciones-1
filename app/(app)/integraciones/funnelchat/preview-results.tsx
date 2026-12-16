import { useState } from "react";
import { EmptyState } from "@/components/ui";
import type { GroupPreview, PreviewClassification, PreviewRegistration } from "@/lib/api/client";
import styles from "./funnelchat.module.css";

const classifications: Record<PreviewClassification, string> = {
  EXACT_MATCH: "Exactos", NEW: "Nuevos", POSSIBLE_MATCH: "Posibles",
  CONFLICT: "Conflictos", REMOTE_MISSING: "Ausentes",
};

const registrations: Record<PreviewRegistration, string> = {
  REGISTERED: "Registrado", VISIBLE_UNREGISTERED: "Sin registro",
};

const reasons: Record<string, string> = {
  MATCH_EXTERNAL_UID: "Coincide el UID del grupo.",
  MATCH_EXTERNAL_ID: "Coincide el ID registrado.",
  MATCH_EXTERNAL_ID_AND_UID: "Coinciden el UID y el ID registrado.",
  POSSIBLE_LEGACY_EXTERNAL_ID: "Coincide el identificador histórico.",
  POSSIBLE_NORMALIZED_NAME: "Coincide el nombre normalizado.",
  CONFLICT_OTHER_CONNECTION: "La identidad está asociada a otra conexión.",
  CONFLICT_UNBOUND_PROVIDER_IDENTITY: "Hay una identidad de proveedor en un grupo sin conexión.",
  CONFLICT_ID_UID_DIFFERENT_ROWS: "El UID y el ID registrado apuntan a filas distintas.",
  CONFLICT_MULTIPLE_LOCAL_CANDIDATES: "Hay varios candidatos locales.",
  CONFLICT_STORED_IDENTITY_MISMATCH: "Las identidades local y remota se contradicen.",
  NO_LOCAL_MATCH: "Sin coincidencias locales.",
  REMOTE_NOT_FOUND: "Ausente del catálogo visible.",
};

const warnings: Record<string, string> = {
  EMPTY_REMOTE_CATALOG: "El catálogo visible está vacío.",
  FUNNELCHAT_DEVICE_CONNECTION_UNCONFIRMED: "La conexión del dispositivo no está confirmada.",
  VISIBLE_CATALOG: "Origen de la advertencia: catálogo visible.",
  REGISTERED_CATALOG: "Origen de la advertencia: catálogo registrado.",
  FUNNELCHAT_INCOMPLETE_CATALOG: "La paginación o los totales del catálogo son inconsistentes.",
  FUNNELCHAT_INVALID_GROUP_UID: "El catálogo contiene un UID inválido o ausente.",
  REMOTE_DUPLICATE_UID: "El catálogo contiene UID duplicados.",
  REMOTE_DUPLICATE_ID: "El catálogo contiene IDs registrados duplicados.",
};

function diagnostic(code: string, labels: Record<string, string>) {
  const label = Object.hasOwn(labels, code) ? labels[code] : "Detalle adicional";
  return /^[A-Z0-9_]{1,100}$/.test(code) ? `${label} (${code})` : label;
}

const pageSize = 25;
const normalize = (name: string) => name.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();

export function PreviewResults({ preview }: { preview: GroupPreview }) {
  const [search, setSearch] = useState("");
  const [classification, setClassification] = useState("");
  const [registration, setRegistration] = useState("");
  const [page, setPage] = useState(1);
  const { catalog, summary, safeToApply } = preview;
  const term = normalize(search);
  const filtered = catalog.complete ? preview.items.filter((item) =>
    (!classification || item.classification === classification) &&
    (!registration || item.remote?.registrationStatus === registration) &&
    (!term || (item.remote?.name && normalize(item.remote.name).includes(term)) ||
      item.candidates.some((candidate) => normalize(candidate.name).includes(term)))) : [];
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pages);
  const visible = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const review = [
    !catalog.complete && "El catálogo está incompleto.",
    catalog.complete && summary.remoteVisibleTotal === 0 && "El catálogo visible está vacío.",
    preview.device.connected !== true && "La conexión del dispositivo no está confirmada.",
    summary.visibleUnregistered > 0 && `${summary.visibleUnregistered} grupos visibles sin registro.`,
    summary.registeredNotVisibleRelevant > 0 && `${summary.registeredNotVisibleRelevant} registros vinculados fuera del catálogo visible.`,
    summary.possibleMatches > 0 && `${summary.possibleMatches} posibles coincidencias.`,
    summary.conflicts > 0 && `${summary.conflicts} conflictos de matching.`,
    summary.remoteMissing > 0 && `${summary.remoteMissing} grupos locales ausentes.`,
  ].filter(Boolean);

  return <div className={styles.stack}>
    <section className={`card ${styles.panel}`} aria-label="Resumen del preview">
      <h2>Catálogo</h2>
      <p>{catalog.complete ? "Catálogo completo" : "Catálogo incompleto · Conteos pendientes de verificar"}</p>
      {catalog.complete && <dl className={styles.metrics}>
        {([
          ["Visibles", summary.remoteVisibleTotal], ["Registrados", summary.registeredTotal],
          ["Registrados visibles", summary.registeredVisible], ["Sin registro", summary.visibleUnregistered],
          ["Registrados fuera del catálogo visible", summary.registeredNotVisible],
          ["Exactos", summary.exactMatches], ["Nuevos", summary.newGroups], ["Posibles", summary.possibleMatches],
          ["Conflictos", summary.conflicts], ["Ausentes", summary.remoteMissing],
        ] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>}
    </section>
    <section className={styles.notice}>
      <strong>{safeToApply ? "La vista previa pasó las comprobaciones" : "La vista previa requiere revisión"}</strong>
      {(review.length > 0 || catalog.warnings.length > 0) && <ul>
        {review.map((reason) => <li key={String(reason)}>{reason}</li>)}
        {catalog.warnings.map((code, index) => <li key={`${code}-${index}`}>{diagnostic(code, warnings)}</li>)}
      </ul>}
    </section>
    {catalog.complete && <>
      <section className={`card filters ${styles.filters}`} aria-label="Filtros de grupos">
        <label className={styles.field}>Buscar grupo<input type="search" value={search}
          onChange={(event) => { setSearch(event.target.value); setPage(1); }} /></label>
        <label className={styles.field}>Clasificación<select value={classification}
          onChange={(event) => { setClassification(event.target.value); setPage(1); }}>
          <option value="">Todas</option>
          {Object.entries(classifications).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label className={styles.field}>Registro en Funnelchat<select value={registration}
          onChange={(event) => { setRegistration(event.target.value); setPage(1); }}>
          <option value="">Todos</option>
          {Object.entries(registrations).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <span className="result-count" aria-live="polite">{filtered.length} resultados</span>
      </section>
      {visible.length === 0 ? <EmptyState title="Sin resultados" description="No hay grupos que coincidan con los filtros." />
        : <section className={`card ${styles.list}`} aria-label="Grupos de la vista previa">
          {visible.map((item) => <details className={styles.row} key={
            item.remote ? `remote-${item.remote.uid}` : `local-${item.candidates[0]?.id}`
          }>
            <summary>
              <span className={styles.rowName}>{item.remote?.name ?? item.candidates[0]?.name ?? "Grupo sin nombre"}</span>
              <span className={styles.badges}>
                <span className="status-badge status-neutral">{classifications[item.classification]}</span>
                <span className="status-badge status-neutral">{item.remote
                  ? registrations[item.remote.registrationStatus] : "Ausente del catálogo visible"}</span>
              </span>
            </summary>
            <div className={styles.details}>
              {item.reasons.length > 0 && <ul>
                {item.reasons.map((code) => <li key={code}>{diagnostic(code, reasons)}</li>)}
              </ul>}
              {item.candidates.map((candidate) => <p key={candidate.id}>
                <strong>{candidate.name}</strong> · {candidate.automationCount} automatizaciones · {candidate.activeAutomationCount} activas
              </p>)}
            </div>
          </details>)}
        </section>}
      {pages > 1 && <nav className={styles.pagination} aria-label="Páginas de resultados">
        <button className="button button-secondary" disabled={currentPage === 1}
          onClick={() => setPage(currentPage - 1)}>Anterior</button>
        <span>Página {currentPage} de {pages}</span>
        <button className="button button-secondary" disabled={currentPage === pages}
          onClick={() => setPage(currentPage + 1)}>Siguiente</button>
      </nav>}
    </>}
  </div>;
}
