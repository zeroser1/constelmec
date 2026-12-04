import { useState } from 'react';

type Holiday = { date: string; name: string; kind: string };
type Calendar = { holidays: Holiday[]; updatedAt: string };

const storageKey = (year: number) => 'constelmec-holidays-pba-' + year;

function readCalendar(year: number): Calendar | undefined {
  try {
    return JSON.parse(localStorage.getItem(storageKey(year)) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}

export function useOfficialHolidays(year: number) {
  const [calendars, setCalendars] = useState<Record<number, Calendar>>({});
  const [pendingYear, setPendingYear] = useState<number>();
  const [failure, setFailure] = useState<{ year: number; message: string }>();
  const calendar = calendars[year] ?? readCalendar(year);

  async function refresh() {
    setPendingYear(year);
    setFailure(undefined);
    try {
      const response = await fetch('/api/holidays?year=' + year, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'No se pudo actualizar el calendario.');
      if (!Array.isArray(data.holidays) || !data.updatedAt) throw new Error('El calendario recibido no es válido.');
      setCalendars(current => ({ ...current, [year]: data }));
      try {
        localStorage.setItem(storageKey(year), JSON.stringify(data));
      } catch {
        // Keep the updated calendar available for this session.
      }
    } catch (error) {
      const message = error instanceof TypeError || error instanceof SyntaxError
        ? 'No se pudo actualizar el calendario. Intentá de nuevo.'
        : error instanceof Error ? error.message : 'No se pudo actualizar el calendario.';
      setFailure({ year, message });
    } finally {
      setPendingYear(undefined);
    }
  }

  return {
    holidays: calendar?.holidays ?? [],
    updatedAt: calendar?.updatedAt,
    pendingYear,
    error: failure?.year === year ? failure.message : undefined,
    refresh,
  };
}
