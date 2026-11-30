import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Keyboard, ScanQrCode } from 'lucide-react';
import { supabase } from '../lib/supabase';

export type ScannedGate = { id: string; code: string; description: string; facilityName: string };
type GateMatch = { gate_id: string; gate_code: string; gate_description: string; facility_name: string };
type Mode = 'choice' | 'camera' | 'manual';
const tokenPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function findByToken(token: string, companyId: string): Promise<ScannedGate> {
  if (!tokenPattern.test(token)) throw new Error('Este QR no corresponde a un portón de Constelmec.');
  const { data, error } = await supabase!.rpc('tech_resolve_gate_qr', { p_company_id: companyId, p_token: token });
  if (error) throw new Error('No se pudo consultar el QR. Revisá la conexión y volvé a intentar.');
  const gate = (data as GateMatch[] | null)?.[0];
  if (!gate) throw new Error('No se encontró un portón habilitado para ese QR.');
  return { id: gate.gate_id, code: gate.gate_code, description: gate.gate_description, facilityName: gate.facility_name };
}

export default function TechnicianGateScanner({ companyId, onGate }: {
  companyId: string;
  onGate: (gate: ScannedGate) => void;
}) {
  const [mode, setMode] = useState<Mode>('choice');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (mode !== 'camera') return;
    const video = videoRef.current;
    if (!video) return;

    let cancelled = false;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    const stop = () => {
      window.clearInterval(timer);
      stream?.getTracks().forEach(track => track.stop());
      video.srcObject = null;
    };

    async function openCamera(preview: HTMLVideoElement) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (cancelled) { stop(); return; }
        preview.srcObject = stream;
        await preview.play();
        const { default: decode } = await import('jsqr');
        if (cancelled) return;
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('Camera processing unavailable');
        setCameraReady(true);
        timer = window.setInterval(() => {
          if (!preview.videoWidth || preview.readyState < 2) return;
          const scale = Math.min(1, 960 / Math.max(preview.videoWidth, preview.videoHeight));
          canvas.width = Math.round(preview.videoWidth * scale);
          canvas.height = Math.round(preview.videoHeight * scale);
          context.drawImage(preview, 0, 0, canvas.width, canvas.height);
          const frame = context.getImageData(0, 0, canvas.width, canvas.height);
          const qr = decode(frame.data, frame.width, frame.height, { inversionAttempts: 'attemptBoth' });
          if (!qr) return;
          stop();
          setCameraReady(false);
          setBusy(true);
          void findByToken(qr.data.trim(), companyId).then(gate => {
            if (!cancelled) onGate(gate);
          }).catch((failure: Error) => {
            if (!cancelled) { setBusy(false); setError(failure.message); setMode('choice'); }
          }).finally(() => { if (!cancelled) setBusy(false); });
        }, 160);
      } catch {
        stop();
        if (!cancelled) {
          setError('No se pudo abrir la cámara. Revisá el permiso de tu navegador o usá Ingreso manual.');
          setMode('choice');
        }
      }
    }

    void openCamera(video);
    return () => { cancelled = true; stop(); };
  }, [mode, companyId, onGate]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = value.trim();
    if (busy || !code) return;
    setBusy(true);
    setError('');
    try {
      if (tokenPattern.test(code)) {
        const gate = await findByToken(code, companyId);
        if (panelRef.current) onGate(gate);
        return;
      }
      const escapedCode = code.replace(/[\\%_]/g, '\\$&');
      const { data, error } = await supabase!.from('gates')
        .select('id,code,description,facilities!inner(name)')
        .eq('company_id', companyId)
        .eq('active', true)
        .eq('facilities.active', true)
        .ilike('code', escapedCode)
        .limit(2);
      if (error) throw new Error('No se pudo buscar el portón. Revisá la conexión y volvé a intentar.');
      if (!data?.length) throw new Error('No se encontró un portón habilitado con ese código.');
      if (data.length > 1) throw new Error('Hay más de un portón con ese código. Usá el QR o elegí el portón desde el listado.');
      const [gate] = data as unknown as { id: string; code: string; description: string; facilities: { name: string } }[];
      if (panelRef.current) onGate({ id: gate.id, code: gate.code, description: gate.description, facilityName: gate.facilities.name });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo identificar el portón.');
    } finally {
      setBusy(false);
    }
  }

  function choose(next: Mode) {
    setError('');
    setCameraReady(false);
    setMode(next);
  }

  return (
    <section ref={panelRef} className="tech-qr-panel" aria-label="Identificar portón">
      {mode === 'choice' && <div className="tech-qr-actions">
        <button type="button" className="tech-qr-primary" onClick={() => choose('camera')}>
          <ScanQrCode size={28} aria-hidden="true" /> Escanear QR
        </button>
        <button type="button" onClick={() => choose('manual')}>
          <Keyboard size={24} aria-hidden="true" /> Ingreso manual
        </button>
      </div>}
      {mode === 'camera' && <div className="tech-qr-camera">
        <video ref={videoRef} autoPlay playsInline muted hidden={!cameraReady} aria-label="Vista de la cámara" />
        {!busy && <p role="status">{cameraReady ? 'Enfocá el código QR del portón.' : 'Abriendo cámara…'}</p>}
        <button type="button" disabled={busy} onClick={() => choose('choice')}>Cancelar</button>
      </div>}
      {mode === 'manual' && <form onSubmit={submit}>
        <label htmlFor="tech-qr-code">Código del portón</label>
        <input id="tech-qr-code" value={value} onChange={event => setValue(event.currentTarget.value)}
          placeholder="Ej. P-014" autoComplete="off" autoCapitalize="characters" spellCheck={false} required disabled={busy} />
        <div className="tech-qr-actions">
          <button type="submit" className="tech-qr-primary" disabled={busy}>Buscar portón</button>
          <button type="button" disabled={busy} onClick={() => choose('choice')}>Volver</button>
        </div>
      </form>}
      {busy && <p role="status">Buscando el portón…</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
