CREATE TABLE public.gate_follow_ups (
  gate_id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL REFERENCES public.service_orders(id),
  next_step text NOT NULL CHECK (length(next_step) <= 500),
  technician_id uuid REFERENCES public.technician_profiles(id),
  due_date date,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (gate_id, company_id) REFERENCES public.gates(id, company_id)
);
ALTER TABLE public.gate_follow_ups ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.gate_follow_ups TO authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.gate_follow_ups FROM anon, authenticated;
CREATE POLICY follow_up_company_read ON public.gate_follow_ups FOR SELECT TO authenticated
  USING (app_private.is_platform_admin() OR app_private.has_membership(company_id, ARRAY['customer','admin']::public.member_role[]));

CREATE FUNCTION app_private.can_manage_service_company(p_company uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL AND (app_private.is_platform_admin()
    OR app_private.has_membership(p_company, ARRAY['admin']::public.member_role[]))
$$;
REVOKE EXECUTE ON FUNCTION app_private.can_manage_service_company(uuid) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.admin_save_gate_follow_up(
  p_order_id uuid, p_state public.gate_operational_state, p_next_step text,
  p_technician_id uuid DEFAULT NULL, p_due_date date DEFAULT NULL
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE o public.service_orders%ROWTYPE; step text := trim(coalesce(p_next_step, ''));
BEGIN
  SELECT * INTO o FROM public.service_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR NOT app_private.can_manage_service_company(o.company_id) OR o.status <> 'completed' THEN
    RAISE EXCEPTION 'La orden finalizada no está disponible.' USING ERRCODE = '42501';
  END IF;
  IF p_state IS NULL OR length(step) > 500 OR (step = '' AND (p_technician_id IS NOT NULL OR p_due_date IS NOT NULL)) THEN
    RAISE EXCEPTION 'Indicá el estado y describí el próximo paso si asignás responsable o fecha.' USING ERRCODE = '22023';
  END IF;
  IF p_technician_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.technician_profiles t
    JOIN public.technician_company_assignments a ON a.technician_id = t.id
    WHERE t.id = p_technician_id AND t.active AND a.company_id = o.company_id AND a.active
  ) THEN RAISE EXCEPTION 'El técnico no está habilitado para esta empresa.' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM public.gates WHERE id = o.gate_id AND company_id = o.company_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.service_orders newer WHERE newer.gate_id = o.gate_id AND newer.company_id = o.company_id
     AND newer.status='completed' AND (newer.completed_at, newer.id) > (o.completed_at, o.id)) THEN
    RAISE EXCEPTION 'Actualizá el estado desde el último mantenimiento finalizado.' USING ERRCODE='22023';
  END IF;
  UPDATE public.gates SET operational_state = p_state WHERE id = o.gate_id AND company_id = o.company_id;
  INSERT INTO public.gate_follow_ups(gate_id, company_id, order_id, next_step, technician_id, due_date)
  VALUES(o.gate_id, o.company_id, o.id, step, p_technician_id, p_due_date)
  ON CONFLICT (gate_id) DO UPDATE SET order_id=excluded.order_id, next_step=excluded.next_step,
    technician_id=excluded.technician_id, due_date=excluded.due_date, updated_at=now();
END
$$;

