-- Financeiro geral: rotinas diárias automáticas.
--  1) fin_generate_recurrences() também pode ser chamada pelo agendamento (sem usuário logado).
--  2) 06:00 (Brasília): gera os "a pagar/receber" das contas recorrentes.
--  3) 06:10 (Brasília): atualiza as cobranças do Asaas (função fin-asaas-sync, chave de serviço).
CREATE OR REPLACE FUNCTION fin_generate_recurrences()
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r RECORD; n INT := 0; v_legacy TEXT; v_next DATE; step INTERVAL;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = auth.uid() AND user_type = 'admin_geral') THEN
    RAISE EXCEPTION 'sem permissão';
  END IF;
  FOR r IN SELECT * FROM fin_recurrences WHERE active LOOP
    step := CASE r.frequency WHEN 'weekly' THEN INTERVAL '1 week' WHEN 'yearly' THEN INTERVAL '1 year' ELSE INTERVAL '1 month' END;
    SELECT legacy_key INTO v_legacy FROM fin_categories WHERE id = r.category_id;
    v_next := r.next_date;
    WHILE v_next <= CURRENT_DATE + 35 AND (r.end_date IS NULL OR v_next <= r.end_date) LOOP
      INSERT INTO financial_entries (type, amount, description, category, category_id, account_id, payment_method,
                                     entry_date, due_date, status, source, company_id, recurrence_id, external_ref)
      VALUES (r.type, r.amount, r.description, COALESCE(v_legacy, 'outro'), r.category_id, r.account_id, r.payment_method,
              v_next, v_next, 'pendente', 'recorrente', r.company_id, r.id, 'rec:' || r.id || ':' || v_next)
      ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING;
      n := n + 1;
      v_next := (v_next + step)::date;
    END LOOP;
    UPDATE fin_recurrences SET next_date = v_next WHERE id = r.id;
  END LOOP;
  RETURN n;
END $$;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname IN ('fin-recorrencias-diario', 'fin-asaas-diario');

SELECT cron.schedule('fin-recorrencias-diario', '0 9 * * *', $$SELECT public.fin_generate_recurrences()$$);

SELECT cron.schedule('fin-asaas-diario', '10 9 * * *', $$
  SELECT net.http_post(
    url     := 'https://syxxuumxkhhnoqrxporj.supabase.co/functions/v1/fin-asaas-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT value FROM platform_settings WHERE key = 'service_role_key')),
    body    := '{}'::jsonb
  )
$$);
