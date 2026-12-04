import { useEffect, useId, useRef, useState } from 'react';
import { Camera, ImagePlus } from 'lucide-react';
import { supabase } from '../lib/supabase';

const formats = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];

export default function FaultEvidenceDialog({ companyId, orderId, visitId, controlKey, label, initialNote, saveNote, onClose }: {
  companyId: string; orderId: string; visitId: string; controlKey: string; label: string; initialNote: string;
  saveNote: (note: string) => Promise<void>; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const gallery = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState(initialNote);
  const [file, setFile] = useState<File>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const savedNote = useRef<string | undefined>(undefined);
  const uploadedId = useRef<string | undefined>(undefined);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);

  function selectFile(next?: File) {
    if (!next) return;
    if (!formats.includes(next.type) || !next.size || next.size > 10 * 1024 * 1024 || next.name.length > 255) {
      setError('Elegí una imagen JPG, PNG, WebP o HEIC de hasta 10 MB.');
      return;
    }
    setError('');
    setFile(next);
  }

  async function submit() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const clean = note.trim();
      if (savedNote.current !== clean) {
        await saveNote(clean);
        savedNote.current = clean;
      }
      if (file && !uploadedId.current) {
        const { data, error } = await supabase!.rpc('tech_request_maintenance_photo_slot', {
          p_company_id: companyId, p_order_id: orderId, p_visit_id: visitId, p_control_key: controlKey,
          p_phase: 'fault', p_mime_type: file.type, p_file_size_bytes: file.size, p_original_filename: file.name,
        });
        if (error) throw error;
        const sent = await supabase!.storage.from(data.bucket).upload(data.storage_path, file, { upsert: false });
        if (sent.error) throw sent.error;
        uploadedId.current = data.photo_id;
      }
      if (uploadedId.current) {
        const { error } = await supabase!.rpc('tech_confirm_maintenance_photo', { p_photo_id: uploadedId.current });
        if (error) throw error;
      }
      onClose();
    } catch {
      setError(uploadedId.current
        ? 'La foto se subió. Volvé a guardar para terminar de confirmarla.'
        : savedNote.current === note.trim()
          ? 'La falla quedó guardada. Volvé a guardar para adjuntar la foto.'
          : 'No se pudo guardar la falla. Revisá la conexión y volvé a intentar.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="gate-form-dialog fault-evidence-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!inFlight.current) onClose(); }}>
    <form className="gate-form" onSubmit={event => { event.preventDefault(); if (note.trim().length >= 10) void submit(); }}>
      <header className="gate-form-header"><h2 id={titleId}>Registrar falla</h2></header>
      <div className="gate-form-fields">
        <strong>{label}</strong>
        <label>Comentario
          <textarea autoFocus required minLength={10} maxLength={1000} rows={3} value={note}
            disabled={busy} onChange={event => setNote(event.currentTarget.value)}
            placeholder="Describí qué problema encontraste" />
        </label>
        <small>Mínimo 10 caracteres.</small>
        <strong>Foto de evidencia (opcional)</strong>
        <div className="fault-photo-actions">
          <input ref={camera} hidden type="file" accept="image/*" capture="environment"
            onChange={event => { selectFile(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} />
          <input ref={gallery} hidden type="file" accept={formats.join(',')}
            onChange={event => { selectFile(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} />
          <button type="button" disabled={busy || !!uploadedId.current} onClick={() => camera.current?.click()}><Camera size={18} /> Tomar foto</button>
          <button type="button" disabled={busy || !!uploadedId.current} onClick={() => gallery.current?.click()}><ImagePlus size={18} /> Adjuntar foto</button>
        </div>
        {file && <p className="fault-photo-name">{file.name} {!busy && !uploadedId.current &&
          <button type="button" onClick={() => { setFile(undefined); setError(''); }}>Quitar</button>}</p>}
        {error && <p role="alert" className="gate-form-error">{error}</p>}
      </div>
      <footer className="gate-form-actions">
        <button type="button" disabled={busy} onClick={onClose}>{savedNote.current ? 'Cerrar' : 'Cancelar'}</button>
        <button type="submit" disabled={busy || note.trim().length < 10}>{busy ? 'Guardando…' : 'Guardar falla'}</button>
      </footer>
    </form>
  </dialog>;
}
