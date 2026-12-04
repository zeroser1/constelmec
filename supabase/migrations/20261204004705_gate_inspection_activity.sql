-- Read inspection activity for an order or the latest inspection of a single gate.
CREATE FUNCTION public.gate_inspection_activity(p_gate_id uuid, p_order_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH inspection AS MATERIALIZED (
    SELECT v.id, v.company_id, v.started_at, o.status, o.completed_at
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
    WHERE c.control_key IN ('structure','guides','motor','electrical','photocells','emergency','opening','closing',
                            'fabric_window','fabric_sheet','fabric_bars')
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
    'done', (SELECT count(*) FROM controls WHERE control_key NOT IN ('fabric_window','fabric_sheet','fabric_bars')),
    'total', 8,
    'events', coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY occurred_at DESC,
                            CASE kind WHEN 'finish' THEN 0 WHEN 'revision' THEN 1 WHEN 'check' THEN 2 ELSE 3 END,
                            id DESC) FROM events e), '[]'::jsonb)
  )
  FROM inspection i
$$;

REVOKE EXECUTE ON FUNCTION public.gate_inspection_activity(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gate_inspection_activity(uuid, uuid) TO authenticated;
