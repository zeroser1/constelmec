ALTER TABLE public.visits
  ADD COLUMN checklist_version smallint NOT NULL DEFAULT 1 CHECK (checklist_version IN (1,2)),
  ADD COLUMN checklist_extra_note text CHECK (length(checklist_extra_note) <= 2000);

CREATE FUNCTION app_private.gate_checklist_v2() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path TO '' AS $catalog$
 SELECT '[["catalog_01","Control Colocación de tubos dentro de guías"],["catalog_02","Control Configuración de PLC"],["catalog_03","Control Direccionamiento de fotocélula"],["catalog_04","Control Lavado de lona"],["catalog_05","Control Pintado de espiras"],["catalog_06","Control Pintado de estructura del portón"],["catalog_07","Control de cableado"],["catalog_08","Control de capacitores"],["catalog_09","Control de contactores"],["catalog_10","Control de espejo reflectivo"],["catalog_11","Control de fusibles"],["catalog_12","Control de interruptores termomagnéticos"],["catalog_13","Control de levas de fin de carrera"],["catalog_14","Control de motor-reductor"],["catalog_15","Control de parada de emergencia"],["catalog_16","Control de PLC"],["catalog_17","Control de puente rectificador"],["catalog_18","Control de relays"],["catalog_19","Control de sensores"],["catalog_20","Control de transformador"],["catalog_21","Control de zócalos"],["catalog_22","Control del sistema de frenos"],["catalog_23","Control de fines de carrera"],["catalog_24","Control de cadena de transmisión"],["catalog_25","Control de caja soporte de fotocélula"],["catalog_26","Control de espiras"],["catalog_27","Control de guías del portón"],["catalog_28","Control de lonas"],["catalog_29","Control de pulsador de apertura"],["catalog_30","Control de pulsador de tiro"],["catalog_31","Control de tubo contra viento"],["catalog_32","Control de ventanas"],["catalog_33","Control en poleas de eje"],["catalog_34","Control de fajas"]]'::jsonb
$catalog$;

CREATE FUNCTION app_private.required_gate_checks(p_version smallint) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path TO '' AS $$
 SELECT CASE WHEN p_version=2 THEN ARRAY(
   SELECT e->>0 FROM jsonb_array_elements(app_private.gate_checklist_v2()) e
 ) ELSE ARRAY['structure','guides','motor','electrical','photocells','emergency','opening','closing'] END
$$;

CREATE FUNCTION public.tech_save_checklist_extra_note(p_order_id uuid,p_visit_id uuid,p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE company uuid;
BEGIN
 IF length(trim(coalesce(p_note,''))) > 2000 THEN RAISE EXCEPTION 'El texto debe tener hasta 2000 caracteres'; END IF;
 SELECT o.company_id INTO company FROM public.service_orders o
 JOIN public.visits v ON v.id=o.inspection_visit_id AND v.company_id=o.company_id AND v.gate_id=o.gate_id
 WHERE o.id=p_order_id AND v.id=p_visit_id AND o.status='in_progress' AND v.status='in_progress'
   AND v.checklist_version=2 AND app_private.tech_can_access_company(o.company_id)
   AND EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id=auth.uid() AND m.company_id=o.company_id AND m.role='technician' AND m.active)
 FOR UPDATE OF o,v;
 IF company IS NULL THEN RAISE EXCEPTION 'Inspección no autorizada' USING ERRCODE='42501'; END IF;
 UPDATE public.visits SET checklist_extra_note=nullif(trim(coalesce(p_note,'')),'') WHERE id=p_visit_id AND company_id=company;
END
$$;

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
 select jsonb_build_object('visit_id',v_visit.id,'checklist',case when v_visit.checklist_version=2 then app_private.gate_checklist_v2() end,'extra_note',v_visit.checklist_extra_note,'controls',coalesce(jsonb_agg(jsonb_build_object('key',c.control_key,'result',coalesce((select ic.corrected_result::text from public.inspection_corrections ic where ic.inspection_control_id=c.id order by ic.created_at desc,ic.id desc limit 1),c.result::text),'note',c.note,'original_result',c.result::text)) filter(where c.id is not null),'[]'::jsonb)) into v_data from public.inspection_controls c where c.visit_id=v_visit.id and c.company_id=v_visit.company_id;
 return v_data;
