import { inspectionTime, type LiveInspection } from '../hooks/useInspectionProgress';

export default function InspectionLiveSummary({ job }: { job: LiveInspection }) {
  return (
    <div className="inspection-live-summary">
      <strong>{job.controls_done} de {job.controls_total} chequeos guardados</strong>
      <progress aria-label="Chequeos guardados" max={job.controls_total} value={job.controls_done} />
      {job.controls_done === job.controls_total && <span>Chequeos completos. Falta cerrar el mantenimiento.</span>}
      {job.last_control_label && job.last_activity_at ? (
        <span>
          {job.last_activity_kind === 'revision' ? 'Última revisión' : 'Último chequeo'}:{' '}
          {job.last_control_label} · <time dateTime={job.last_activity_at}>{inspectionTime(job.last_activity_at)}</time>
        </span>
      ) : <span>Inspección iniciada. Esperando el primer chequeo.</span>}
    </div>
  );
}
