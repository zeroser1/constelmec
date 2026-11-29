-- Migration 023: Company-based tech authorization — v3
-- Reconciles PROD with DEV for the full inspection circuit.
-- FOR PROD ONLY: ChatGPT will not apply RPCs that DEV already has in advanced form.
-- v1: NO-GO (B-01..B-03/M-01). v2: NO-GO (B-04/B-05/M-02/M-03). v3: all addressed.
--
-- B-04: tech_create_spontaneous_order status check covers in_progress+scheduled
-- B-05: tech_assigned_to_gate updated to DEV body (delegates to tech_can_access_company)
-- M-02: service_orders_member_read replaced with DEV's admin+customer+tech body
-- M-03: tech_live_heartbeat, admin_schedule_service_order, photo slot/confirm reconciled
-- 8 RLS policies reconciled: companies, facilities, gates, visits,
--   inspection_controls, inspection_corrections, service_orders, customer_observations
-- tech_get_pilot_progress: added v.company_id/gate_id match (ChatGPT directive)

-- ══════════════════════════════════════════════════════════════════════════════
-- 0. app_private.tech_can_access_company (idempotent — same as migration 022)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION app_private.tech_can_access_company(p_company uuid)
RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND app_private.has_membership(p_company, array['technician'::public.member_role])
    AND EXISTS (
      SELECT 1
      FROM public.technician_profiles tp
      JOIN public.technician_company_assignments tca
        ON tca.technician_id = tp.id
       AND tca.company_id = p_company
       AND tca.active = true
      JOIN public.companies c ON c.id = p_company AND c.active = true
      WHERE tp.user_id = (SELECT auth.uid())
        AND tp.active = true
    );
