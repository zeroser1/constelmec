-- Migration 023: Company-based tech authorization
-- Purpose: replace service_order_technicians JOIN as auth gate with tech_can_access_company.
--   • tech_start_pilot_order + tech_finish_pilot_order: exact DEV bodies (ChatGPT-verified)
--   • tech_save_pilot_control + tech_save_pilot_correction + tech_get_pilot_progress:
--     PROD bodies with auth fixes only (B-01: remove responsible_user_id, B-02: add inspection_visit_id)
--     NOT adding repair/corrected_note dependencies (those don't exist in PROD yet)
--   • tech_create_spontaneous_order: company-based auth, keeps SOT INSERT for authorship
--   • service_order_technicians is KEPT for authorship/historical tracking
--   • All RPC signatures preserved exactly (no frontend overload issues)
-- Reviewed by ChatGPT: NO-GO on v1 (B-01/B-02/B-03/M-01). This is v2 with all fixes applied.

-- ══════════════════════════════════════════════════════════════════════════════
-- 0. Ensure tech_can_access_company exists (defined in 022 — idempotent)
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
-- 1. RLS: service_orders — tech read access by company
-- ══════════════════════════════════════════════════════════════════════════════

DROP POLICY IF EXISTS service_orders_tech_read ON public.service_orders;
CREATE POLICY service_orders_tech_read
  ON public.service_orders
  FOR SELECT
  TO authenticated
  USING (app_private.tech_can_access_company(company_id));

-- ══════════════════════════════════════════════════════════════════════════════
-- 2. tech_start_pilot_order — DEV body (uses tech_assigned_to_gate, exists in PROD)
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
-- 3. tech_finish_pilot_order — DEV body (removes responsible_user_id, adds inspection_visit_id)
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
 for update of o;
 if v_company is null then raise exception 'Inspección no autorizada' using errcode='42501'; end if;
 if (select count(distinct control_key) from public.inspection_controls
     where visit_id=p_visit_id
       and control_key=any(array['structure','guides','motor','electrical','photocells','emergency','opening','closing'])
 ) <> 8 then raise exception 'Completá los ocho controles antes de finalizar'; end if;
 update public.visits        set status='closed',    closed_at=now()    where id=p_visit_id    and status='in_progress';
 update public.service_orders set status='completed', completed_at=now() where id=p_order_id    and status='in_progress';
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 4. tech_save_pilot_control — PROD body, auth fixes: B-01 (remove responsible_user_id),
--    B-02 (add inspection_visit_id check). Signature unchanged (6 params). No repair deps.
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
-- 5. tech_save_pilot_correction — PROD body, same auth fixes. Signature unchanged (5 params).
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
-- 6. tech_get_pilot_progress — PROD body, auth fix only: remove SOT+responsible_user_id,
--    add tech_can_access_company + membership check. No repairs (not in PROD yet).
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
   and exists(select 1 from public.memberships m where m.user_id=auth.uid() and m.company_id=o.company_id and m.role='technician' and m.active)
 limit 1;
 if not found then return null; end if;
 select jsonb_build_object('visit_id',v_visit.id,'controls',coalesce(jsonb_agg(jsonb_build_object('key',c.control_key,'result',coalesce((select ic.corrected_result::text from public.inspection_corrections ic where ic.inspection_control_id=c.id order by ic.created_at desc,ic.id desc limit 1),c.result::text),'note',c.note,'original_result',c.result::text)) filter(where c.id is not null),'[]'::jsonb)) into v_data from public.inspection_controls c where c.visit_id=v_visit.id;
 return v_data;
end $function$;

-- ══════════════════════════════════════════════════════════════════════════════
-- 7. tech_create_spontaneous_order — company-based auth; keeps SOT INSERT for authorship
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
  -- Get tech profile for authorship tracking
  select t.id into v_tech
  from public.technician_profiles t
  where t.user_id = auth.uid() and t.company_id = v_gate.company_id and t.active = true
  limit 1;
  if v_tech is null then raise exception 'Perfil técnico no encontrado' using errcode='42501'; end if;
  -- Fast path: return existing in_progress order (no lock needed for common case)
  select o.id into v_order
  from public.service_orders o
  where o.gate_id = p_gate_id and o.status = 'in_progress'
  order by o.created_at desc limit 1;
  if v_order is not null then return v_order; end if;
  -- Slow path: serialize concurrent creation for the same gate
  perform pg_advisory_xact_lock(hashtext(p_gate_id::text));
  -- Re-check inside lock (another concurrent call may have created one while we waited)
  select o.id into v_order
  from public.service_orders o
  where o.gate_id = p_gate_id and o.status = 'in_progress'
  order by o.created_at desc limit 1;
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
-- Permissions (unchanged — same grants as migration 016)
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
