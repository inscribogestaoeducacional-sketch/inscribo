import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Send, Sparkles, Loader2, LifeBuoy, ExternalLink, CheckCircle2, Paperclip, X, FileText } from 'lucide-react'
import { supabase } from '../../lib/supabase'
import { useAuth } from '../../contexts/AuthContext'
import { LESSONS } from '../../lib/academy/academyContent'
import { MODULE_BY_ID } from '../../lib/academy/academy'
import { BRAND } from '../../lib/brand'

// "Tire suas dúvidas": conversa com a assistente (aulas da Academia). Se ela não souber,
// a pessoa chama a equipe da Áion e a resposta chega aqui (e no celular, por aviso).
interface Att { path?: string; url?: string; nome: string; tipo?: string }
interface Msg { id: string; author_type: 'user' | 'ai' | 'staff'; body: string; created_at: string; author_name?: string | null; attachments?: Att[] }
const MAX_FILE = 10 * 1024 * 1024
const MAX_FILES = 5

// Anexo da conversa: foto aparece como imagem, outros arquivos como link. Os arquivos ficam numa pasta
// privada; o link assinado é pedido na hora de mostrar.
function AttachmentView({ a }: { a: Att }) {
  const [href, setHref] = useState<string | null>(a.url ?? null)
  useEffect(() => {
    let vivo = true
    if (a.path) supabase.storage.from('support-attachments').createSignedUrl(a.path, 3600).then(({ data }) => { if (vivo) setHref(data?.signedUrl ?? null) })
    return () => { vivo = false }
  }, [a.path])
  const isImg = (a.tipo || '').startsWith('image/')
  if (!href) return <span style={{ fontSize: 12.5, color: BRAND.muted }}>{a.nome}</span>
  if (isImg) return <a href={href} target="_blank" rel="noreferrer"><img src={href} alt={a.nome} style={{ maxWidth: '100%', maxHeight: 220, borderRadius: 12, display: 'block', border: `1px solid ${BRAND.line}` }} /></a>
  return <a href={href} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5, fontWeight: 700, color: BRAND.primaryDark, textDecoration: 'underline', wordBreak: 'break-all' }}><FileText size={15} /> {a.nome}</a>
}
interface Thread { id: string; status: 'ai' | 'escalated' | 'resolved'; user_unread: number }

const SUGGESTIONS = ['Como cadastro um lead novo?', 'Como agendo uma visita?', 'Como instalo a Áion no celular?', 'Como respondo uma conversa do WhatsApp?']

const ROUTE_LABEL: Record<string, string> = (() => {
  const m: Record<string, string> = { '/academia': 'a Academia' }
  for (const l of LESSONS) { const p = l.to.split('?')[0]; if (!m[p]) m[p] = MODULE_BY_ID[l.module]?.label || p }
  return m
})()

function parse(body: string) {
  const telas: string[] = []; let equipe = false; let aula: string | null = null
  const text = body
    .replace(/\[\[TELA:(\/[a-z0-9\-/]*)\]\]/gi, (_, p) => { if (ROUTE_LABEL[p] && !telas.includes(p)) telas.push(p); return '' })
    .replace(/\[\[AULA:([a-z0-9_\-.]+)\]\]/gi, (_, k) => { if (LESSONS.some(l => l.key === k)) aula = k; return '' })
    .replace(/\[\[EQUIPE\]\]/g, () => { equipe = true; return '' })
    .trim()
  return { text, telas, equipe, aula: aula as string | null }
}

