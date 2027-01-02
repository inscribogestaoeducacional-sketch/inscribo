-- Ligação com o Painel ÁION (painel.somosaion.com.br)
-- 1) nonces da função "painel" (cada pedido assinado só vale uma vez)
-- 2) suporte com anexos e nome de quem respondeu

create table if not exists public.painel_nonces (
  n text primary key,
  created_at timestamptz not null default now()
);
alter table public.painel_nonces enable row level security;  -- sem policy: só a service role acessa
revoke all on public.painel_nonces from anon, authenticated;

alter table public.support_messages
  add column if not exists author_name text,
  add column if not exists attachments jsonb not null default '[]'::jsonb;

-- bucket privado para os anexos do suporte (até 10 MB por arquivo)
insert into storage.buckets (id, name, public, file_size_limit)
values ('support-attachments', 'support-attachments', false, 10485760)
on conflict (id) do update set public = false, file_size_limit = 10485760;

drop policy if exists support_att_insert on storage.objects;
create policy support_att_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'support-attachments' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists support_att_select on storage.objects;
create policy support_att_select on storage.objects for select to authenticated
  using (bucket_id = 'support-attachments' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_support_staff()));

-- cliente fala com a equipe (conversa já escalada) mandando texto e/ou arquivos
create or replace function public.support_send_files(p_thread uuid, p_body text, p_attachments jsonb default '[]'::jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare t support_threads; body text := btrim(coalesce(p_body, '')); a jsonb; clean jsonb := '[]'::jsonb; n int;
begin
  if auth.uid() is null then raise exception 'não autenticado'; end if;
  select * into t from support_threads where id = p_thread and user_id = auth.uid();
  if not found then raise exception 'conversa não encontrada'; end if;
  if t.status <> 'escalated' then raise exception 'a conversa não está com a equipe'; end if;
  if jsonb_typeof(coalesce(p_attachments, '[]'::jsonb)) <> 'array' then raise exception 'anexos inválidos'; end if;
  n := jsonb_array_length(coalesce(p_attachments, '[]'::jsonb));
  if n > 5 then raise exception 'no máximo 5 arquivos por mensagem'; end if;
  for a in select * from jsonb_array_elements(coalesce(p_attachments, '[]'::jsonb)) loop
    if left(coalesce(a->>'path', ''), 37) <> auth.uid()::text || '/' then raise exception 'anexo inválido'; end if;
    clean := clean || jsonb_build_array(jsonb_build_object(
      'path', a->>'path', 'nome', left(coalesce(a->>'nome', 'arquivo'), 120), 'tipo', left(coalesce(a->>'tipo', ''), 100)));
  end loop;
  if char_length(body) > 4000 then raise exception 'mensagem muito longa'; end if;
  if char_length(body) = 0 then
    if n = 0 then raise exception 'mensagem vazia'; end if;
    body := '📎 Anexo';
  end if;
  insert into support_messages (thread_id, author_type, author_id, body, attachments, author_name)
  values (t.id, 'user', auth.uid(), body, clean, (select full_name from users where id = auth.uid()));
  update support_threads set last_message_at = now(), staff_unread = true where id = t.id;
  perform public.support_notify_staff('Nova mensagem em dúvida aberta', left(body, 140));
  return t.id;
end $$;
revoke all on function public.support_send_files(uuid, text, jsonb) from public, anon;
grant execute on function public.support_send_files(uuid, text, jsonb) to authenticated;

-- resposta da equipe pelo Super Admin do próprio sistema também passa a mostrar o nome
create or replace function public.support_staff_reply(p_thread uuid, p_body text, p_resolve boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare t support_threads; body text := btrim(coalesce(p_body, ''));
begin
  if not public.is_support_staff() then raise exception 'sem permissão'; end if;
  select * into t from support_threads where id = p_thread;
  if not found then raise exception 'conversa não encontrada'; end if;
  if char_length(body) > 0 then
    if char_length(body) > 4000 then raise exception 'mensagem muito longa'; end if;
    insert into support_messages (thread_id, author_type, author_id, body, author_name)
    values (t.id, 'staff', auth.uid(), body, (select full_name from users where id = auth.uid()));
    update support_threads set user_unread = user_unread + 1, last_message_at = now(), staff_unread = false where id = t.id;
    insert into user_notifications (user_id, institution_id, type, title, body, url)
    values (t.user_id, t.institution_id, 'support_reply', 'A equipe da Áion respondeu', left(body, 140), '/academia?duvidas=1');
  end if;
  if p_resolve then
    update support_threads set status = 'resolved', resolved_at = now(), resolved_by = auth.uid(), staff_unread = false where id = t.id;
  end if;
end $$;
