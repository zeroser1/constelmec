import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';

export const operationalLabels = {
  operational: 'Operativo',
  observations: 'Operativo con observaciones',
  out_of_service: 'Fuera de servicio',
};

export type OperationalState = keyof typeof operationalLabels;
type FollowUp = { next_step: string; technician_id: string | null; due_date: string | null; updated_at: string };
export type InboxEntry = {
  incident_id: string | null;
  kind: 'incident' | 'unassigned' | 'unscheduled' | 'fault' | 'follow_up';
  company_id: string; gate_id: string; gate_code: string; order_id: string | null; title: string; since: string | null;
};

export function useGateFollowUp(companyId: string, gateId: string) {
  return useQuery({
    queryKey: ['gate-follow-up', companyId, gateId],
    refetchInterval: 30_000,
    enabled: !!supabase,
    queryFn: async () => {
      const { data, error } = await supabase!.from('gate_follow_ups')
        .select('next_step,technician_id,due_date,updated_at').eq('company_id', companyId).eq('gate_id', gateId).maybeSingle();
      if (error) throw new Error(error.message);
      return data as FollowUp | null;
    },
  });
}

export function useServiceInbox() {
  return useQuery({
    queryKey: ['admin-service-inbox'],
    enabled: !!supabase,
    refetchInterval: 30_000,
    queryFn: async () => {
      const { data, error } = await supabase!.rpc('admin_service_inbox');
      if (error) throw new Error(error.message);
      return (data ?? []) as InboxEntry[];
    },
  });
}

export function useSaveGateFollowUp(companyId: string, gateId: string, orderId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { state: OperationalState; step: string; technicianId: string; dueDate: string }) => {
      const { error } = await supabase!.rpc('admin_save_gate_follow_up', {
        p_order_id: orderId, p_state: input.state, p_next_step: input.step.trim(),
        p_technician_id: input.technicianId || null, p_due_date: input.dueDate || null,
      });
      if (error) throw new Error(error.message);
    },
    onSuccess: () => Promise.all([
      client.invalidateQueries({ queryKey: ['gate-follow-up', companyId, gateId] }),
      client.invalidateQueries({ queryKey: ['gate-follow-up-state', companyId, gateId] }),
      client.invalidateQueries({ queryKey: ['real-gates', companyId] }),
      client.invalidateQueries({ queryKey: ['admin-gates'] }),
      client.invalidateQueries({ queryKey: ['admin-service-inbox'] }),
    ]),
  });
}

export const serviceClock = new Intl.DateTimeFormat('es-AR', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Argentina/Buenos_Aires',
});