CREATE FUNCTION public.admin_service_inbox()
RETURNS TABLE(kind text, company_id uuid, gate_id uuid, gate_code text, order_id uuid, title text, since timestamptz, incident_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT 'incident', i.company_id, i.gate_id, g.code, NULL::uuid, i.title, i.created_at, i.id
  FROM public.customer_incidents i JOIN public.gates g ON g.id=i.gate_id AND g.company_id=i.company_id
  WHERE i.status='open' AND app_private.can_manage_service_company(i.company_id)
  UNION ALL
  SELECT CASE WHEN assigned.present THEN 'unscheduled' ELSE 'unassigned' END,
         o.company_id, o.gate_id, g.code, o.id,
         CASE WHEN assigned.present THEN 'Listo para programar' ELSE 'Orden sin técnico' END, o.created_at, NULL::uuid
  FROM public.service_orders o JOIN public.gates g ON g.id=o.gate_id AND g.company_id=o.company_id
  CROSS JOIN LATERAL (SELECT o.assigned_technician_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM public.service_order_technicians t WHERE t.service_order_id=o.id AND t.company_id=o.company_id AND t.active
  ) AS present) assigned
  WHERE o.status IN ('unassigned','scheduled','rescheduled') AND app_private.can_manage_service_company(o.company_id)
    AND (o.status='unassigned' OR NOT assigned.present)
  UNION ALL
  SELECT 'fault', o.company_id, o.gate_id, g.code, o.id, 'Falla pendiente de revisión', o.completed_at, NULL::uuid
  FROM public.service_orders o JOIN public.gates g ON g.id=o.gate_id AND g.company_id=o.company_id
  WHERE o.status='completed' AND app_private.can_manage_service_company(o.company_id)
    AND NOT EXISTS (SELECT 1 FROM public.service_orders newer WHERE newer.gate_id=o.gate_id AND newer.company_id=o.company_id
                    AND newer.status='completed' AND (newer.completed_at,newer.id)>(o.completed_at,o.id))
    AND NOT EXISTS (SELECT 1 FROM public.gate_follow_ups f WHERE f.gate_id=o.gate_id AND f.updated_at>=o.completed_at)
    AND EXISTS (
      SELECT 1 FROM public.inspection_controls c
      WHERE c.visit_id=o.inspection_visit_id AND c.company_id=o.company_id
        AND coalesce((SELECT r.corrected_result FROM public.inspection_corrections r
                     WHERE r.inspection_control_id=c.id AND r.company_id=c.company_id
                     ORDER BY r.created_at DESC,r.id DESC LIMIT 1),c.result)::text='fault'
    )
  UNION ALL
  SELECT 'follow_up', f.company_id, f.gate_id, g.code, f.order_id, f.next_step, f.updated_at, NULL::uuid
  FROM public.gate_follow_ups f JOIN public.gates g ON g.id=f.gate_id AND g.company_id=f.company_id
  WHERE f.next_step<>'' AND app_private.can_manage_service_company(f.company_id)
  ORDER BY 6 ASC NULLS LAST
$$;

