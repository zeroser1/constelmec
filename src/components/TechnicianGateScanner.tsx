import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { supabase } from '../lib/supabase';

export type ScannedGate = { id: string; code: string; description: string; facilityName: string };
type GateMatch = { gate_id: string; gate_code: string; gate_description: string; facility_name: string };
const tokenPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export default function TechnicianGateScanner({ companyId, onGate }: {
  companyId: string;
  onGate: (gate: ScannedGate) => void;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function identify(raw: string) {
    const token = raw.trim();
    if (!tokenPattern.test(token)) {
      setError('El QR no contiene un código de portón de CONSTELMEC.');
      return;
    }
    const result = await supabase!.rpc('tech_resolve_gate_qr', { p_company_id: companyId, p_token: token });
    if (!active.current) return;
    if (result.error) throw result.error;
    const gate = (result.data as GateMatch[] | null)?.[0];
    if (!gate) {
      setError('No se encontró un portón habilitado para ese QR en tu empresa. Verificá la etiqueta o elegí el portón desde el listado.');
      return;
    }
    onGate({ id: gate.gate_id, code: gate.gate_code, description: gate.gate_description, facilityName: gate.facility_name });
  }

  async function run(read: () => Promise<string>) {
    setBusy(true);
    setError('');
    try {
      const raw = await read();
      if (!active.current) return;
      if (!raw) {
        setError('No pude leer el QR. Probá con la etiqueta completa y bien iluminada, o ingresá el código.');
        return;
      }
      await identify(raw);
    } catch {
      if (active.current) setError('No se pudo identificar el portón. Revisá la imagen y la conexión, y volvé a intentar.');
    } finally {
      if (active.current) setBusy(false);
    }
  }

  function scan(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || busy) return;
    void run(async () => {
      const { default: decode } = await import('jsqr');
      const image = new Image();
      const url = URL.createObjectURL(file);
      try {
        image.src = url;
        await image.decode();
        const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas unavailable');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return decode(context.getImageData(0, 0, canvas.width, canvas.height).data,
          canvas.width, canvas.height)?.data ?? '';
      } finally {
        URL.revokeObjectURL(url);
      }
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy) void run(async () => value);
  }

  return (
    <section className="tech-qr-panel" aria-label="Identificar portón por QR">
      <h2>Escanear QR</h2>
      <p>Enfocá la etiqueta completa del portón. Después vas a poder confirmar el equipo.</p>
      <label className="tech-qr-camera">
        Tomar foto del QR
        <input type="file" accept="image/*" capture="environment" onChange={scan} disabled={busy} />
      </label>
      <form onSubmit={submit}>
        <label htmlFor="tech-qr-code">O ingresá el código del portón</label>
        <input id="tech-qr-code" value={value} onChange={event => setValue(event.currentTarget.value)}
          autoComplete="off" autoCapitalize="none" spellCheck={false} required disabled={busy} />
        <button type="submit" disabled={busy}>Buscar portón</button>
      </form>
      {busy && <p role="status">Buscando el portón…</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
