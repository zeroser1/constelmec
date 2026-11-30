-- Record and display server timestamps. In-progress views disclose labels and times only.
CREATE OR REPLACE FUNCTION public.inspection_control_timeline(p_visit_id uuid)
RETURNS TABLE(control_key text, checked_at timestamptz, revised_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT c.control_key, c.created_at, max(r.created_at)
  FROM public.visits v
  JOIN public.inspection_controls c ON c.visit_id = v.id AND c.company_id = v.company_id
  LEFT JOIN public.inspection_corrections r ON r.inspection_control_id = c.id AND r.company_id = c.company_id
  WHERE v.id = p_visit_id AND auth.uid() IS NOT NULL
    AND (app_private.is_platform_admin() OR EXISTS (
      SELECT 1 FROM public.memberships m
      WHERE m.user_id = auth.uid() AND m.company_id = v.company_id AND m.active
        AND (m.role IN ('customer', 'admin') OR
          (m.role = 'technician' AND app_private.tech_can_access_company(v.company_id)))
    ))
  GROUP BY c.id, c.control_key, c.created_at
  ORDER BY c.created_at, c.id
$$;

CREATE OR REPLACE FUNCTION public.monitor_inspection_progress(p_company_id uuid DEFAULT NULL)
RETURNS TABLE(visit_id uuid, order_id uuid, gate_id uuid, technician_name text,
  started_at timestamptz, last_seen_at timestamptz, controls_done integer,
  controls_total integer, last_control_label text, last_activity_at timestamptz,
  last_activity_kind text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH allowed AS MATERIALIZED (
    SELECT v.id, v.company_id, v.gate_id, v.started_at, v.responsible_user_id, o.id AS order_id
    FROM public.visits v
    JOIN public.service_orders o ON o.inspection_visit_id = v.id
      AND o.company_id = v.company_id AND o.gate_id = v.gate_id
    WHERE v.status = 'in_progress' AND o.status = 'in_progress'
      AND (p_company_id IS NULL OR v.company_id = p_company_id)
      AND auth.uid() IS NOT NULL
      AND (app_private.is_platform_admin() OR EXISTS (
        SELECT 1 FROM public.memberships m
        WHERE m.company_id = v.company_id AND m.user_id = auth.uid()
          AND m.active AND m.role IN ('customer', 'admin')
      ))
  )
  SELECT a.id, a.order_id, a.gate_id, coalesce(tp.name, ''), a.started_at,
    h.last_seen_at, activity.done, 8, activity.label, activity.at, activity.kind
  FROM allowed a
  LEFT JOIN LATERAL (
    SELECT h.last_seen_at, h.user_id
    FROM public.live_inspection_heartbeats h
    WHERE h.visit_id = a.id AND h.company_id = a.company_id AND h.order_id = a.order_id
    ORDER BY h.last_seen_at DESC, h.user_id LIMIT 1
  ) h ON true
  LEFT JOIN LATERAL (
    SELECT concat_ws(' ', t.first_name, t.last_name) AS name
    FROM public.technician_profiles t
    WHERE t.user_id = coalesce(h.user_id, a.responsible_user_id)
      AND t.company_id = a.company_id
    ORDER BY t.id LIMIT 1
  ) tp ON true
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS done,
      (array_agg(CASE c.control_key
        WHEN 'structure' THEN 'Integridad y estructura' WHEN 'guides' THEN 'Guías y rodillos'
        WHEN 'motor' THEN 'Motor y transmisión' WHEN 'electrical' THEN 'Tablero eléctrico'
        WHEN 'photocells' THEN 'Fotocélulas' WHEN 'emergency' THEN 'Parada de emergencia'
        WHEN 'opening' THEN 'Prueba de apertura' WHEN 'closing' THEN 'Prueba de cierre'
      END ORDER BY event.at DESC, c.id DESC))[1] AS label,
      max(event.at) AS at,
      (array_agg(CASE WHEN r.at IS NULL THEN 'check' ELSE 'revision' END
        ORDER BY event.at DESC, c.id DESC))[1] AS kind
    FROM public.inspection_controls c
    LEFT JOIN LATERAL (
      SELECT max(r.created_at) AS at FROM public.inspection_corrections r
      WHERE r.inspection_control_id = c.id AND r.company_id = c.company_id
    ) r ON true
    CROSS JOIN LATERAL (SELECT greatest(c.created_at, r.at) AS at) event
    WHERE c.visit_id = a.id AND c.company_id = a.company_id
      AND c.control_key IN ('structure','guides','motor','electrical','photocells','emergency','opening','closing')
  ) activity
  ORDER BY coalesce(activity.at, a.started_at) DESC NULLS LAST, a.id
$$;

REVOKE EXECUTE ON FUNCTION public.inspection_control_timeline(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.monitor_inspection_progress(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inspection_control_timeline(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.monitor_inspection_progress(uuid) TO authenticated;

-- Keep the original check note and the revision reason intact. Only new events
-- explicitly marked as observation writes can replace the editable observation.
ALTER TABLE public.inspection_corrections
  ADD COLUMN records_observation boolean NOT NULL DEFAULT false,
  ADD COLUMN observation_text text;

CREATE OR REPLACE FUNCTION public.tech_save_pilot_control(p_order_id uuid, p_visit_id uuid, p_key text, p_label text, p_result public.control_result, p_note text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_company uuid; v_id uuid; v_original public.inspection_controls%rowtype; v_note text; v_current public.control_result;
begin
 select o.company_id into v_company
 from public.service_orders o
 join public.companies access_company on access_company.id = o.company_id and app_private.tech_can_access_company(o.company_id)
 join public.visits v on v.id=p_visit_id and v.company_id=o.company_id and v.gate_id=o.gate_id
                      and v.status='in_progress'
 where o.id=p_order_id
   and o.inspection_visit_id=p_visit_id
   and o.status='in_progress'
   and exists(select 1 from public.memberships m where m.user_id=auth.uid() and m.company_id=o.company_id and m.role='technician' and m.active)
 for update of o;
 if v_company is null then raise exception 'Inspección no autorizada' using errcode='42501'; end if;
 if p_key is null or length(trim(p_key))=0 or length(p_key)>80 or p_label is null or length(trim(p_label))=0 or length(p_label)>200 or length(coalesce(p_note,''))>1000 then raise exception 'Control inválido'; end if;
 v_note:=nullif(trim(p_note),'');
 if p_result = 'fault'::public.control_result and length(coalesce(v_note, '')) < 10 then raise exception 'Describí la falla con al menos 10 caracteres'; end if;
 select * into v_original from public.inspection_controls where visit_id=p_visit_id and control_key=p_key;
 if found then
   select coalesce((select corrected_result from public.inspection_corrections where inspection_control_id=v_original.id order by created_at desc,id desc limit 1),v_original.result) into v_current;
   if v_current='fault' and p_result<>'fault' then raise exception 'Para cambiar una falla, explicá la corrección en el formulario'; end if;
   insert into public.inspection_corrections(company_id,inspection_control_id,actor_user_id,corrected_result,reason,idempotency_key,records_observation,observation_text)
   values(v_company,v_original.id,auth.uid(),p_result,coalesce(v_note,'Actualización del resultado durante inspección en curso'),gen_random_uuid(),true,v_note);
   return v_original.id;
 end if;
 insert into public.inspection_controls(company_id,visit_id,control_key,control_label,result,note) values(v_company,p_visit_id,p_key,p_label,p_result,v_note) returning id into v_id;
 return v_id;
end $function$;

CREATE OR REPLACE FUNCTION public.tech_get_pilot_progress(p_order_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_visit public.visits%rowtype; v_data jsonb;
begin
 select v.* into v_visit
 from public.visits v
 join public.service_orders o on o.inspection_visit_id=v.id
 join public.companies access_company on access_company.id = o.company_id and app_private.tech_can_access_company(o.company_id)
 where o.id=p_order_id
   and v.status='in_progress'
   and o.status='in_progress'
   and v.company_id=o.company_id
   and v.gate_id=o.gate_id
   and exists(select 1 from public.memberships m where m.user_id=auth.uid() and m.company_id=o.company_id and m.role='technician' and m.active)
 limit 1;
 if not found then return null; end if;
 select jsonb_build_object('visit_id',v_visit.id,'controls',coalesce(jsonb_agg(jsonb_build_object('key',c.control_key,'result',coalesce((select ic.corrected_result::text from public.inspection_corrections ic where ic.inspection_control_id=c.id order by ic.created_at desc,ic.id desc limit 1),c.result::text),'note',CASE WHEN latest_note.id IS NULL THEN c.note ELSE latest_note.observation_text END,'original_result',c.result::text)) filter(where c.id is not null),'[]'::jsonb)) into v_data from public.inspection_controls c
 left join lateral (
   select r.id, r.observation_text
   from public.inspection_corrections r
   where r.inspection_control_id=c.id and r.company_id=c.company_id and r.records_observation
   order by r.created_at desc, r.id desc limit 1
 ) latest_note on true
 where c.visit_id=v_visit.id and c.company_id=v_visit.company_id;
 return v_data;
end $function$;