CREATE FUNCTION public.admin_technician_conflicts(
  p_company_id uuid, p_start timestamptz, p_end timestamptz, p_technicians uuid[], p_exclude_order uuid DEFAULT NULL
)
RETURNS TABLE(technician_id uuid, scheduled_start timestamptz, scheduled_end timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT DISTINCT t.technician_id, o.scheduled_start, o.scheduled_end
  FROM public.service_order_technicians t JOIN public.service_orders o ON o.id=t.service_order_id AND o.company_id=t.company_id
  JOIN public.technician_company_assignments a ON a.technician_id=t.technician_id AND a.company_id=p_company_id AND a.active
  WHERE app_private.can_manage_service_company(p_company_id) AND t.active AND t.technician_id=ANY(p_technicians)
    AND o.status IN ('scheduled','rescheduled','in_progress') AND o.id IS DISTINCT FROM p_exclude_order
    AND o.scheduled_start < p_end AND o.scheduled_end > p_start
  UNION
  SELECT DISTINCT o.assigned_technician_id, o.scheduled_start, o.scheduled_end
  FROM public.service_orders o
  JOIN public.technician_company_assignments a ON a.technician_id=o.assigned_technician_id AND a.company_id=p_company_id AND a.active
  WHERE app_private.can_manage_service_company(p_company_id) AND o.assigned_technician_id=ANY(p_technicians)
    AND o.status IN ('scheduled','rescheduled','in_progress') AND o.id IS DISTINCT FROM p_exclude_order
    AND o.scheduled_start < p_end AND o.scheduled_end > p_start
$$;

CREATE FUNCTION public.admin_change_service_time(p_order_id uuid, p_start timestamptz, p_end timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE o public.service_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM public.service_orders WHERE id=p_order_id FOR UPDATE;
  IF NOT FOUND OR NOT app_private.can_manage_service_company(o.company_id) OR o.status NOT IN ('scheduled','rescheduled') THEN
    RAISE EXCEPTION 'La orden no está disponible para reprogramar.' USING ERRCODE='42501';
  END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end<=p_start THEN
    RAISE EXCEPTION 'El fin debe ser posterior al inicio.' USING ERRCODE='22023';
  END IF;
  UPDATE public.service_orders SET scheduled_start=p_start, scheduled_end=p_end WHERE id=o.id
    AND (scheduled_start,scheduled_end) IS DISTINCT FROM (p_start,p_end);
END
$$;

ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('incident_created','incident_acknowledged','incident_linked','incident_closed',
                  'service_scheduled','service_rescheduled','service_completed','gate_out_of_service'));

CREATE FUNCTION app_private.notify_customer_service_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE kind text; heading text; detail text; gate_code text;
BEGIN
  IF TG_TABLE_NAME='gates' THEN
    IF NEW.operational_state::text<>'out_of_service' OR OLD.operational_state IS NOT DISTINCT FROM NEW.operational_state THEN RETURN NEW; END IF;
    kind:='gate_out_of_service'; heading:='Portón fuera de servicio'; detail:=NEW.code;
  ELSE
    IF NEW.status='completed' AND TG_OP='UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
      kind:='service_completed'; heading:='Mantenimiento finalizado';
    ELSIF NEW.status IN ('scheduled','rescheduled') THEN
      IF TG_OP='INSERT' THEN
        IF NEW.notes='Iniciada espontáneamente por técnico' THEN RETURN NEW; END IF;
        kind:='service_scheduled'; heading:='Visita programada';
      ELSIF OLD.status NOT IN ('scheduled','rescheduled') THEN
        kind:='service_scheduled'; heading:='Visita programada';
      ELSIF (OLD.scheduled_start,OLD.scheduled_end) IS DISTINCT FROM (NEW.scheduled_start,NEW.scheduled_end) THEN
        kind:='service_rescheduled'; heading:='Visita reprogramada';
      END IF;
    END IF;
    IF kind IS NULL THEN RETURN NEW; END IF;
    SELECT code INTO gate_code FROM public.gates WHERE id=NEW.gate_id AND company_id=NEW.company_id;
    detail:=CASE WHEN kind='service_completed' THEN gate_code ELSE concat_ws(' · ',gate_code,
      to_char(NEW.scheduled_start AT TIME ZONE 'America/Argentina/Buenos_Aires','DD/MM/YYYY HH24:MI')) END;
  END IF;
  INSERT INTO public.notifications(company_id,recipient_user_id,type,title,body,idempotency_key)
  SELECT NEW.company_id,m.user_id,kind,heading,detail,gen_random_uuid()
  FROM (SELECT DISTINCT user_id FROM public.memberships WHERE company_id=NEW.company_id AND active AND role='customer') m;
  RETURN NEW;
END
$$;
REVOKE EXECUTE ON FUNCTION app_private.notify_customer_service_event() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER notify_customer_service_order AFTER INSERT OR UPDATE OF status,scheduled_start,scheduled_end
  ON public.service_orders FOR EACH ROW EXECUTE FUNCTION app_private.notify_customer_service_event();
CREATE TRIGGER notify_customer_gate_outage AFTER UPDATE OF operational_state
  ON public.gates FOR EACH ROW EXECUTE FUNCTION app_private.notify_customer_service_event();

REVOKE EXECUTE ON FUNCTION public.admin_save_gate_follow_up(uuid, public.gate_operational_state, text, uuid, date),
  public.admin_service_inbox(), public.admin_technician_conflicts(uuid,timestamptz,timestamptz,uuid[],uuid),
  public.admin_change_service_time(uuid,timestamptz,timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_save_gate_follow_up(uuid, public.gate_operational_state, text, uuid, date),
  public.admin_service_inbox(), public.admin_technician_conflicts(uuid,timestamptz,timestamptz,uuid[],uuid),
  public.admin_change_service_time(uuid,timestamptz,timestamptz) TO authenticated;
