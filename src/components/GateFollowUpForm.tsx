import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';
import type { Technician } from '../AdminControl';
import { operationalLabels, useGateFollowUp, useSaveGateFollowUp, type OperationalState } from '../hooks/useServiceFollowUp';

export default function GateFollowUpForm({ companyId, gateId, orderId, technicians, onDone }: {
  companyId: string; gateId: string; orderId: string; technicians: Technician[]; onDone: () => void;
}) {
  const followUp = useGateFollowUp(companyId, gateId);
  const gate = useQuery({
    queryKey: ['gate-follow-up-state', companyId, gateId],
    queryFn: async () => {
      const { data, error } = await supabase!.from('gates').select('operational_state')
        .eq('company_id', companyId).eq('id', gateId).single();
      if (error) throw new Error(error.message);
      const state = data.operational_state as string;
      return (state === 'with_observations' ? 'observations' : state) as OperationalState;
    },
  });
  const [state, setState] = useState<OperationalState>();
  const [step, setStep] = useState<string>();
  const [technicianId, setTechnicianId] = useState<string>();
  const [dueDate, setDueDate] = useState<string>();
  const save = useSaveGateFollowUp(companyId, gateId, orderId);
  if (followUp.isPending || gate.isPending) return <p role="status">Cargando seguimiento…</p>;
  if (followUp.isError || gate.isError) return <p role="alert">No se pudo cargar el seguimiento.</p>;
  const currentState = state ?? gate.data;
  const currentStep = step ?? followUp.data?.next_step ?? '';
  const currentTechnician = technicianId ?? followUp.data?.technician_id ?? '';
  const currentDate = dueDate ?? followUp.data?.due_date ?? '';
  const choices = technicians.filter(tech => tech.company_id === companyId && tech.active);

  return <form className="service-follow-up-form" onSubmit={event => {
    event.preventDefault();
    save.mutate({ state: currentState, step: currentStep, technicianId: currentTechnician, dueDate: currentDate }, { onSuccess: onDone });
  }}>
    <label>Estado del portón
      <select value={currentState} onChange={event => setState(event.currentTarget.value as OperationalState)}>
        {Object.entries(operationalLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    <label>Próximo paso
      <textarea rows={2} maxLength={500} value={currentStep} onChange={event => {
        setStep(event.currentTarget.value);
        if (!event.currentTarget.value.trim()) { setTechnicianId(''); setDueDate(''); }
      }} placeholder="Ej. Cambiar la ventana de la lona" />
    </label>
    {currentStep.trim() && <div className="management-form-pair">
      <label>Responsable
        <select value={currentTechnician} onChange={event => setTechnicianId(event.currentTarget.value)}>
          <option value="">Sin asignar</option>
          {currentTechnician && !choices.some(tech => tech.id === currentTechnician) && <option value={currentTechnician}>Responsable asignado</option>}
          {choices.map(tech => <option key={tech.id} value={tech.id}>{tech.first_name} {tech.last_name}</option>)}
        </select>
      </label>
      <label>Fecha prevista
        <input type="date" value={currentDate} onChange={event => setDueDate(event.currentTarget.value)} />
      </label>
    </div>}
    {save.isSuccess && <p role="status">Seguimiento guardado.</p>}
    {save.isError && <p role="alert">{save.error.message}</p>}
    <button type="submit" className="work-action" disabled={save.isPending}>{save.isPending ? 'Guardando…' : 'Guardar estado y próximo paso'}</button>
  </form>;
}
