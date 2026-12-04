import { useQuery } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';
import type { Technician } from '../AdminControl';
import { serviceClock } from '../hooks/useServiceFollowUp';

type Holiday = { date: string; name: string };
type Conflict = { technician_id: string; scheduled_start: string; scheduled_end: string };

const localDateTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export const toServiceInput = (value: string) => localDateTime.format(new Date(value)).replace(' ', 'T');
export const toServiceInstant = (value: string) => new Date(value + '-03:00').toISOString();

export default function ScheduleWarnings({ companyId, start, end, technicianIds, technicians, orderId }: {
  companyId: string; start: string; end: string; technicianIds: string[]; technicians: Technician[]; orderId?: string;
}) {
  const startDate = start.slice(0, 10);
  const endDate = end.slice(0, 10);
  const year = start.slice(0, 4);
  const valid = !!start && !!end && end > start;
  const holidays = useQuery({
    queryKey: ['service-schedule-holidays', year],
    enabled: /^20\d{2}$/.test(year),
    staleTime: 60 * 60_000, retry: false,
    queryFn: async () => {
      const response = await fetch('/api/holidays?year=' + year);
      if (!response.ok) throw new Error('Calendario no disponible');
      const data = await response.json() as { holidays: Holiday[] };
      return data.holidays;
    },
  });
  const overlaps = useQuery({
    queryKey: ['technician-conflicts', companyId, start, end, technicianIds, orderId ?? null],
    enabled: !!companyId && valid && technicianIds.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase!.rpc('admin_technician_conflicts', {
        p_company_id: companyId, p_start: toServiceInstant(start), p_end: toServiceInstant(end),
        p_technicians: technicianIds, p_exclude_order: orderId ?? null,
      });
      if (error) throw new Error(error.message);
      return (data ?? []) as Conflict[];
    },
  });
  const affectedDates = (holidays.data ?? []).filter(holiday => holiday.date >= startDate && holiday.date <= endDate);
  return <div className="schedule-warnings" aria-live="polite">
    {start && end && !valid && <p>El fin debe ser posterior al inicio.</p>}
    {affectedDates.map(holiday => <p key={holiday.date + holiday.name}>Feriado o día no laborable · {holiday.date.split('-').reverse().join('/')} · {holiday.name}</p>)}
    {holidays.isError && <p>No se pudieron consultar los feriados para este año.</p>}
    {overlaps.isFetching && <p>Consultando disponibilidad…</p>}
    {overlaps.isError && <p>No se pudo comprobar la disponibilidad de los técnicos.</p>}
    {overlaps.isSuccess && !overlaps.data.length && <p>Sin cruces de agenda para el horario elegido.</p>}
    {overlaps.data?.map(conflict => {
      const technician = technicians.find(tech => tech.id === conflict.technician_id);
      return <p key={conflict.technician_id + conflict.scheduled_start + conflict.scheduled_end}>
        {technician ? technician.first_name + ' ' + technician.last_name : 'Técnico asignado'} tiene otra orden · {serviceClock.format(new Date(conflict.scheduled_start))} a {serviceClock.format(new Date(conflict.scheduled_end))}
      </p>;
    })}
  </div>;
}
