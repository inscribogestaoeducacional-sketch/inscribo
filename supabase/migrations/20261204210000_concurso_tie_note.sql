-- Texto do desempate (gravado pelo gestor) para o pai ver como ficou a colocação em caso de empate.
alter table contest_decisions add column if not exists tie_note text;

do $mig$
declare d text;
begin
  d := pg_get_functiondef('public.contest_public_result_base(text,integer,date)'::regprocedure);
  if position('tie_note' in d) = 0 then
    d := replace(d, E'''waitlist_pos'', case when v_stage >= 3 and s_sch then v_wl end);',
      E'''waitlist_pos'', case when v_stage >= 3 and s_sch then v_wl end,\n    ''tie_note'', case when v_stage >= 3 and s_pos and coalesce((vis->>''tiebreak'')::boolean, true) then d.tie_note end);');
    if position('tie_note' in d) = 0 then raise exception 'não foi possível ajustar contest_public_result_base'; end if;
    execute d;
  end if;
end $mig$;
