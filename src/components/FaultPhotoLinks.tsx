import { useQuery } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';

type Photo = { id: string; control_key: string; phase: string; storage_path: string };
const bucket = 'maintenance-evidence';

export function useFaultPhotos(companyId: string, visitId?: string, live = false) {
  const metadata = useQuery({
    queryKey: ['fault-photo-metadata', companyId, visitId],
    enabled: !!visitId,
    refetchInterval: live ? 15_000 : false,
    queryFn: async () => {
      const { data, error } = await supabase!.rpc('get_visit_maintenance_photos', { p_company_id: companyId, p_visit_id: visitId });
      if (error) throw error;
      return ((data ?? []) as Photo[]).filter(photo => photo.phase === 'fault' && photo.control_key);
    },
  });
  const paths = (metadata.data ?? []).map(photo => photo.storage_path);
  const signed = useQuery({
    queryKey: ['fault-photo-links', companyId, visitId, paths],
    enabled: paths.length > 0,
    staleTime: 4 * 60_000,
    refetchInterval: 4 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase!.storage.from(bucket).createSignedUrls(paths, 300);
      if (error) throw error;
      return Object.fromEntries((data ?? []).map(photo => [photo.path, photo.signedUrl]));
    },
  });
  return {
    photos: (metadata.data ?? []).map(photo => ({ id: photo.id, key: photo.control_key, url: signed.data?.[photo.storage_path] })),
    pending: metadata.isPending || (paths.length > 0 && signed.isPending),
    failed: metadata.isError || signed.isError,
  };
}

export function FaultPhotoLinks({ photos, label }: { photos: ReturnType<typeof useFaultPhotos>['photos']; label: string }) {
  return <div className="fault-photo-links">{photos.map((photo, index) => photo.url
    ? <a key={photo.id} href={photo.url} target="_blank" rel="noreferrer">
      <img src={photo.url} alt={`Foto de evidencia de ${label} ${index + 1}`} loading="lazy" />
      <span>Abrir foto {index + 1}</span>
    </a>
    : <small key={photo.id}>Vista previa no disponible.</small>)}</div>;
}
