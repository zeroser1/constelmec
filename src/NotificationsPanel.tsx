import './incidents.css';
import { Bell, CheckCheck } from 'lucide-react';
import { useMyNotifications, useMarkNotificationsRead } from './hooks/useRealData';
import type { AppNotification, NotificationType } from './lib/types';

type Props = { userId: string; companyId: string };

const typeLabel: Record<NotificationType, string> = {
  incident_created:     'Nueva avería reportada',
  incident_acknowledged:'Avería reconocida',
  incident_linked:      'Avería vinculada a orden',
  incident_closed:      'Avería cerrada',
  service_scheduled:     'Visita programada',
  service_rescheduled:   'Visita reprogramada',
  service_completed:     'Mantenimiento finalizado',
  gate_out_of_service:   'Portón fuera de servicio',
};

function NotificationItem({
  n,
  onRead,
}: {
  n: AppNotification;
  onRead: (id: string) => void;
}) {
  const d = new Date(n.created_at).toLocaleDateString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  return (
    <div className={`notif-item${n.is_read ? ' notif-item--read' : ''}`}>
      <div className="notif-top">
        <span className="notif-type">{typeLabel[n.type] ?? n.type}</span>
        <span className="notif-date">{d}</span>
        {!n.is_read && (
          <button className="notif-mark" onClick={() => onRead(n.id)} title="Marcar como leída">
            ✓
          </button>
        )}
      </div>
      <div className="notif-title">{n.title}</div>
      {n.body && <div className="notif-body">{n.body}</div>}
    </div>
  );
}

export default function NotificationsPanel({ userId, companyId }: Props) {
  const notifsQ = useMyNotifications(userId, companyId);
  const markRead = useMarkNotificationsRead(userId, companyId);

  const notifications = notifsQ.data ?? [];
  const unread = notifications.filter(n => !n.is_read);

  const markAll = () => {
    const ids = unread.map(n => n.id);
    if (ids.length) markRead.mutate(ids);
  };

  return (
    <div className="notif-panel">
      <div className="notif-header">
        <h2 className="notif-title-row"><Bell size={16} /> Avisos</h2>
        {unread.length > 0 && (
          <button
            className="notif-mark-all"
            disabled={markRead.isPending}
            onClick={markAll}
          >
            <CheckCheck size={14} /> Marcar todas como leídas
          </button>
        )}
      </div>

      {notifsQ.isLoading && <p className="notif-empty">Cargando…</p>}
      {!notifsQ.isLoading && notifications.length === 0 && (
        <p className="notif-empty">No hay notificaciones.</p>
      )}

      {unread.length > 0 && (
        <section className="notif-group">
          <div className="notif-group-label">Sin leer</div>
          {unread.map(n => (
            <NotificationItem key={n.id} n={n} onRead={id => markRead.mutate([id])} />
          ))}
        </section>
      )}

      {notifications.filter(n => n.is_read).length > 0 && (
        <section className="notif-group notif-group--read">
          <div className="notif-group-label">Leídas</div>
          {notifications
            .filter(n => n.is_read)
            .map(n => (
              <NotificationItem key={n.id} n={n} onRead={() => {}} />
            ))}
        </section>
      )}
    </div>
  );
}
