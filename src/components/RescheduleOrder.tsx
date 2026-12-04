import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useOrderTechnicians } from '../hooks/useRealData';
import { supabase } from '../lib/supabase';
import type { ServiceOrder, Technician } from '../AdminControl';
import ScheduleWarnings, { toServiceInput, toServiceInstant } from './ScheduleWarnings';

export default function RescheduleOrder({ order, technicians, onDone }: { order: ServiceOrder; technicians: Technician[]; onDone: () => void }) {
  const [start, setStart] = useState(() => toServiceInput(order.scheduled_start));
  const [end, setEnd] = useState(() => toServiceInput(order.scheduled_end));
  const assignments = useOrderTechnicians(order.company_id, order.id);
  const ids = [...new Set([...(assignments.data ?? []).map(person => person.technician_id), ...(order.assigned_technician_id ? [order.assigned_technician_id] : [])])];
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: async () => {
      const { error } = await supabase!.rpc('admin_change_service_time', {
        p_order_id: order.id, p_start: toServiceInstant(start), p_end: toServiceInstant(end),
      });
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      await Promise.all(['platform-admin-data','admin-data','company-service-orders','technician-conflicts'].map(key => client.invalidateQueries({ queryKey: [key] })));
      onDone();
    },
  });
  return <form className="service-follow-up-form" onSubmit={event => { event.preventDefault(); if (end > start) save.mutate(); }}>
    <div className="management-form-pair">
      <label>Inicio<input type="datetime-local" required value={start} onChange={event => setStart(event.currentTarget.value)} /></label>
      <label>Fin<input type="datetime-local" required value={end} onChange={event => setEnd(event.currentTarget.value)} /></label>
    </div>
    {assignments.isError && <p role="alert">No se pudieron consultar los técnicos asignados.</p>}
    <ScheduleWarnings companyId={order.company_id} start={start} end={end} technicianIds={ids} technicians={technicians} orderId={order.id} />
    {save.isError && <p role="alert">{save.error.message}</p>}
    <button type="submit" className="work-action" disabled={!start || !end || end <= start || save.isPending}>{save.isPending ? 'Guardando…' : 'Guardar nuevo horario'}</button>
  </form>;
}