end $function$;

CREATE OR REPLACE FUNCTION public.tech_start_catalog_inspection(p_order_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  target public.service_orders%rowtype;
  visit uuid;
begin
  select o.* into target from public.service_orders o
  where o.id=p_order_id and o.status in ('scheduled','in_progress')
    and app_private.tech_assigned_to_gate(o.company_id,o.gate_id)
  for update of o;
  if not found then
    raise exception 'Orden no autorizada o no disponible' using errcode='42501';
  end if;
  visit := target.inspection_visit_id;
  if visit is null then
    insert into public.visits(company_id,gate_id,status,responsible_user_id,started_at,checklist_version)
    values(target.company_id,target.gate_id,'in_progress',auth.uid(),now(),2)
    returning id into visit;
  elsif not exists (
    select 1 from public.visits v where v.id=visit and v.company_id=target.company_id
      and v.gate_id=target.gate_id and v.status='in_progress'
  ) then
    raise exception 'La visita vinculada no está activa o no corresponde a la orden' using errcode='42501';
  end if;
  update public.service_orders set status='in_progress', inspection_visit_id=visit
  where id=target.id and (status<>'in_progress' or inspection_visit_id is null);
  return public.tech_get_pilot_progress(p_order_id);
end;
$function$;

CREATE OR REPLACE FUNCTION public.tech_finish_pilot_order(p_order_id uuid, p_visit_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_company uuid; required text[]; v_version smallint;
begin
 select o.company_id,v.checklist_version into v_company,v_version
 from public.service_orders o
 join public.companies access_company on access_company.id = o.company_id and app_private.tech_can_access_company(o.company_id)
 join public.visits v on v.id=p_visit_id and v.company_id=o.company_id and v.gate_id=o.gate_id
                      and v.status='in_progress'
 where o.id=p_order_id
   and o.inspection_visit_id=p_visit_id
   and o.status='in_progress'
   and exists(select 1 from public.memberships m where m.user_id=auth.uid() and m.company_id=o.company_id and m.role='technician' and m.active)
 for update of o, v;
 if v_company is null then raise exception 'Inspección no autorizada' using errcode='42501'; end if;
 required := app_private.required_gate_checks(v_version);
 if (select count(distinct control_key) from public.inspection_controls
     where visit_id=p_visit_id and company_id=v_company and control_key=any(required)
 ) <> cardinality(required) then raise exception 'Completá los % controles antes de finalizar',cardinality(required); end if;
 update public.visits        set status='closed',    closed_at=now()    where id=p_visit_id    and status='in_progress';
 update public.service_orders set status='completed', completed_at=now() where id=p_order_id    and status='in_progress';
end $function$;

CREATE OR REPLACE FUNCTION public.gate_inspection_activity(p_gate_id uuid, p_order_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH inspection AS MATERIALIZED (
    SELECT v.id, v.company_id, v.started_at, v.checklist_version, v.checklist_extra_note, o.status, o.completed_at
    FROM public.visits v
    JOIN public.service_orders o ON o.inspection_visit_id = v.id
      AND o.company_id = v.company_id AND o.gate_id = v.gate_id
    WHERE v.gate_id = p_gate_id
      AND ((o.status = 'in_progress' AND v.status = 'in_progress') OR o.status = 'completed')
      AND (p_order_id IS NULL OR o.id = p_order_id)
      AND auth.uid() IS NOT NULL
      AND (app_private.is_platform_admin() OR EXISTS (
        SELECT 1 FROM public.memberships m
        WHERE m.user_id = auth.uid() AND m.company_id = v.company_id
          AND m.active AND m.role IN ('customer', 'admin')
      ))
    ORDER BY (o.status = 'in_progress') DESC, v.started_at DESC NULLS LAST, v.id DESC
    LIMIT 1
  ), controls AS MATERIALIZED (
    SELECT c.id, c.company_id, c.control_key, c.control_label, c.result, c.note, c.created_at
    FROM inspection i
    JOIN public.inspection_controls c ON c.visit_id = i.id AND c.company_id = i.company_id
    WHERE c.control_key=any(app_private.required_gate_checks(i.checklist_version))
       OR (i.checklist_version=1 AND c.control_key IN ('fabric_window','fabric_sheet','fabric_bars'))
  ), events AS (
    SELECT id, 'start' AS kind, started_at AS occurred_at, NULL::text AS control_key,
           NULL::text AS label, NULL::text AS result, NULL::text AS note
    FROM inspection WHERE started_at IS NOT NULL
    UNION ALL
    SELECT id, 'check', created_at, control_key, control_label, result::text, CASE WHEN result::text='fault' THEN note END FROM controls
    UNION ALL
    SELECT r.id, 'revision', r.created_at, c.control_key, c.control_label, r.corrected_result::text, CASE WHEN r.corrected_result::text='fault' THEN r.reason END
    FROM controls c
    JOIN public.inspection_corrections r ON r.inspection_control_id = c.id AND r.company_id = c.company_id
    UNION ALL
    SELECT id, 'finish', completed_at, NULL, NULL, NULL, NULL
    FROM inspection WHERE status = 'completed' AND completed_at IS NOT NULL
  )
  SELECT jsonb_build_object(
    'visitId', i.id,
    'status', i.status,
    'done', (SELECT count(distinct control_key) FROM controls WHERE control_key=any(app_private.required_gate_checks(i.checklist_version))),
    'total', cardinality(app_private.required_gate_checks(i.checklist_version)),
    'extraNote', i.checklist_extra_note,
    'events', coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY occurred_at DESC,
                            CASE kind WHEN 'finish' THEN 0 WHEN 'revision' THEN 1 WHEN 'check' THEN 2 ELSE 3 END,
                            id DESC) FROM events e), '[]'::jsonb)
  )
  FROM inspection i
