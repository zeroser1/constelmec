-- Route new customer incident notifications to company administrators only.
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

  -- Notify only active administrators of this company.
  FOR rec IN
    SELECT m.user_id
    FROM public.memberships m
    JOIN public.companies c ON c.id = m.company_id
    WHERE m.company_id = p_company_id
      AND m.active AND c.active
      AND m.role = 'admin'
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
