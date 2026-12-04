import { useCompanyServiceOrders, useCustomerIncidents } from '../hooks/useRealData';
import { serviceClock, useGateFollowUp } from '../hooks/useServiceFollowUp';

const incidentStatus = { open: 'Recibida', acknowledged: 'En revisión', linked: 'Con orden vinculada', closed: 'Cerrada' };

export default function CustomerGateOverview({ companyId, gateId }: { companyId: string; gateId: string }) {
  const followUp = useGateFollowUp(companyId, gateId);
  const incidents = useCustomerIncidents(companyId);
  const orders = useCompanyServiceOrders(companyId);
  const reports = (incidents.data ?? []).filter(incident => incident.gate_id === gateId);
  const next = (orders.data ?? []).find(order => order.gate_id === gateId
    && ['scheduled', 'rescheduled'].includes(order.status) && Date.parse(order.scheduled_end) >= Date.now());
  return <>
    {followUp.data && <section className="service-overview" aria-label="Próximo paso">
      <h3>Próximo paso</h3>
      <p>{followUp.data.next_step || 'No quedaron acciones pendientes.'}</p>
      {followUp.data.due_date && <p>Fecha prevista · {followUp.data.due_date.split('-').reverse().join('/')}</p>}
      <small>Actualizado · <time dateTime={followUp.data.updated_at}>{serviceClock.format(new Date(followUp.data.updated_at))}</time></small>
    </section>}
    {next && <section className="service-overview"><h3>Próxima visita</h3>
      <time dateTime={next.scheduled_start}>{serviceClock.format(new Date(next.scheduled_start))}</time>
    </section>}
    {reports.length > 0 && <section className="service-overview" aria-label="Averías del portón">
      <h3>Averías reportadas</h3>
      <ul>{reports.map(incident => {
        const order = orders.data?.find(item => item.id === incident.linked_order_id && item.gate_id === gateId);
        const scheduled = order && ['scheduled', 'rescheduled'].includes(order.status);
        return <li key={incident.id}>
          <strong>{incident.title}</strong> · {scheduled ? 'Visita programada' : incidentStatus[incident.status]}
          {scheduled && <> · <time dateTime={order.scheduled_start}>{serviceClock.format(new Date(order.scheduled_start))}</time></>}
          {!scheduled && <> · <time dateTime={incident.created_at}>{serviceClock.format(new Date(incident.created_at))}</time></>}
        </li>;
      })}</ul>
    </section>}
    {(followUp.isError || incidents.isError) && <p role="status" className="cust-error">Parte del seguimiento del portón no está disponible.</p>}
  </>;
}
