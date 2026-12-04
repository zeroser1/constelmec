export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Método no permitido.' });
  }

  const year = new URL(req.url, 'http://localhost').searchParams.get('year');
  if (!year || !/^20\d{2}$/.test(year)) {
    return res.status(400).json({ error: 'Año inválido.' });
  }

  try {
    const response = await fetch(
      `https://www.argentina.gob.ar/sites/default/files/holidays-${year}-es.json`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (response.status === 404) {
      return res.status(404).json({ error: 'El calendario oficial aún no está disponible para ese año.' });
    }
    if (!response.ok) throw new Error('Official calendar request failed');

    const data = await response.json();
    const events = data.mainEntity?.itemListElement;
    if (!Array.isArray(events)) throw new Error('Unexpected official calendar format');

    const holidays = events.flatMap(({ item }) => {
      const { name, startDate, additionalProperty, location } = item ?? {};
      if (typeof name !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !startDate.startsWith(year + '-')) return [];
      const type = additionalProperty?.value;
      const provincial = /\b(provincia (?:de )?buenos aires|provincia bonaerense)\b/i.test(name)
        || (location?.['@type'] === 'AdministrativeArea' && /^(provincia de )?buenos aires$/i.test(location.name));
      if (provincial && ['local', 'especial', 'inamovible', 'trasladable'].includes(type)) {
        return [{ date: startDate, name: name.replace(/\s+feriado en provincia de buenos aires$/i, ''), kind: 'Feriado provincial' }];
      }
      if (location?.name !== 'Argentina') return [];
      if (['inamovible', 'trasladable'].includes(type)) {
        return [{ date: startDate, name, kind: 'Feriado nacional' }];
      }
      if (type === 'turistico') return [{ date: startDate, name, kind: 'Día no laborable turístico' }];
      return [];
    });
    if (!holidays.some(holiday => holiday.kind === 'Feriado nacional')) throw new Error('No national holidays parsed');
    return res.status(200).json({ holidays, updatedAt: new Date().toISOString() });
  } catch {
    return res.status(502).json({ error: 'No se pudo consultar el calendario oficial. Intentá de nuevo.' });
  }
}
