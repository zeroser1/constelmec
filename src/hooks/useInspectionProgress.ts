import { useQuery } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';

export type LiveInspection = {
  visit_id: string;
  order_id: string;
  gate_id: string;
  technician_name: string;
  started_at: string | null;
  last_seen_at: string | null;
  controls_done: number;
  controls_total: number;
  last_control_label: string | null;
  last_activity_at: string | null;
  last_activity_kind: 'check' | 'revision' | null;
};

const clock = new Intl.DateTimeFormat('es-AR', {
  timeZone: 'America/Argentina/Buenos_Aires',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export const inspectionTime = (iso: string) => clock.format(new Date(iso));

export function useLiveInspectionProgress(companyId?: string) {
  return useQuery({
    queryKey: ['inspection-live-progress', companyId ?? null],
    enabled: !!supabase,
    queryFn: async () => {
      const { data, error } = await supabase!.rpc('monitor_inspection_progress', {
        p_company_id: companyId ?? null,
      });
      if (error) throw error;
      return (data ?? []) as LiveInspection[];
    },
    refetchInterval: 15_000,
  });
}

export function useInspectionTimeline(visitId: string | null) {
  return useQuery({
    queryKey: ['inspection-timeline', visitId],
    enabled: !!supabase && !!visitId,
    queryFn: async () => {
      const { data, error } = await supabase!.rpc('inspection_control_timeline', { p_visit_id: visitId });
      if (error) throw error;
      return (data ?? []) as { control_key: string; checked_at: string; revised_at: string | null }[];
    },
  });
}
