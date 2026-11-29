import './incidents.css';
import { useState, useRef } from 'react';
import { AlertTriangle, CheckCircle, Link, XCircle } from 'lucide-react';
import { useCustomerIncidents, useAdminIncidents, useTechIncidents, useIncidentMutations, useRealGates } from './hooks/useRealData';
import type { AdminIncident, CustomerIncident, IncidentStatus, RealGate } from './lib/types';

type Props =
  | { role: 'customer'; companyId: string; userId: string; gates?: RealGate[] }
  | { role: 'admin';    companyId: string; userId: string; gates?: RealGate[] }
  | { role: 'tech';     companyId: string; userId: string; gates?: RealGate[] };

const statusLabel: Record<IncidentStatus, string> = {
  open: 'Abierto',
  acknowledged: 'Reconocida',
  linked: 'Vinculada',
  closed: 'Cerrado',
};

const statusClass: Record<IncidentStatus, string> = {
  open: 'inc-badge--open',
  acknowledged: 'inc-badge--ack',
  linked: 'inc-badge--linked',
  closed: 'inc-badge--closed',
};

function StatusBadge({ status }: { status: IncidentStatus }) {
  return <span className={`inc-badge ${statusClass[status]}`}>{statusLabel[status]}</span>;
}

function IncidentRow({ incident }: { incident: CustomerIncident }) {
  const d = new Date(incident.created_at).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  return (
    <div className="inc-row">
      <div className="inc-row-top">
        <span className="inc-gate">{incident.gate_code}</span>
        <StatusBadge status={incident.status} />
        <span className="inc-date">{d}</span>
      </div>
      <div className="inc-title">{incident.title}</div>
    </div>
  );
}

function CustomerView({ companyId }: { companyId: string }) {
  const [gateId, setGateId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [submitted, setSubmitted] = useState(false);
  // One key per logical operation; persists across retries, resets after success.
  const idemKeyRef = useRef(crypto.randomUUID());

  const gatesQ = useRealGates(companyId);
  const gates = gatesQ.data ?? [];
  const incidentsQ = useCustomerIncidents(companyId);
  const { createIncident } = useIncidentMutations(companyId);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gateId || !title.trim() || !description.trim()) return;
    await createIncident.mutateAsync({
      gateId,
      title,
      description,
      idempotencyKey: idemKeyRef.current,
    });
    setGateId('');
    setTitle('');
    setDescription('');
    idemKeyRef.current = crypto.randomUUID(); // new key for next operation
    setSubmitted(true);
    setTimeout(() => setSubmitted(false), 4000);
  };

  return (
    <div className="inc-panel">
      <section className="inc-section">
        <h2 className="inc-section-title"><AlertTriangle size={16} /> Reportar avería</h2>
        <form className="inc-form" onSubmit={submit}>
          <label>
            Portón
            <select value={gateId} onChange={e => setGateId(e.target.value)} required>
              <option value="">Seleccioná un portón…</option>
              {gates.map(g => (
                <option key={g.id} value={g.id}>{g.code} — {g.description}</option>
              ))}
            </select>
          </label>
          <label>
            Título <small>(5–200 caracteres)</small>
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              minLength={5}
              maxLength={200}
              placeholder="Ej: Portón no responde al control remoto"
              required
            />
          </label>
          <label>
            Descripción <small>(10–2000 caracteres)</small>
            <textarea
              value={description}
              onChange={e => setDescription(e.target.value)}
              minLength={10}
              maxLength={2000}
              rows={4}
              placeholder="Describí el problema con el mayor detalle posible…"
              required
            />
          </label>
          <button
            className="inc-submit"
            type="submit"
            disabled={createIncident.isPending || !gateId}
          >
            {createIncident.isPending ? 'Enviando…' : 'Reportar avería'}
          </button>
          {submitted && <p className="inc-success">✓ Avería reportada. El equipo fue notificado.</p>}
          {createIncident.error && (
            <p className="inc-error">{(createIncident.error as Error).message}</p>
          )}
        </form>
        <p className="inc-footnote">Una avería reportada no crea automáticamente una orden de trabajo.</p>
      </section>

      <section className="inc-section">
        <h2 className="inc-section-title">Mis reportes</h2>
        {incidentsQ.isLoading && <p className="inc-empty">Cargando…</p>}
        {!incidentsQ.isLoading && !incidentsQ.data?.length && (
          <p className="inc-empty">No hay averías reportadas.</p>
        )}
        {incidentsQ.data?.map(inc => <IncidentRow key={inc.id} incident={inc} />)}
      </section>
    </div>
  );
}

