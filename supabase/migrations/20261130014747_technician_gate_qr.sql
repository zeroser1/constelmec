-- A QR identifies a gate within the technician's authorized company.
CREATE FUNCTION public.tech_resolve_gate_qr(p_company_id uuid, p_token uuid)
RETURNS TABLE(gate_id uuid, gate_code text, gate_description text, facility_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
  SELECT g.id, g.code, g.description, f.name
  FROM public.gate_qr_codes q
  JOIN public.gates g ON g.id = q.gate_id AND g.company_id = q.company_id
  JOIN public.facilities f ON f.id = g.facility_id AND f.company_id = g.company_id
  JOIN public.companies c ON c.id = q.company_id
  WHERE q.company_id = p_company_id
    AND q.token_hash = encode(extensions.digest(p_token::text, 'sha256'), 'hex')
    AND q.status = 'active' AND q.revoked_at IS NULL
    AND g.active AND f.active AND c.active
    AND app_private.tech_can_access_company(p_company_id)
  LIMIT 1
$$;

REVOKE EXECUTE ON FUNCTION public.tech_resolve_gate_qr(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tech_resolve_gate_qr(uuid, uuid) TO authenticated;
