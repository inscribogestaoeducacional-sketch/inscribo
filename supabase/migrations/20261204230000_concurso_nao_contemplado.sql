-- Mensagem e WhatsApp da escola para quem não foi contemplado (usa o WhatsApp conectado da escola; result_rules pode sobrescrever).
do $mig$
declare d text;
begin
  d := pg_get_functiondef('public.contest_public_result_base(text,integer,date)'::regprocedure);
  if position('denied_whatsapp' in d) = 0 then
    d := replace(d, E'''tie_note'',',
      E'''denied_whatsapp'', case when v_stage >= 3 and s_sch and d.status = ''denied'' then nullif(regexp_replace(coalesce(nullif(c.result_rules->>''denied_whatsapp'', ''''), (select coalesce(nullif(i.whatsapp_phone_number, ''''), i.phone) from institutions i where i.id = c.institution_id), ''''), ''\\D'', '''', ''g''), '''') end,\n    ''denied_message'', case when v_stage >= 3 and s_sch and d.status = ''denied'' then nullif(c.result_rules->>''denied_message'', '''') end,\n    ''tie_note'',');
    if position('denied_whatsapp' in d) = 0 then raise exception 'não foi possível ajustar contest_public_result_base'; end if;
    execute d;
  end if;
end $mig$;