function AdminView({ companyId }: { companyId: string }) {
  const incidentsQ = useAdminIncidents(companyId);
  const { acknowledgeIncident, linkIncidentToOrder, closeIncident } = useIncidentMutations(companyId);
  const [linkTarget, setLinkTarget] = useState<string | null>(null);
  const [orderInput, setOrderInput] = useState('');

  const handleLink = async (incidentId: string) => {
    if (!orderInput.trim()) return;
    await linkIncidentToOrder.mutateAsync({ incidentId, orderId: orderInput.trim() });
    setLinkTarget(null);
    setOrderInput('');
  };

  if (incidentsQ.isLoading) return <div className="inc-panel"><p className="inc-empty">Cargando…</p></div>;

  const incidents = (incidentsQ.data ?? []) as AdminIncident[];

  return (
    <div className="inc-panel">
      <h2 className="inc-section-title"><AlertTriangle size={16} /> Averías reportadas</h2>
      {incidents.length === 0 && <p className="inc-empty">No hay averías reportadas.</p>}
      {incidents.map(inc => (
        <div className="inc-row inc-row--admin" key={inc.id}>
          <div className="inc-row-top">
            <span className="inc-gate">{inc.gate_code}</span>
            <StatusBadge status={inc.status} />
            <span className="inc-reporter">{inc.reporter_email}</span>
            <span className="inc-date">
              {new Date(inc.created_at).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' })}
            </span>
          </div>
          <div className="inc-title">{inc.title}</div>
          {inc.status !== 'closed' && (
            <div className="inc-actions">
              {inc.status === 'open' && (
                <button
                  className="inc-action inc-action--ack"
                  disabled={acknowledgeIncident.isPending}
                  onClick={() => acknowledgeIncident.mutate(inc.id)}
                >
                  <CheckCircle size={14} /> Reconocer
                </button>
              )}
              {(inc.status === 'open' || inc.status === 'acknowledged') && (
                <>
                  {linkTarget === inc.id ? (
                    <div className="inc-link-form">
                      <input
                        type="text"
                        value={orderInput}
                        onChange={e => setOrderInput(e.target.value)}
                        placeholder="UUID de la orden…"
                      />
                      <button
                        className="inc-action inc-action--link"
                        disabled={linkIncidentToOrder.isPending || !orderInput.trim()}
                        onClick={() => handleLink(inc.id)}
                      >
                        Vincular
                      </button>
                      <button className="inc-action" onClick={() => setLinkTarget(null)}>Cancelar</button>
                    </div>
                  ) : (
                    <button
                      className="inc-action inc-action--link"
                      onClick={() => { setLinkTarget(inc.id); setOrderInput(''); }}
                    >
                      <Link size={14} /> Vincular a orden
                    </button>
                  )}
                </>
              )}
              <button
                className="inc-action inc-action--close"
                disabled={closeIncident.isPending}
                onClick={() => closeIncident.mutate(inc.id)}
              >
                <XCircle size={14} /> Cerrar
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function TechView({ companyId }: { companyId: string }) {
  const incidentsQ = useTechIncidents(companyId);

  if (incidentsQ.isLoading) return <div className="inc-panel"><p className="inc-empty">Cargando…</p></div>;

  return (
    <div className="inc-panel">
      <h2 className="inc-section-title"><AlertTriangle size={16} /> Averías del cliente</h2>
      {!incidentsQ.data?.length && <p className="inc-empty">No hay averías registradas.</p>}
      {incidentsQ.data?.map(inc => <IncidentRow key={inc.id} incident={inc} />)}
    </div>
  );
}

export default function IncidentPanel({ role, companyId, userId: _userId, gates = [] }: Props & { gates?: RealGate[] }) {
  if (role === 'customer') return <CustomerView companyId={companyId} gates={gates} />;
  if (role === 'admin')    return <AdminView companyId={companyId} />;
  return <TechView companyId={companyId} />;
}
