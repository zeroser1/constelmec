import { useState, type ReactNode } from 'react';
import { serviceClock, useServiceInbox, type InboxEntry } from '../hooks/useServiceFollowUp';

const labels = { incident: 'Avería sin revisar', unassigned: 'Orden sin técnico', unscheduled: 'Visita sin programar', fault: 'Falla pendiente', follow_up: 'Seguimiento pendiente' };
const actions = { incident: 'Revisar averías', unassigned: 'Asignar técnico', unscheduled: 'Programar visita', fault: 'Registrar resultado', follow_up: 'Editar próximo paso' };

function pendingFor(iso: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return 'Hace instantes';
  if (minutes < 60) return 'Hace ' + minutes + ' min';
  if (minutes < 1440) return 'Hace ' + Math.floor(minutes / 60) + ' h';
  const days = Math.floor(minutes / 1440);
  return 'Hace ' + days + (days === 1 ? ' día' : ' días');
}

export default function ServiceInbox({ companyId, onIncidents, renderOrderAction }: {
  companyId?: string; onIncidents: (companyId: string) => void; renderOrderAction: (entry: InboxEntry) => ReactNode;
}) {
  const inbox = useServiceInbox();
  const [open, setOpen] = useState<string | null>(null);
  const entries = (inbox.data ?? []).filter(entry => !companyId || entry.company_id === companyId);

  return <section className="service-overview service-inbox" aria-labelledby="service-inbox-title">
    <h2 id="service-inbox-title">Requiere atención</h2>
    {inbox.isPending && <p role="status">Buscando pendientes…</p>}
    {inbox.isError && <p role="alert">No se pudieron consultar los pendientes. <button className="work-action" onClick={() => void inbox.refetch()}>Reintentar</button></p>}
    {inbox.isSuccess && !entries.length && <p>No hay pendientes para revisar.</p>}
    {entries.map(entry => {
      const key = entry.kind + (entry.order_id ?? entry.incident_id ?? entry.gate_id);
      const expanded = open === key;
      return <article key={key} className="service-inbox-row">
        <div><strong>{entry.gate_code} · {labels[entry.kind]}</strong><p>{entry.title}</p>
          {entry.since && <small>{pendingFor(entry.since)} · <time dateTime={entry.since}>{serviceClock.format(new Date(entry.since))}</time></small>}
        </div>
        <button type="button" className="work-action" aria-expanded={entry.kind === 'incident' ? undefined : expanded}
          onClick={() => entry.kind === 'incident' ? onIncidents(entry.company_id) : setOpen(expanded ? null : key)}>
          {expanded ? 'Cerrar' : actions[entry.kind]}
        </button>
        {expanded && <div className="service-inbox-detail">{renderOrderAction(entry)}</div>}
      </article>;
    })}
  </section>;
}
