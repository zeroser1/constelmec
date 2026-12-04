import { Camera, ImagePlus } from 'lucide-react';
import { useId, useRef, useState, type ChangeEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';

const maxBytes = 10 * 1024 * 1024;
const formats = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];

type Scope = { companyId: string; visitId: string };
type Upload = { orderId: string; disabled?: boolean; onBusyChange: (busy: boolean) => void };
type Photo = { id: string; control_key: string | null; bucket: string; storage_path: string };
type Slot = { photo_id: string; bucket: string; storage_path: string };

export default function GateInspectionPhotos({ companyId, visitId, upload }: Scope & { upload?: Upload }) {
  const inputId = useId();
  const uploading = useRef(false);
  const awaitingConfirmation = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const photos = useQuery({
    queryKey: ['inspection-gate-photos', companyId, visitId],
    enabled: !!supabase,
    queryFn: async () => {
      const { data, error } = await supabase!.rpc('get_visit_maintenance_photos', {
        p_company_id: companyId, p_visit_id: visitId,
      });
      if (error) throw error;
      return Promise.all(((data ?? []) as Photo[]).filter(photo => !photo.control_key).map(async photo => {
        const signed = await supabase!.storage.from(photo.bucket).createSignedUrl(photo.storage_path, 3600);
        return { id: photo.id, url: signed.data?.signedUrl };
      }));
    },
    staleTime: 30 * 60 * 1000,
  });

  async function save(file?: File) {
    if (!upload || uploading.current || upload.disabled || !supabase) return;
    setError('');
    setSaved(false);
    if (file && (!formats.includes(file.type) || !file.size || file.size > maxBytes)) {
      setError('Elegí una imagen JPG, PNG, WebP o HEIC/HEIF de hasta 10 MB.');
      return;
    }
    uploading.current = true;
    setBusy(true);
    upload.onBusyChange(true);
    try {
      if (file && !awaitingConfirmation.current) {
        const reserved = await supabase.rpc('tech_request_maintenance_photo_slot', {
          p_company_id: companyId, p_order_id: upload.orderId, p_visit_id: visitId,
          p_control_key: null, p_phase: 'inspection', p_mime_type: file.type,
          p_file_size_bytes: file.size, p_original_filename: file.name,
        });
        if (reserved.error) throw reserved.error;
        const slot = reserved.data as Slot;
        const sent = await supabase.storage.from(slot.bucket).upload(slot.storage_path, file, { upsert: false });
        if (sent.error) throw sent.error;
        awaitingConfirmation.current = slot.photo_id;
      }
      if (awaitingConfirmation.current) {
        const confirmation = await supabase.rpc('tech_confirm_maintenance_photo', {
          p_photo_id: awaitingConfirmation.current,
        });
        if (confirmation.error) throw confirmation.error;
        awaitingConfirmation.current = null;
        setSaved(true);
        void photos.refetch();
      }
    } catch {
      setError(awaitingConfirmation.current
        ? 'La foto se subió, pero falta confirmarla. Volvé a intentar sin cargarla otra vez.'
        : 'No se pudo adjuntar la foto. Revisá la conexión y volvé a intentarlo.');
    } finally {
      uploading.current = false;
      setBusy(false);
      upload.onBusyChange(false);
    }
  }

  function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (file) void save(file);
  }

  if (!upload && !photos.isError && !photos.data?.length) return null;
  return (
    <section className="inspection-gate-photos" aria-label="Fotos generales del portón">
      <h4>Foto general del portón</h4>
      {upload && (
        <>
          <div className="fault-photo-actions">
            <label className="work-action photo-picker" htmlFor={inputId + '-camera'}><Camera size={18} aria-hidden="true"/> Tomar foto
              <input id={inputId + '-camera'} type="file" accept="image/*" capture="environment"
                onChange={choose} disabled={busy || upload.disabled || !!awaitingConfirmation.current} />
            </label>
            <label className="work-action photo-picker" htmlFor={inputId}><ImagePlus size={18} aria-hidden="true"/> Adjuntar foto
              <input id={inputId} type="file" accept={formats.join(',')}
                onChange={choose} disabled={busy || upload.disabled || !!awaitingConfirmation.current} />
            </label>
          </div>
          <small>Hasta 10 MB por foto. Queda guardada en esta inspección.</small>
        </>
      )}
      {busy && <p role="status">Guardando foto…</p>}
      {saved && <p role="status">Foto guardada.</p>}
      {error && <p role="alert">{error}</p>}
      {awaitingConfirmation.current && !busy && upload && (
        <button type="button" className="work-action" onClick={() => void save()} disabled={upload.disabled}>Reintentar confirmación</button>
      )}
      {photos.isError && <button type="button" className="work-action" onClick={() => void photos.refetch()}>Reintentar consulta de fotos</button>}
      <div className="inspection-photo-grid">
        {photos.data?.map((photo, index) => photo.url ? (
          <a key={photo.id} href={photo.url} target="_blank" rel="noreferrer">
            <img src={photo.url} alt={`Foto general del portón ${index + 1}`} loading="lazy" />
          </a>
        ) : <small key={photo.id}>Foto guardada. La vista previa no está disponible.</small>)}
      </div>
    </section>
  );
}
