import {FaultPhotoLinks,useFaultPhotos} from './FaultPhotoLinks';
import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';

type InspectionEvent = {
  id: string;
  kind: 'start' | 'check' | 'revision' | 'finish';
  occurred_at: string;
  control_key: string | null;
  label: string | null;
  result: string | null;
  note: string | null;
};

type InspectionActivity = {
  visitId: string;
  status: 'in_progress' | 'completed';
  done: number;
  total: number;
  extraNote?: string | null;
  events: InspectionEvent[];
};

const timestamp = new Intl.DateTimeFormat('es-AR', {
  timeZone: 'America/Argentina/Buenos_Aires',
  dateStyle: 'short',
  timeStyle: 'medium',
});

const stages: Record<string, string> = {
  structure: 'Estructura y guías', guides: 'Estructura y guías',
  motor: 'Accionamiento y tablero', electrical: 'Accionamiento y tablero',
  photocells: 'Seguridad', emergency: 'Seguridad',
  opening: 'Pruebas de funcionamiento', closing: 'Pruebas de funcionamiento',
  fabric_window: 'Lona', fabric_sheet: 'Lona', fabric_bars: 'Lona',
};

const results: Record<string, string> = {
  ok: 'OK', fault: 'Falla', not_applicable: 'No aplica', unverifiable: 'No verificable',
};

export default function InspectionActivity({ companyId, gateId, orderId }: { companyId: string; gateId: string; orderId?: string }) {
  const titleId = useId();
  const activity = useQuery({
    queryKey: ['gate-inspection-activity', companyId, gateId, orderId ?? null],
    queryFn: async () => {
      const { data, error } = await supabase!.rpc('gate_inspection_activity', { p_gate_id: gateId, p_order_id: orderId ?? null });
      if (error) throw new Error(error.message);
      return data as InspectionActivity | null;
    },
    refetchInterval: query => orderId && query.state.data?.status === 'completed' ? false : 15_000,
    refetchIntervalInBackground: false,
  });
  const inspection = activity.data;
  const evidence=useFaultPhotos(companyId,inspection?.visitId,inspection?.status==='in_progress');
  const shownPhotos=new Set<string>();
  if (!inspection) {
    if (activity.isPending) return <p role="status" className="cust-empty">Consultando el avance…</p>;
    if (activity.isError) return <p role="status" className="cust-error">No se pudo consultar el avance del portón.</p>;
    return orderId ? <p className="cust-empty">Todavía no hay una inspección registrada para esta orden.</p> : null;
  }

  const finished = inspection.status === 'completed';
  const latest = inspection.events.find(event => event.control_key);
  const stage = latest?.control_key && (stages[latest.control_key] ?? latest.label);

  return (
    <section className="customer-inspection-activity" aria-labelledby={titleId}>
      <h3 id={titleId}>{finished ? (orderId ? 'Mantenimiento finalizado' : 'Último mantenimiento') : 'Mantenimiento en curso'}</h3>
      {!finished && <p>{stage ? <>Última etapa registrada · <strong>{stage}</strong></> : 'Esperando el primer chequeo.'}</p>}
      {!finished && inspection.done >= inspection.total && <p>Chequeos completos. Falta el cierre del mantenimiento.</p>}
      <div className="customer-inspection-progress">
        <strong>{inspection.done} de {inspection.total} chequeos requeridos</strong>
        <progress aria-label="Chequeos requeridos guardados" max={inspection.total} value={inspection.done} />
      </div>
      {activity.isError && <p role="status">No se pudo actualizar. Se muestra el último avance recibido.</p>}
      {inspection.extraNote&&<div className="service-overview">
        <strong>Otro (ver parte) o tarea planificada</strong>
        <p className="fault-evidence-note">{inspection.extraNote}</p>
      </div>}
      {evidence.failed && <p role="status">No se pudieron cargar las fotos.</p>}
      <details open>
        <summary>Cronología · Hora argentina</summary>
        <ol>
          {inspection.events.map(event => {
            const showPhotos = event.result === 'fault' && event.control_key && !shownPhotos.has(event.control_key);
            if (showPhotos && event.control_key) shownPhotos.add(event.control_key);
            return (
            <li key={event.kind + event.id}>
              <div>
                <strong>{event.kind === 'start' ? 'Mantenimiento iniciado' : event.kind === 'finish' ? 'Mantenimiento finalizado' : event.label}</strong>
                {event.control_key && <span>{event.kind === 'check' ? 'Chequeo' : 'Revisión'}{event.result && ' · ' + (results[event.result] ?? event.result)}</span>}
                {event.note && <p className="fault-evidence-note">{event.note}</p>}
                {showPhotos && <FaultPhotoLinks photos={evidence.photos.filter(photo=>photo.key===event.control_key)} label={event.label ?? 'la falla'} />}
              </div>
              <time dateTime={event.occurred_at}>{timestamp.format(new Date(event.occurred_at))}</time>
            </li>
          );})}
        </ol>
      </details>
    </section>
  );
}