$function$;

CREATE OR REPLACE FUNCTION public.monitor_live_inspections()
 RETURNS TABLE(visit_id uuid, order_id uuid, company_id uuid, company_name text, gate_id uuid, gate_code text, gate_description text, facility_name text, technician_name text, started_at timestamp with time zone, last_seen_at timestamp with time zone, controls_done bigint, controls_total integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select v.id, o.id, v.company_id, c.name::text, g.id, g.code::text, g.description::text,
        f.name::text, concat_ws(' ',tp.first_name,tp.last_name)::text,
        v.started_at, h.last_seen_at, count(distinct ic.control_key)::bigint, cardinality(app_private.required_gate_checks(v.checklist_version))
 from (
   select distinct on (visit_id) visit_id, order_id, company_id, user_id, last_seen_at
   from public.live_inspection_heartbeats
   where last_seen_at > now() - interval '5 minutes'
   order by visit_id, last_seen_at desc
 ) h
 join public.visits v on v.id=h.visit_id and v.company_id=h.company_id
 join public.service_orders o on o.id=h.order_id and o.inspection_visit_id=v.id and o.company_id=v.company_id
 join public.gates g on g.id=v.gate_id and g.company_id=v.company_id
 join public.companies c on c.id=v.company_id
 left join public.facilities f on f.id=g.facility_id
 left join public.technician_profiles tp on tp.user_id=h.user_id and tp.company_id=v.company_id
 left join public.inspection_controls ic on ic.visit_id=v.id and ic.company_id=v.company_id
   and ic.control_key=any(app_private.required_gate_checks(v.checklist_version))
 where auth.uid() is not null
   and v.status::text='in_progress' and o.status='in_progress'
   and exists(select 1 from public.memberships m where m.user_id=auth.uid() and m.company_id=v.company_id and m.active and m.role::text in ('admin','customer'))
 group by v.id,o.id,v.company_id,c.name,v.checklist_version,g.id,g.code,g.description,f.name,tp.first_name,tp.last_name,v.started_at,h.last_seen_at
 order by h.last_seen_at desc
$function$;

REVOKE EXECUTE ON FUNCTION app_private.gate_checklist_v2(),app_private.required_gate_checks(smallint) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.tech_start_catalog_inspection(uuid),public.tech_save_checklist_extra_note(uuid,uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tech_start_catalog_inspection(uuid),public.tech_save_checklist_extra_note(uuid,uuid,text) TO authenticated;
