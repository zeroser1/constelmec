-- Migration 022: customer_incidents + notifications tables + RPCs.
--
-- Adds two new features:
--   1. customer_incidents — clients report gate breakdowns ("averías")
--   2. notifications      — in-app polling notifications (30s via TanStack Query)
--
-- Architecture decisions confirmed by ChatGPT:
--   - No automatic order creation from incidents
--   - Clients create open reports; admins convert manually
--   - Notifications: table + polling; NO Supabase Realtime
--
-- Requires migrations 001–021 to be applied first.
-- Do NOT apply to production without authorization.

-- ─── 0. Guard helpers (also defined in fix/company-scoped-technician-access) ──
--     These use CREATE OR REPLACE — safe to apply whether or not mig-021 landed.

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

CREATE OR REPLACE FUNCTION app_private.can_read_company_data(p_company uuid)
RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT app_private.has_membership(p_company, array['admin','customer']::public.member_role[])
      OR app_private.is_platform_admin()
      OR app_private.tech_can_access_company(p_company);
$$;
REVOKE ALL ON FUNCTION app_private.can_read_company_data(uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION app_private.can_read_company_data(uuid) TO authenticated;

-- ─── 1. Tables ────────────────────────────────────────────────────────────────

CREATE TABLE public.customer_incidents (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid        NOT NULL REFERENCES public.companies(id),
  gate_id          uuid        NOT NULL,
  reporter_user_id uuid        NOT NULL REFERENCES auth.users(id),
  title            text        NOT NULL
                               CHECK(length(trim(title)) BETWEEN 5 AND 200),
  description      text        NOT NULL
                               CHECK(length(trim(description)) BETWEEN 10 AND 2000),
  status           text        NOT NULL DEFAULT 'open'
                               CHECK(status IN ('open','acknowledged','linked','closed')),
  linked_order_id  uuid        REFERENCES public.service_orders(id),
  idempotency_key  uuid        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE(company_id, idempotency_key),
  FOREIGN KEY(gate_id, company_id) REFERENCES public.gates(id, company_id)
);
CREATE INDEX ON public.customer_incidents(company_id, created_at DESC);
CREATE INDEX ON public.customer_incidents(company_id, status);

ALTER TABLE public.customer_incidents ENABLE ROW LEVEL SECURITY;

CREATE POLICY incidents_read ON public.customer_incidents
  FOR SELECT TO authenticated
  USING (
    app_private.is_platform_admin()
    OR app_private.has_membership(company_id, ARRAY['admin'::public.member_role])
    OR app_private.tech_can_access_company(company_id)
    OR (
      reporter_user_id = (SELECT auth.uid())
      AND app_private.has_membership(company_id, ARRAY['customer'::public.member_role])
    )
  );

-- All writes go through SECURITY DEFINER RPCs only.
REVOKE INSERT, UPDATE, DELETE ON public.customer_incidents FROM anon, authenticated;


CREATE TABLE public.notifications (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid        NOT NULL REFERENCES public.companies(id),
  recipient_user_id uuid        NOT NULL REFERENCES auth.users(id),
  type              text        NOT NULL
                                CHECK(type IN ('incident_created','incident_acknowledged',
                                               'incident_linked','incident_closed')),
  incident_id       uuid        REFERENCES public.customer_incidents(id),
  title             text        NOT NULL
                                CHECK(length(trim(title)) BETWEEN 1 AND 200),
  body              text,
  is_read           boolean     NOT NULL DEFAULT false,
  idempotency_key   uuid        NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE(idempotency_key)
);
CREATE INDEX ON public.notifications(recipient_user_id, company_id, is_read);
CREATE INDEX ON public.notifications(recipient_user_id, created_at DESC);

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

CREATE POLICY notifications_read ON public.notifications
  FOR SELECT TO authenticated
  USING (
    recipient_user_id = (SELECT auth.uid())
    AND app_private.has_membership(company_id)
  );

-- Writes go through SECURITY DEFINER RPCs; mark-as-read also via RPC.
REVOKE INSERT, UPDATE, DELETE ON public.notifications FROM anon, authenticated;

-- ─── 2. Private helper: insert one notification (idempotent) ─────────────────

CREATE OR REPLACE FUNCTION app_private.create_incident_notification(
  p_company_id   uuid,
  p_recipient_id uuid,
  p_type         text,
  p_incident_id  uuid,
  p_title        text,
  p_body         text,
  p_idem_key     uuid
) RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  INSERT INTO public.notifications
    (company_id, recipient_user_id, type, incident_id, title, body, idempotency_key)
  VALUES
    (p_company_id, p_recipient_id, p_type, p_incident_id, p_title, p_body, p_idem_key)
  ON CONFLICT (idempotency_key) DO NOTHING;
$$;
-- Private helper: only callable from within SECURITY DEFINER RPCs, never directly.
REVOKE ALL ON FUNCTION app_private.create_incident_notification(uuid,uuid,text,uuid,text,text,uuid)
  FROM public, anon, authenticated;

-- ─── 3. customer_create_incident ─────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.customer_create_incident(
  p_company_id      uuid,
  p_gate_id         uuid,
  p_title           text,
  p_description     text,
  p_idempotency_key uuid
) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
AS $$
DECLARE
  v_incident_id uuid;
  v_user_id     uuid := (SELECT auth.uid());
  rec           RECORD;
BEGIN
  -- Authorization: caller must be a customer member of p_company_id
  IF NOT app_private.has_membership(p_company_id, array['customer'::public.member_role]) THEN
    RAISE EXCEPTION 'Acceso denegado' USING ERRCODE = '42501';
  END IF;

  -- Idempotency: same key → return existing id BEFORE any other validation
  SELECT id INTO v_incident_id FROM public.customer_incidents
  WHERE company_id = p_company_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    -- Reject if the key was used with different reporter, gate, or payload
    PERFORM 1 FROM public.customer_incidents
    WHERE id = v_incident_id
      AND reporter_user_id = v_user_id
      AND gate_id = p_gate_id
      AND title = trim(p_title)
      AND description = trim(p_description);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Clave de idempotencia ya utilizada con datos distintos' USING ERRCODE = '22023';
    END IF;
    RETURN v_incident_id;
  END IF;

  -- Validate the gate belongs to this company and is active
  PERFORM 1 FROM public.gates
  WHERE id = p_gate_id AND company_id = p_company_id AND active = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Portón no válido para esta empresa' USING ERRCODE = '22023';
  END IF;

  -- Insert incident; ON CONFLICT handles concurrent duplicate-key races atomically.
  INSERT INTO public.customer_incidents
    (company_id, gate_id, reporter_user_id, title, description, idempotency_key)
  VALUES
    (p_company_id, p_gate_id, v_user_id,
     trim(p_title), trim(p_description), p_idempotency_key)
  ON CONFLICT (company_id, idempotency_key) DO NOTHING
  RETURNING id INTO v_incident_id;

  IF v_incident_id IS NULL THEN
    -- Conflict: another request won the race; return the existing record.
    SELECT id INTO v_incident_id FROM public.customer_incidents
    WHERE company_id = p_company_id AND idempotency_key = p_idempotency_key;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Avería no encontrada tras conflicto de idempotencia' USING ERRCODE = '23505';
    END IF;
    -- Reject if the concurrent request used a different reporter, gate, or payload
    PERFORM 1 FROM public.customer_incidents
    WHERE id = v_incident_id
      AND reporter_user_id = v_user_id
      AND gate_id = p_gate_id
      AND title = trim(p_title)
      AND description = trim(p_description);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Clave de idempotencia ya utilizada con datos distintos' USING ERRCODE = '22023';
    END IF;
    RETURN v_incident_id;
  END IF;

  -- Notify all admins and authorized technicians of this company
  FOR rec IN
    SELECT m.user_id
    FROM public.memberships m
    JOIN public.companies c ON c.id = m.company_id
    WHERE m.company_id = p_company_id
      AND m.active AND c.active
      AND m.role = 'admin'

    UNION

    SELECT m.user_id
    FROM public.memberships m
    JOIN public.companies c ON c.id = m.company_id
    JOIN public.technician_profiles tp ON tp.user_id = m.user_id AND tp.active
    JOIN public.technician_company_assignments tca
      ON tca.technician_id = tp.id
     AND tca.company_id = p_company_id
     AND tca.active = true
    WHERE m.company_id = p_company_id
      AND m.active AND c.active
      AND m.role = 'technician'
  LOOP
    PERFORM app_private.create_incident_notification(
      p_company_id,
      rec.user_id,
      'incident_created',
      v_incident_id,
      'Nueva avería reportada',
      trim(p_title),
      gen_random_uuid()
    );
  END LOOP;

  RETURN v_incident_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.customer_create_incident(uuid,uuid,text,text,uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.customer_create_incident(uuid,uuid,text,text,uuid) TO authenticated;

-- ─── 4. customer_list_incidents ───────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.customer_list_incidents(p_company_id uuid)
RETURNS TABLE(
  id               uuid,
  gate_id          uuid,
  gate_code        text,
  gate_description text,
  title            text,
  description      text,
  status           text,
  linked_order_id  uuid,
  created_at       timestamptz
)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  SELECT ci.id, ci.gate_id, g.code, g.description,
         ci.title, ci.description, ci.status, ci.linked_order_id, ci.created_at
  FROM public.customer_incidents ci
  JOIN public.gates g ON g.id = ci.gate_id AND g.company_id = ci.company_id
  WHERE ci.company_id = p_company_id
    AND ci.reporter_user_id = (SELECT auth.uid())
    AND app_private.has_membership(p_company_id, array['customer'::public.member_role])
  ORDER BY ci.created_at DESC;
$$;
REVOKE EXECUTE ON FUNCTION public.customer_list_incidents(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.customer_list_incidents(uuid) TO authenticated;

-- ─── 5. admin_list_incidents ──────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.admin_list_incidents(p_company_id uuid)
RETURNS TABLE(
  id               uuid,
  gate_id          uuid,
  gate_code        text,
  gate_description text,
  title            text,
  description      text,
  status           text,
  reporter_email   text,
  linked_order_id  uuid,
  created_at       timestamptz,
  updated_at       timestamptz
)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  SELECT ci.id, ci.gate_id, g.code, g.description,
         ci.title, ci.description, ci.status,
         coalesce(u.email, ci.reporter_user_id::text),
         ci.linked_order_id, ci.created_at, ci.updated_at
  FROM public.customer_incidents ci
  JOIN public.gates g ON g.id = ci.gate_id AND g.company_id = ci.company_id
  LEFT JOIN auth.users u ON u.id = ci.reporter_user_id
  WHERE ci.company_id = p_company_id
    AND (
      app_private.has_membership(p_company_id, array['admin'::public.member_role])
      OR app_private.is_platform_admin()
    )
  ORDER BY (ci.status = 'open') DESC, ci.created_at DESC;
$$;
REVOKE EXECUTE ON FUNCTION public.admin_list_incidents(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.admin_list_incidents(uuid) TO authenticated;

-- ─── 6. admin_acknowledge_incident ───────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.admin_acknowledge_incident(
  p_company_id  uuid,
  p_incident_id uuid
) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
AS $$
DECLARE
  v_incident public.customer_incidents%ROWTYPE;
BEGIN
  IF NOT (
    app_private.has_membership(p_company_id, array['admin'::public.member_role])
    OR app_private.is_platform_admin()
  ) THEN
    RAISE EXCEPTION 'Acceso denegado' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_incident
  FROM public.customer_incidents
  WHERE id = p_incident_id AND company_id = p_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Avería no encontrada' USING ERRCODE = '22023';
  END IF;
  IF v_incident.status <> 'open' THEN
    RAISE EXCEPTION 'Solo se pueden reconocer averías en estado abierto' USING ERRCODE = '22023';
  END IF;

  UPDATE public.customer_incidents
  SET status = 'acknowledged', updated_at = now()
  WHERE id = p_incident_id AND company_id = p_company_id;

  PERFORM app_private.create_incident_notification(
    p_company_id, v_incident.reporter_user_id, 'incident_acknowledged',
    p_incident_id, 'Avería reconocida', v_incident.title, gen_random_uuid()
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.admin_acknowledge_incident(uuid,uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.admin_acknowledge_incident(uuid,uuid) TO authenticated;

-- ─── 7. admin_link_incident_to_order ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.admin_link_incident_to_order(
  p_company_id  uuid,
  p_incident_id uuid,
  p_order_id    uuid
) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
AS $$
DECLARE
  v_incident public.customer_incidents%ROWTYPE;
BEGIN
  IF NOT (
    app_private.has_membership(p_company_id, array['admin'::public.member_role])
    OR app_private.is_platform_admin()
  ) THEN
    RAISE EXCEPTION 'Acceso denegado' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_incident
  FROM public.customer_incidents
  WHERE id = p_incident_id AND company_id = p_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Avería no encontrada' USING ERRCODE = '22023';
  END IF;
  IF v_incident.status = 'closed' THEN
    RAISE EXCEPTION 'No se puede vincular una avería cerrada' USING ERRCODE = '22023';
  END IF;
  IF v_incident.status = 'linked' THEN
    RAISE EXCEPTION 'La avería ya está vinculada a una orden' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.service_orders
  WHERE id = p_order_id AND company_id = p_company_id AND gate_id = v_incident.gate_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Orden no válida para esta empresa o para el portón de esta avería' USING ERRCODE = '22023';
  END IF;

  UPDATE public.customer_incidents
  SET status = 'linked', linked_order_id = p_order_id, updated_at = now()
  WHERE id = p_incident_id AND company_id = p_company_id;

  PERFORM app_private.create_incident_notification(
    p_company_id, v_incident.reporter_user_id, 'incident_linked',
    p_incident_id, 'Avería vinculada a una orden de servicio', v_incident.title, gen_random_uuid()
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.admin_link_incident_to_order(uuid,uuid,uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.admin_link_incident_to_order(uuid,uuid,uuid) TO authenticated;

-- ─── 8. admin_close_incident ─────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.admin_close_incident(
  p_company_id  uuid,
  p_incident_id uuid
) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
AS $$
DECLARE
  v_incident public.customer_incidents%ROWTYPE;
BEGIN
  IF NOT (
    app_private.has_membership(p_company_id, array['admin'::public.member_role])
    OR app_private.is_platform_admin()
  ) THEN
    RAISE EXCEPTION 'Acceso denegado' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_incident
  FROM public.customer_incidents
  WHERE id = p_incident_id AND company_id = p_company_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Avería no encontrada' USING ERRCODE = '22023';
  END IF;

  IF v_incident.status = 'closed' THEN
    RETURN; -- idempotent
  END IF;

  UPDATE public.customer_incidents
  SET status = 'closed', updated_at = now()
  WHERE id = p_incident_id AND company_id = p_company_id;

  PERFORM app_private.create_incident_notification(
    p_company_id, v_incident.reporter_user_id, 'incident_closed',
    p_incident_id, 'Avería cerrada', v_incident.title, gen_random_uuid()
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.admin_close_incident(uuid,uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.admin_close_incident(uuid,uuid) TO authenticated;

-- ─── 9. tech_list_incidents ───────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.tech_list_incidents(p_company_id uuid)
RETURNS TABLE(
  id               uuid,
  gate_id          uuid,
  gate_code        text,
  gate_description text,
  title            text,
  description      text,
  status           text,
  linked_order_id  uuid,
  created_at       timestamptz
)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  SELECT ci.id, ci.gate_id, g.code, g.description,
         ci.title, ci.description, ci.status, ci.linked_order_id, ci.created_at
  FROM public.customer_incidents ci
  JOIN public.gates g ON g.id = ci.gate_id AND g.company_id = ci.company_id
  WHERE ci.company_id = p_company_id
    AND app_private.tech_can_access_company(p_company_id)
  ORDER BY ci.created_at DESC;
$$;
REVOKE EXECUTE ON FUNCTION public.tech_list_incidents(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.tech_list_incidents(uuid) TO authenticated;

-- ─── 10. get_my_notifications ─────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.get_my_notifications(p_company_id uuid)
RETURNS TABLE(
  id          uuid,
  type        text,
  incident_id uuid,
  title       text,
  body        text,
  is_read     boolean,
  created_at  timestamptz
)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  SELECT n.id, n.type, n.incident_id, n.title, n.body, n.is_read, n.created_at
  FROM public.notifications n
  WHERE n.recipient_user_id = (SELECT auth.uid())
    AND n.company_id = p_company_id
    AND app_private.has_membership(p_company_id)
  ORDER BY n.is_read ASC, n.created_at DESC
  LIMIT 100;
$$;
REVOKE EXECUTE ON FUNCTION public.get_my_notifications(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.get_my_notifications(uuid) TO authenticated;

-- ─── 11. mark_notifications_read ─────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.mark_notifications_read(p_notification_ids uuid[])
RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  UPDATE public.notifications
  SET is_read = true
  WHERE id = ANY(p_notification_ids)
    AND recipient_user_id = (SELECT auth.uid())
    AND is_read = false;
$$;
REVOKE EXECUTE ON FUNCTION public.mark_notifications_read(uuid[]) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.mark_notifications_read(uuid[]) TO authenticated;