export default function AskAi({ onNavigate, compact }: { onNavigate?: () => void; compact?: boolean }) {
  const { user } = useAuth()
  const loc = useLocation()
  const navigate = useNavigate()
  const [thread, setThread] = useState<Thread | null>(null)
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [files, setFiles] = useState<File[]>([])

  const load = useCallback(async (id?: string) => {
    if (!user?.id) return
    let t: Thread | null = null
    if (id) {
      const { data } = await supabase.from('support_threads').select('id,status,user_unread').eq('id', id).maybeSingle()
      t = (data as Thread | null) ?? null
    } else {
      const { data } = await supabase.from('support_threads').select('id,status,user_unread').eq('user_id', user.id).neq('status', 'resolved').order('last_message_at', { ascending: false }).limit(1)
      t = ((data ?? [])[0] as Thread | undefined) ?? null
    }
    setThread(t)
    if (t) {
      const { data: m } = await supabase.from('support_messages').select('id,author_type,body,created_at,author_name,attachments').eq('thread_id', t.id).order('created_at', { ascending: true })
      setMsgs((m ?? []) as Msg[])
      if (t.user_unread > 0) supabase.rpc('support_mark_read', { p_thread: t.id }).then(() => {}, () => {})
    } else setMsgs([])
    setLoading(false)
  }, [user?.id])

  useEffect(() => { load() }, [load])

  // resposta da equipe chega na hora
  useEffect(() => {
    if (!thread?.id) return
    const ch = supabase.channel(`support_${thread.id}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'support_messages', filter: `thread_id=eq.${thread.id}` }, () => { load(thread.id) })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'support_threads', filter: `id=eq.${thread.id}` }, () => { load(thread.id) })
      .subscribe()
    return () => { supabase.removeChannel(ch) }
  }, [thread?.id, load])

  useEffect(() => { const el = listRef.current; if (el) requestAnimationFrame(() => { el.scrollTop = el.scrollHeight }) }, [msgs.length, busy, thread?.status])

  const send = async (raw?: string) => {
    const message = (raw ?? text).trim()
    if (!message || busy) return
    setBusy(true); setErr(''); setText('')
    setMsgs(p => [...p, { id: 'tmp' + Date.now(), author_type: 'user', body: message, created_at: new Date().toISOString() }])
    try {
      const { data, error } = await supabase.functions.invoke('help-ai', { body: { thread_id: thread?.id ?? null, message, route: loc.pathname } })
      if (error || !data || (data as { error?: string }).error) throw new Error('falha')
      await load((data as { thread_id: string }).thread_id)
    } catch {
      setErr('Não consegui enviar agora. Tente de novo em instantes.')
      await load(thread?.id)
    }
    setBusy(false)
  }

  const pick = (list: FileList | null) => {
    if (!list) return
    const novos = [...files]
    for (const f of Array.from(list)) {
      if (f.size > MAX_FILE) { setErr(`"${f.name}" passa de 10 MB.`); continue }
      if (novos.length >= MAX_FILES) { setErr('No máximo 5 arquivos por mensagem.'); break }
      novos.push(f)
    }
    setFiles(novos)
    if (fileRef.current) fileRef.current.value = ''
  }

  const sendFiles = async () => {
    if (!thread || !user?.id || busy || (!text.trim() && files.length === 0)) return
    setBusy(true); setErr('')
    try {
      const anexos: Att[] = []
      for (const f of files) {
        const limpo = f.name.replace(/[^\w.\- ()]/g, '_').slice(0, 80)
        const path = `${user.id}/${thread.id}/${crypto.randomUUID()}-${limpo}`
        const { error } = await supabase.storage.from('support-attachments').upload(path, f, { contentType: f.type || 'application/octet-stream' })
        if (error) throw error
        anexos.push({ path, nome: f.name, tipo: f.type })
      }
      const { error } = await supabase.rpc('support_send_files', { p_thread: thread.id, p_body: text.trim(), p_attachments: anexos })
      if (error) throw error
      setText(''); setFiles([])
      await load(thread.id)
    } catch {
      setErr('Não consegui enviar o arquivo agora. Tente de novo.')
    }
    setBusy(false)
  }

  const callTeam = async () => {
    if (!thread) return
    setBusy(true)
    const { error } = await supabase.rpc('support_escalate', { p_thread: thread.id })
    if (error) setErr('Não consegui chamar a equipe agora. Tente de novo.')
    await load(thread.id)
    setBusy(false)
  }
  const resolve = async () => {
    if (!thread) return
    await supabase.rpc('support_close', { p_thread: thread.id })
    setThread(null); setMsgs([])
  }
  const goto = (p: string) => { onNavigate?.(); navigate(p) }

  const escalated = thread?.status === 'escalated'
  const lastAi = useMemo(() => [...msgs].reverse().find(m => m.author_type === 'ai'), [msgs])

  const bubble = (m: Msg) => {
    const mine = m.author_type === 'user'
    const p = mine ? { text: m.body, telas: [] as string[], equipe: false, aula: null as string | null } : parse(m.body)
    return (
      <div key={m.id} style={{ display: 'flex', flexShrink: 0, justifyContent: mine ? 'flex-end' : 'flex-start' }}>
        <div style={{ maxWidth: '88%', display: 'flex', flexDirection: 'column', gap: 6, alignItems: mine ? 'flex-end' : 'flex-start' }}>
          {m.author_type === 'staff' && <span style={{ fontSize: 11.5, fontWeight: 800, color: BRAND.primaryDark }}>{m.author_name ? `${m.author_name} · Equipe Áion` : 'Equipe Áion'}</span>}
          <div style={{ padding: '10px 13px', borderRadius: 16, borderBottomRightRadius: mine ? 4 : 16, borderBottomLeftRadius: mine ? 16 : 4, fontSize: 14.5, lineHeight: 1.45, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            background: mine ? BRAND.primary : m.author_type === 'staff' ? BRAND.soft : '#fff', color: mine ? '#fff' : BRAND.ink, border: mine ? 'none' : `1px solid ${m.author_type === 'staff' ? BRAND.softLine : BRAND.line}` }}>{p.text !== '📎 Anexo' && p.text}{(m.attachments ?? []).length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: p.text !== '📎 Anexo' ? 8 : 0 }}>{(m.attachments ?? []).map((a, i) => <AttachmentView key={i} a={a} />)}</div>}</div>
          {p.telas.map(t => (
            <button key={t} type="button" onClick={() => goto(t)} style={chip}><ExternalLink size={14} /> Abrir {ROUTE_LABEL[t]}</button>
          ))}
          {p.aula && (
            <button type="button" onClick={() => goto(`/academia?aula=${p.aula}`)} style={chip}><ExternalLink size={14} /> Ver a aula: {LESSONS.find(l => l.key === p.aula)?.title}</button>
          )}
          {!escalated && m.id === lastAi?.id && !busy && (p.equipe || msgs.filter(x => x.author_type === 'user').length >= 2) && (
            <button type="button" onClick={callTeam} disabled={busy} style={{ ...chip, background: 'transparent', border: 'none', color: BRAND.muted, fontWeight: 700, fontSize: 13, minHeight: 30, padding: '0 4px', textDecoration: 'underline' }}><LifeBuoy size={13} /> Falar com a equipe da Áion</button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0', height: '100%', minHeight: 0, overflow: 'hidden', background: compact ? '#F8FAFC' : 'transparent' }}>
      <div ref={listRef} style={{ flex: '1 1 0', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', WebkitOverflowScrolling: 'touch', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {loading ? <div style={{ display: 'flex', justifyContent: 'center', padding: 24 }}><Loader2 size={20} className="animate-spin" color={BRAND.primary} /></div> : (
          <>
            {msgs.length === 0 && (
              <div style={{ background: '#fff', border: `1px solid ${BRAND.line}`, borderRadius: 18, padding: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 800, color: BRAND.ink }}><Sparkles size={18} color={BRAND.primary} /> Pergunte o que quiser</div>
                <div style={{ fontSize: 13.5, color: BRAND.muted, marginTop: 4, lineHeight: 1.45 }}>Eu respondo com base nas aulas da Academia. Se eu não souber, chamo a equipe da Áion.</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
                  {SUGGESTIONS.map(s => <button key={s} type="button" onClick={() => send(s)} style={{ ...chip, justifyContent: 'flex-start', textAlign: 'left', height: 'auto', minHeight: 42, padding: '9px 12px' }}>{s}</button>)}
                </div>
              </div>
            )}
            {msgs.map(bubble)}
            {busy && <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: BRAND.muted, fontSize: 13.5 }}><Loader2 size={16} className="animate-spin" /> Pensando…</div>}
            {escalated && <div style={{ padding: '10px 12px', borderRadius: 14, background: BRAND.warnSoft, border: '1px solid #FDE68A', color: '#78350F', fontSize: 13.5, lineHeight: 1.4 }}>A equipe da Áion foi chamada. Você recebe um aviso no celular quando responderem.</div>}
            {err && <div style={{ padding: '10px 12px', borderRadius: 14, background: BRAND.dangerSoft, color: BRAND.danger, fontSize: 13.5 }}>{err}</div>}
            {thread && !busy && <button type="button" onClick={resolve} style={{ ...chip, alignSelf: 'center', color: BRAND.success }}><CheckCircle2 size={15} /> Já resolvi, obrigado</button>}
          </>
        )}
      </div>
      <div style={{ flexShrink: 0, background: '#fff', borderTop: `1px solid ${BRAND.line}`, padding: '10px 12px calc(10px + env(safe-area-inset-bottom))' }}>
        {files.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            {files.map((f, i) => (
              <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', padding: '5px 8px 5px 10px', borderRadius: 10, background: BRAND.soft, border: `1px solid ${BRAND.softLine}`, fontSize: 12.5, fontWeight: 700, color: BRAND.primaryDark }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 200 }}>{f.name}</span>
                <button type="button" aria-label={`Remover ${f.name}`} onClick={() => setFiles(p => p.filter((_, k) => k !== i))} style={{ border: 'none', background: 'transparent', padding: 0, display: 'flex', cursor: 'pointer', color: BRAND.primaryDark }}><X size={14} /></button>
              </span>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          {escalated && (
            <>
              <input ref={fileRef} type="file" multiple accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.zip" onChange={e => pick(e.target.files)} style={{ display: 'none' }} />
              <button type="button" aria-label="Anexar arquivo ou foto" onClick={() => fileRef.current?.click()} disabled={busy} style={{ width: 46, height: 46, borderRadius: 14, border: `1.5px solid ${BRAND.line}`, background: '#fff', color: BRAND.primaryDark, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}><Paperclip size={19} /></button>
            </>
          )}
          <input value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (files.length) sendFiles(); else send() } }} maxLength={2000}
            placeholder={escalated ? 'Escreva para a equipe' : 'Escreva sua dúvida'} style={{ flex: 1, minWidth: 0, height: 46, borderRadius: 14, border: `1.5px solid ${BRAND.line}`, padding: '0 14px', fontSize: 16, color: BRAND.ink, outline: 'none', fontFamily: 'inherit' }} />
          <button type="button" aria-label="Enviar" onClick={() => (files.length ? sendFiles() : send())} disabled={(!text.trim() && files.length === 0) || busy} style={{ width: 46, height: 46, borderRadius: 14, border: 'none', background: 'var(--aion-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', opacity: (!text.trim() && files.length === 0) || busy ? .45 : 1, flexShrink: 0 }}><Send size={18} /></button>
        </div>
      </div>
    </div>
  )
}

const chip: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, height: 38, padding: '0 13px', borderRadius: 12, border: `1px solid ${BRAND.line}`, background: '#fff', color: BRAND.ink, fontFamily: 'inherit', fontWeight: 700, fontSize: 13.5, cursor: 'pointer' }
