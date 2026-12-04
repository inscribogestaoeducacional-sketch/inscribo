-- Concurso de Bolsas: critérios de desempate e lista de espera por escola; colocação gravada pelo gestor.
alter table contests add column if not exists result_rules jsonb not null default '{}'::jsonb;
alter table contest_decisions add column if not exists position int;
alter table contest_decisions add column if not exists position_of int;
alter table contest_decisions add column if not exists waitlist_pos int;

-- A consulta pública passa a usar a colocação gravada pelo gestor (já com o desempate) e mostra a posição na lista de espera.
do $mig$
declare d text;
begin
  d := pg_get_functiondef('public.contest_public_result_base(text,integer,date)'::regprocedure);
  if position('v_wl int' in d) = 0 then
    d := replace(d, 'v_obj numeric;', 'v_obj numeric; v_wl int;');
    d := replace(d, E'  return jsonb_build_object(''ok'', true, ''stage'', v_stage,',
      E'  if v_stage >= 3 and d.position is not null then v_pos := d.position; v_of := coalesce(d.position_of, v_of); end if;\n  v_wl := case when d.status = ''waitlist'' then d.waitlist_pos end;\n  return jsonb_build_object(''ok'', true, ''stage'', v_stage,');
    d := replace(d, '''scholarship_pct'', case when v_stage >= 3 and s_sch then d.scholarship_pct end);',
      E'''scholarship_pct'', case when v_stage >= 3 and s_sch then d.scholarship_pct end,\n    ''waitlist_pos'', case when v_stage >= 3 and s_sch then v_wl end);');
    if position('waitlist_pos' in d) = 0 or position('v_wl := case' in d) = 0 then raise exception 'não foi possível ajustar contest_public_result_base'; end if;
    execute d;
  end if;
end $mig$;