$$;
REVOKE ALL ON FUNCTION app_private.tech_can_access_company(uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION app_private.tech_can_access_company(uuid) TO authenticated;

-- ══════════════════════════════════════════════════════════════════════════════
-- 1. app_private.tech_assigned_to_gate — B-05: DEV body (delegates to tech_can_access_company)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION app_private.tech_assigned_to_gate(p_company uuid, p_gate uuid)
RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $function$
  select app_private.tech_can_access_company(p_company)
     and exists (
       select 1 from public.gates g
       where g.id = p_gate and g.company_id = p_company
     );
$function$;
REVOKE ALL ON FUNCTION app_private.tech_assigned_to_gate(uuid, uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION app_private.tech_assigned_to_gate(uuid, uuid) TO authenticated;

-- ══════════════════════════════════════════════════════════════════════════════
-- 2. RLS policies — 8 reconciliations (M-02 / ChatGPT-verified DEV bodies)
-- ══════════════════════════════════════════════════════════════════════════════

-- companies (uses table PK 'id' as company identifier)
DROP POLICY IF EXISTS companies_read ON public.companies;
CREATE POLICY companies_read ON public.companies
  FOR SELECT TO authenticated
  USING (
    app_private.has_membership(id, ARRAY['admin'::public.member_role, 'customer'::public.member_role])
    OR app_private.tech_can_access_company(id)
    OR app_private.is_platform_admin()
  );

-- facilities
DROP POLICY IF EXISTS facilities_read ON public.facilities;
CREATE POLICY facilities_read ON public.facilities
  FOR SELECT TO authenticated
  USING (
    app_private.has_membership(company_id, ARRAY['admin'::public.member_role, 'customer'::public.member_role])
    OR app_private.tech_can_access_company(company_id)
    OR app_private.is_platform_admin()
  );

-- gates
DROP POLICY IF EXISTS gates_read ON public.gates;
CREATE POLICY gates_read ON public.gates
  FOR SELECT TO authenticated
  USING (
    app_private.has_membership(company_id, ARRAY['admin'::public.member_role, 'customer'::public.member_role])
    OR app_private.tech_can_access_company(company_id)
    OR app_private.is_platform_admin()
  );

-- visits
DROP POLICY IF EXISTS visits_read ON public.visits;
CREATE POLICY visits_read ON public.visits
  FOR SELECT TO authenticated
  USING (
    app_private.has_membership(company_id, ARRAY['admin'::public.member_role, 'customer'::public.member_role])
    OR app_private.tech_can_access_company(company_id)
    OR app_private.is_platform_admin()
  );

-- inspection_controls
DROP POLICY IF EXISTS controls_read ON public.inspection_controls;
CREATE POLICY controls_read ON public.inspection_controls
  FOR SELECT TO authenticated
  USING (
    app_private.has_membership(company_id, ARRAY['admin'::public.member_role, 'customer'::public.member_role])
    OR app_private.tech_can_access_company(company_id)
    OR app_private.is_platform_admin()
  );

-- inspection_corrections
DROP POLICY IF EXISTS corrections_read ON public.inspection_corrections;
CREATE POLICY corrections_read ON public.inspection_corrections
  FOR SELECT TO authenticated
  USING (
    app_private.has_membership(company_id, ARRAY['admin'::public.member_role, 'customer'::public.member_role])
    OR app_private.tech_can_access_company(company_id)
    OR app_private.is_platform_admin()
  );

-- service_orders: replace member_read (drop tech_read too if exists from v1/v2)
DROP POLICY IF EXISTS service_orders_tech_read ON public.service_orders;
DROP POLICY IF EXISTS service_orders_member_read ON public.service_orders;
CREATE POLICY service_orders_member_read ON public.service_orders
  FOR SELECT TO authenticated
  USING (
    app_private.has_membership(company_id, ARRAY['admin'::public.member_role, 'customer'::public.member_role])
    OR app_private.tech_can_access_company(company_id)
  );
-- service_orders_admin_read is preserved intact.

-- customer_observations (uses can_read_company_data defined in migration 022)
DROP POLICY IF EXISTS observations_read ON public.customer_observations;
CREATE POLICY observations_read ON public.customer_observations
  FOR SELECT TO authenticated
  USING (app_private.can_read_company_data(company_id));

-- ══════════════════════════════════════════════════════════════════════════════
-- 3. tech_start_pilot_order — DEV body (uses tech_assigned_to_gate + visit integrity)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_start_pilot_order(p_order_id uuid)
 RETURNS uuid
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
    insert into public.visits(company_id,gate_id,status,responsible_user_id,started_at)
    values(target.company_id,target.gate_id,'in_progress',auth.uid(),now())
    returning id into visit;
  elsif not exists (
    select 1 from public.visits v where v.id=visit and v.company_id=target.company_id
      and v.gate_id=target.gate_id and v.status='in_progress'
  ) then
    raise exception 'La visita vinculada no está activa o no corresponde a la orden' using errcode='42501';
  end if;
  update public.service_orders set status='in_progress', inspection_visit_id=visit
  where id=target.id and (status<>'in_progress' or inspection_visit_id is null);
  return visit;
end;
$function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 4. tech_finish_pilot_order — DEV body (B-01: no responsible_user_id; B-02: visit integrity)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_finish_pilot_order(p_order_id uuid, p_visit_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_company uuid;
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
 for update of o, v;
 if v_company is null then raise exception 'Inspección no autorizada' using errcode='42501'; end if;
 if (select count(distinct control_key) from public.inspection_controls
     where visit_id=p_visit_id
       and control_key=any(array['structure','guides','motor','electrical','photocells','emergency','opening','closing'])
 ) <> 8 then raise exception 'Completá los ocho controles antes de finalizar'; end if;
 update public.visits        set status='closed',    closed_at=now()    where id=p_visit_id    and status='in_progress';
 update public.service_orders set status='completed', completed_at=now() where id=p_order_id    and status='in_progress';
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 5. tech_save_pilot_control — PROD 6-param signature + B-01/B-02/B-03 fixes
--    No inspection_repairs dependency (not in PROD)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_save_pilot_control(p_order_id uuid, p_visit_id uuid, p_key text, p_label text, p_result control_result, p_note text DEFAULT NULL::text)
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
   insert into public.inspection_corrections(company_id,inspection_control_id,actor_user_id,corrected_result,reason,idempotency_key)
   values(v_company,v_original.id,auth.uid(),p_result,coalesce(v_note,'Actualización del resultado durante inspección en curso'),gen_random_uuid());
   return v_original.id;
 end if;
 insert into public.inspection_controls(company_id,visit_id,control_key,control_label,result,note) values(v_company,p_visit_id,p_key,p_label,p_result,v_note) returning id into v_id;
 return v_id;
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 6. tech_save_pilot_correction — PROD 5-param signature + same auth fixes
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_save_pilot_correction(p_order_id uuid, p_visit_id uuid, p_key text, p_result control_result, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_company uuid; v_control public.inspection_controls%rowtype; v_latest public.control_result;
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
 select * into v_control from public.inspection_controls where visit_id=p_visit_id and control_key=p_key;
 if not found then raise exception 'Control inexistente'; end if;
 select coalesce((select corrected_result from public.inspection_corrections where inspection_control_id=v_control.id order by created_at desc,id desc limit 1),v_control.result) into v_latest;
 if v_latest<>'fault' or p_result='fault' then raise exception 'Esta corrección requiere un cambio desde Falla'; end if;
 if length(trim(coalesce(p_reason,'')))<10 or length(p_reason)>1000 or trim(p_reason)=trim(coalesce(v_control.note,'')) then raise exception 'Explicá qué hiciste para corregir la falla (mínimo 10 caracteres y distinto de la descripción original)'; end if;
 insert into public.inspection_corrections(company_id,inspection_control_id,actor_user_id,corrected_result,reason,idempotency_key) values(v_company,v_control.id,auth.uid(),p_result,trim(p_reason),gen_random_uuid());
 return v_control.id;
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 7. tech_get_pilot_progress — PROD body + auth fix + company_id/gate_id match
-- ══════════════════════════════════════════════════════════════════════════════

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
 select jsonb_build_object('visit_id',v_visit.id,'controls',coalesce(jsonb_agg(jsonb_build_object('key',c.control_key,'result',coalesce((select ic.corrected_result::text from public.inspection_corrections ic where ic.inspection_control_id=c.id order by ic.created_at desc,ic.id desc limit 1),c.result::text),'note',c.note,'original_result',c.result::text)) filter(where c.id is not null),'[]'::jsonb)) into v_data from public.inspection_controls c where c.visit_id=v_visit.id;
 return v_data;
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 8. tech_create_spontaneous_order — DEV body:
--    • profile lookup by user_id only (no company_id — profile may be from home company)
--    • reuse in_progress orders always; scheduled only if same-day (no future-date reuse)
--    • double-checked advisory lock prevents duplicate creation under concurrent load
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_create_spontaneous_order(p_gate_id uuid, p_service_type text DEFAULT 'preventive'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_gate public.gates%rowtype; v_tech uuid; v_order uuid;
begin
  if auth.uid() is null then raise exception 'Autenticación requerida' using errcode='42501'; end if;
  select * into v_gate from public.gates where id=p_gate_id and active=true;
  if not found then raise exception 'Portón inexistente o inactivo'; end if;
  if not app_private.tech_can_access_company(v_gate.company_id)
  then raise exception 'Técnico sin acceso a este cliente' using errcode='42501'; end if;
  if p_service_type not in ('preventive','corrective','emergency')
  then raise exception 'Tipo de servicio inválido'; end if;
  -- Profile lookup by user_id only: technician may have been registered in a different company
  select t.id into v_tech
  from public.technician_profiles t
  where t.user_id = auth.uid() and t.active = true
  limit 1;
  if v_tech is null then raise exception 'Perfil técnico no encontrado' using errcode='42501'; end if;
  -- Fast path: in_progress always; scheduled only same-day (no future-date reuse)
  select o.id into v_order
  from public.service_orders o
  where o.gate_id = p_gate_id
    and (o.status = 'in_progress'
         or (o.status = 'scheduled' and o.scheduled_start::date = current_date))
  order by case when o.status='in_progress' then 0 else 1 end, o.created_at desc
  limit 1;
  if v_order is not null then return v_order; end if;
  -- Slow path: serialize concurrent creation for the same gate
  perform pg_advisory_xact_lock(hashtext(p_gate_id::text));
  -- Re-check inside lock with same same-day constraint
  select o.id into v_order
  from public.service_orders o
  where o.gate_id = p_gate_id
    and (o.status = 'in_progress'
         or (o.status = 'scheduled' and o.scheduled_start::date = current_date))
  order by case when o.status='in_progress' then 0 else 1 end, o.created_at desc
  limit 1;
  if v_order is not null then return v_order; end if;
  -- Create new order and record authorship in service_order_technicians
  insert into public.service_orders(company_id,facility_id,gate_id,assigned_technician_id,service_type,status,scheduled_start,scheduled_end,notes)
  values(v_gate.company_id,v_gate.facility_id,p_gate_id,v_tech,p_service_type,'scheduled',now(),now()+interval '2 hours','Iniciada espontáneamente por técnico')
  returning id into v_order;
  insert into public.service_order_technicians(service_order_id,technician_id,company_id,role)
  values(v_order,v_tech,v_gate.company_id,'lead');
  return v_order;
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 9. tech_live_heartbeat — M-03: DEV body
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_live_heartbeat(p_order_id uuid, p_visit_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_company uuid;
begin
 if auth.uid() is null then raise exception 'No autenticado' using errcode='42501'; end if;
 select v.company_id into v_company
 from public.visits v
 join public.service_orders o on o.inspection_visit_id=v.id and o.id=p_order_id
 join public.companies access_company on access_company.id = o.company_id and app_private.tech_can_access_company(o.company_id)
 where v.id=p_visit_id
   and v.status::text='in_progress' and o.status='in_progress'
   and v.company_id=o.company_id
   and exists(select 1 from public.memberships m where m.user_id=auth.uid() and m.company_id=o.company_id and m.role='technician' and m.active);
 if v_company is null then raise exception 'Inspección no activa o sin autorización' using errcode='42501'; end if;
 insert into public.live_inspection_heartbeats(visit_id,order_id,company_id,user_id,last_seen_at)
 values(p_visit_id,p_order_id,v_company,auth.uid(),now())
 on conflict(visit_id,user_id) do update set last_seen_at=excluded.last_seen_at;
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 10. admin_schedule_service_order — M-03: DEV body
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.admin_schedule_service_order(p_company_id uuid, p_order_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_status text;
begin
  if not (app_private.is_platform_admin()
      or app_private.has_membership(p_company_id, array['admin']::public.member_role[])) then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select status into v_status from public.service_orders
  where id = p_order_id and company_id = p_company_id for update;
  if not found then
    raise exception 'service order not found in this company' using errcode = 'P0002';
  end if;
  if v_status = 'scheduled' then return; end if;
  if v_status <> 'unassigned' then
    raise exception 'cannot schedule a % order; only unassigned orders can transition to scheduled',
      v_status using errcode = 'P0001';
  end if;
  update public.service_orders set status = 'scheduled'
  where id = p_order_id and company_id = p_company_id;
  insert into public.audit_events
    (company_id, actor_user_id, event_type, event_payload, idempotency_key)
  values (p_company_id, auth.uid(), 'order_scheduled',
          jsonb_build_object('order_id',p_order_id,'assignment_model','company'),
          gen_random_uuid());
end;
$function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 11. tech_request_maintenance_photo_slot — M-03: DEV body (verbatim from DEV)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_request_maintenance_photo_slot(p_company_id uuid, p_order_id uuid, p_visit_id uuid, p_control_key text, p_phase text, p_mime_type text, p_file_size_bytes bigint, p_original_filename text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_order public.service_orders%rowtype;
  v_visit public.visits%rowtype;
  v_id uuid := gen_random_uuid();
  v_ext text;
  v_path text;
begin
  if not app_private.tech_can_access_company(p_company_id) then
    raise exception 'Technician not enabled for company' using errcode='42501';
  end if;
  if p_phase not in ('inspection','fault','correction') then raise exception 'Invalid photo phase'; end if;
  if p_mime_type not in ('image/jpeg','image/png','image/webp','image/heic','image/heif') then raise exception 'Invalid MIME type'; end if;
  if p_file_size_bytes is null or p_file_size_bytes < 1 or p_file_size_bytes > 10485760 then raise exception 'File size exceeds allowed limit'; end if;
  if nullif(btrim(p_original_filename),'') is null or length(p_original_filename)>255 then raise exception 'Invalid filename'; end if;
  select * into v_order from public.service_orders
  where id=p_order_id and company_id=p_company_id for update;
  if not found or v_order.status <> 'in_progress'
      or v_order.inspection_visit_id is distinct from p_visit_id then
    raise exception 'Order is not an active inspection';
  end if;
  select * into v_visit from public.visits
  where id=p_visit_id and company_id=p_company_id
    and gate_id=v_order.gate_id and status='in_progress';
  if not found then raise exception 'Visit not active or mismatched'; end if;
  v_ext := case p_mime_type
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
    when 'image/webp' then 'webp'
    when 'image/heic' then 'heic' else 'heif' end;
  v_path := p_company_id::text||'/'||v_order.gate_id::text||'/'||
            p_order_id::text||'/'||p_visit_id::text||'/'||v_id::text||'.'||v_ext;
  insert into public.maintenance_photos
    (id,company_id,gate_id,service_order_id,visit_id,control_key,phase,
     storage_path,mime_type,original_filename,file_size_bytes,uploaded_by)
  values
    (v_id,p_company_id,v_order.gate_id,p_order_id,p_visit_id,
     nullif(btrim(p_control_key),''),p_phase,v_path,p_mime_type,
     p_original_filename,p_file_size_bytes,auth.uid());
  return jsonb_build_object('photo_id',v_id,'storage_path',v_path,'bucket','maintenance-evidence');
end;
$function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 12. tech_confirm_maintenance_photo — M-03: DEV body (verbatim from DEV)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.tech_confirm_maintenance_photo(p_photo_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare p public.maintenance_photos%rowtype; obj storage.objects%rowtype;
begin
  select * into p from public.maintenance_photos
  where id=p_photo_id and uploaded_by=auth.uid() for update;
  if not found then raise exception 'Photo reservation not found'; end if;
  if not app_private.tech_can_access_company(p.company_id) then
    raise exception 'Technician no longer enabled for company' using errcode='42501';
  end if;
  if p.upload_status='confirmed' then return; end if;
  perform 1 from public.service_orders o
    join public.visits v on v.id=p.visit_id and v.company_id=p.company_id
      and v.gate_id=p.gate_id
    where o.id=p.service_order_id and o.inspection_visit_id=v.id
      and o.company_id=p.company_id and o.gate_id=p.gate_id
      and o.status='in_progress' and v.status='in_progress'
    for update of o;
  if not found then raise exception 'Inspection closed'; end if;
  select * into obj from storage.objects
  where bucket_id='maintenance-evidence' and name=p.storage_path;
  if not found then raise exception 'File not uploaded'; end if;
  if coalesce((obj.metadata->>'size')::bigint,-1) <> p.file_size_bytes then
    raise exception 'Uploaded file size mismatch';
  end if;
  update public.maintenance_photos
    set upload_status='confirmed',storage_confirmed_at=now()
    where id=p_photo_id;
end;
$function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- Permissions
-- ══════════════════════════════════════════════════════════════════════════════

REVOKE EXECUTE ON FUNCTION public.tech_start_pilot_order(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_start_pilot_order(uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_finish_pilot_order(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_finish_pilot_order(uuid, uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_save_pilot_control(uuid, uuid, text, text, control_result, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_save_pilot_control(uuid, uuid, text, text, control_result, text) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_save_pilot_correction(uuid, uuid, text, control_result, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_save_pilot_correction(uuid, uuid, text, control_result, text) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_get_pilot_progress(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_get_pilot_progress(uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_create_spontaneous_order(uuid, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_create_spontaneous_order(uuid, text) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_live_heartbeat(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_live_heartbeat(uuid, uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.admin_schedule_service_order(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.admin_schedule_service_order(uuid, uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_request_maintenance_photo_slot(uuid, uuid, uuid, text, text, text, bigint, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_request_maintenance_photo_slot(uuid, uuid, uuid, text, text, text, bigint, text) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tech_confirm_maintenance_photo(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_confirm_maintenance_photo(uuid) TO authenticated;

-- ══════════════════════════════════════════════════════════════════════════════
-- 13. app_private.can_upload_maintenance_photo — Storage helper: DEV body
--     (checks tech_can_access_company + active inspection; replaces PROD body)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION app_private.can_upload_maintenance_photo(p_path text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select exists(
 select 1 from public.maintenance_photos p
 join public.service_orders so on so.id=p.service_order_id and so.company_id=p.company_id and so.gate_id=p.gate_id
 join public.visits v on v.id=p.visit_id and v.id=so.inspection_visit_id and v.company_id=p.company_id and v.gate_id=p.gate_id
 where p.storage_path=p_path and p.uploaded_by=(select auth.uid()) and p.upload_status='pending'
 and so.status='in_progress' and v.status='in_progress'
 and app_private.tech_can_access_company(p.company_id)
 )
$function$;
REVOKE ALL ON FUNCTION app_private.can_upload_maintenance_photo(text) FROM public, anon;
GRANT EXECUTE ON FUNCTION app_private.can_upload_maintenance_photo(text) TO authenticated;

-- ══════════════════════════════════════════════════════════════════════════════
-- 14. app_private.can_upload_observation_attachment — Storage helper: DEV body
--     (uses can_read_company_data so tech assignment revocation also blocks uploads)
-- ══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION app_private.can_upload_observation_attachment(p_path text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select exists(
 select 1 from public.observation_attachments a
 where a.storage_path=p_path and a.uploaded_by=(select auth.uid()) and a.upload_status='pending'
 and app_private.can_read_company_data(a.company_id))
$function$;
REVOKE ALL ON FUNCTION app_private.can_upload_observation_attachment(text) FROM public, anon;
GRANT EXECUTE ON FUNCTION app_private.can_upload_observation_attachment(text) TO authenticated;
