// Página pública do resultado (aberta pelo QR code). Só mostra algo depois que a escola divulga.
import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { supabase } from '../../lib/supabase'

const LET = 'ABCDE'
const ST: Record<string, { t: string; bg: string; fg: string }> = {
  hit: { t: 'Acertou', bg: '#D1FAE5', fg: '#047857' }, miss: { t: 'Errou', bg: '#FEE2E2', fg: '#B91C1C' },
  blank: { t: 'Em branco', bg: '#F1F5F9', fg: '#475569' }, annulled: { t: 'Anulada', bg: '#FEF3C7', fg: '#B45309' },
}

type Info = { name: string; year: number; school_name: string; logo_url: string | null; primary_color: string | null }
type Res = { ok: boolean; error?: string; not_released?: boolean; student_name?: string; grade?: string; number?: number; contest?: string; hits?: number; total?: number; objective?: number | null; essay?: number | null; has_essay?: boolean; final?: number | null; decision?: string | null; scholarship_pct?: number | null; stage?: number; position?: number | null; position_of?: number | null; waitlist_pos?: number | null; tie_note?: string | null; denied_whatsapp?: string | null; denied_message?: string | null; questions?: Q[]; corrected?: boolean; absent?: boolean; vis?: { questions?: boolean; objective?: boolean; essay?: boolean; final?: boolean; position?: boolean; scholarship?: boolean } }
type Q = { n: number; subject: string | null; mine: string | null; correct: string; status: 'hit' | 'miss' | 'blank' | 'annulled'; mode?: string | null; statement: string; images: string[]; alternatives: string[] }
const maskDate = (v: string) => { const d = v.replace(/\D/g, '').slice(0, 8); return d.length <= 2 ? d : d.length <= 4 ? `${d.slice(0, 2)}/${d.slice(2)}` : `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4)}` }

export default function ConcursoResultado() {
  const slug = window.location.pathname.split('/').filter(Boolean)[1] || ''
  const [info, setInfo] = useState<Info | null | undefined>(undefined)
  const [number, setNumber] = useState('')
  const [birth, setBirth] = useState('')
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState<Res | null>(null)
  const [view, setView] = useState<'questoes' | 'espelho'>('questoes')
  const [media, setMedia] = useState<Record<string, string>>({})
  type AppealItem = { id: string; kind: string; question_n: number | null; message: string; status: 'pending' | 'accepted' | 'rejected'; response: string | null; created_at: string }
  const [appeals, setAppeals] = useState<{ open: boolean; deadline: string | null; items: AppealItem[] } | null>(null)
  const [ap, setAp] = useState<{ open: boolean; kind: string; q: string; text: string; busy: boolean; err: string }>({ open: false, kind: '', q: '', text: '', busy: false, err: '' })
  const [scans, setScans] = useState<{ card: string | null; essay: string | null }>({ card: null, essay: null })
  useEffect(() => { (supabase as any).rpc('contest_public_get', { p_slug: slug }).then(({ data }: any) => setInfo(data ?? null)) }, [slug])

  const loadAppeals = async (n: number, iso: string) => {
    const { data } = await (supabase as any).rpc('contest_public_appeals', { p_slug: slug, p_number: n, p_birth: iso })
    if (data?.ok) setAppeals({ open: !!data.open, deadline: data.deadline ?? null, items: data.items ?? [] })
  }
  const sendAppeal = async () => {
    const m = birth.match(/^(\d{2})\/(\d{2})\/(\d{4})$/); if (!m) return
    if (!ap.kind) return setAp({ ...ap, err: 'Escolha o que deseja contestar.' })
    if (ap.kind === 'questao' && !ap.q) return setAp({ ...ap, err: 'Escolha a questão.' })
    setAp({ ...ap, busy: true, err: '' })
    const iso = `${m[3]}-${m[2]}-${m[1]}`
    const { data } = await (supabase as any).rpc('contest_public_appeal_create', { p_slug: slug, p_number: Number(number), p_birth: iso, p_kind: ap.kind, p_question: ap.kind === 'questao' ? Number(ap.q) : null, p_message: ap.text })
    if (data?.ok) { setAp({ open: false, kind: '', q: '', text: '', busy: false, err: '' }); loadAppeals(Number(number), iso) }
    else setAp({ ...ap, busy: false, err: data?.error ?? 'Não foi possível enviar agora. Tente de novo.' })
  }
  const color = info?.primary_color || '#05907B'
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const m = birth.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
    if (!number.trim() || !m) return setRes({ ok: false, error: 'Informe o número da inscrição e a data de nascimento (dd/mm/aaaa).' })
    setBusy(true)
    const { data } = await (supabase as any).rpc('contest_public_result', { p_slug: slug, p_number: Number(number), p_birth: `${m[3]}-${m[2]}-${m[1]}` })
    setBusy(false); setRes(data ?? { ok: false, error: 'Não foi possível consultar agora. Tente de novo.' })
    if (data?.ok) {
      setAppeals(null); loadAppeals(Number(number), `${m[3]}-${m[2]}-${m[1]}`)
      setScans({ card: null, essay: null })
      ;(supabase as any).functions.invoke('contest-result-media', { body: { slug, number: Number(number), birth: `${m[3]}-${m[2]}-${m[1]}` } }).then(({ data: md }: any) => { setMedia(md?.urls ?? {}); setScans({ card: md?.card ?? null, essay: md?.essay ?? null }) }).catch(() => {})
    }
  }
  const input: React.CSSProperties = { width: '100%', boxSizing: 'border-box', border: '1px solid #D5DCE6', borderRadius: 12, padding: '12px 13px', fontSize: 16, fontFamily: 'inherit', color: '#1A2B4A', background: '#fff' }

  if (info === undefined) return <div style={{ padding: 60, textAlign: 'center' }}><Loader2 className="animate-spin" /></div>
  if (info === null) return <div style={{ padding: 40, textAlign: 'center', fontFamily: 'system-ui', color: '#475569' }}>Concurso não encontrado.</div>

  const stage = res?.stage ?? 3
  const dec = res?.ok && !res.absent && stage >= 3 && res.vis?.scholarship !== false ? (res.decision ?? 'pending') : null
  const banner = dec === 'granted' ? { bg: '#D1FAE5', fg: '#047857', t: `Parabéns! Bolsa de ${res!.scholarship_pct}%` }
    : dec === 'waitlist' ? { bg: '#FEF3C7', fg: '#B45309', t: res!.waitlist_pos ? `Lista de espera · ${res!.waitlist_pos}º da lista` : 'Lista de espera' }
    : dec === 'denied' ? { bg: '#F1F5F9', fg: '#475569', t: 'Não contemplado com a bolsa' }
    : { bg: '#E0E7FF', fg: '#3730A3', t: 'Decisão da bolsa em análise' }

  return (
    <div style={{ minHeight: '100vh', background: '#F6F8FB', fontFamily: 'Inter, system-ui, sans-serif', color: '#1A2B4A' }}>
      <header style={{ background: color, color: '#fff', padding: '26px 18px 54px' }}>
        <div style={{ maxWidth: 560, margin: '0 auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            {info.logo_url && <img src={info.logo_url} alt="" style={{ width: 46, height: 46, borderRadius: 12, background: '#fff', objectFit: 'contain', padding: 4 }} />}
            <div style={{ fontWeight: 700, fontSize: 15 }}>{info.school_name}</div>
          </div>
          <h1 style={{ margin: '20px 0 4px', fontSize: 28, fontWeight: 800, color: '#fff', lineHeight: 1.15 }}>Resultado — {info.name}</h1>
        </div>
      </header>
      <main style={{ maxWidth: 560, margin: '-30px auto 40px', padding: '0 14px' }}>
        {!res?.ok && (
          <form onSubmit={submit} style={{ background: '#fff', borderRadius: 18, padding: 18, boxShadow: '0 8px 30px -14px rgba(15,23,42,.25)', display: 'grid', gap: 10 }}>
            <div style={{ fontSize: 14.5, color: '#475569' }}>Digite os dados da inscrição para ver o resultado.</div>
            <label style={{ fontSize: 13, fontWeight: 700, color: '#475569' }}>Número da inscrição<input style={{ ...input, marginTop: 6 }} inputMode="numeric" value={number} onChange={e => setNumber(e.target.value.replace(/\D/g, ''))} /></label>
            <label style={{ fontSize: 13, fontWeight: 700, color: '#475569' }}>Data de nascimento do aluno<input style={{ ...input, marginTop: 6 }} inputMode="numeric" placeholder="dd/mm/aaaa" value={birth} onChange={e => setBirth(maskDate(e.target.value))} /></label>
            {res && !res.ok && <div role="alert" style={{ color: res.not_released ? '#3730A3' : '#B91C1C', background: res.not_released ? '#E0E7FF' : '#FEF2F2', borderRadius: 10, padding: '10px 12px', fontSize: 14 }}>{res.error}</div>}
            <button disabled={busy} style={{ background: color, color: '#fff', border: 0, borderRadius: 12, padding: '14px', fontSize: 16, fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit' }}>{busy ? 'Consultando…' : 'Ver resultado'}</button>
          </form>
        )}
        {res?.ok && (
          <section style={{ background: '#fff', borderRadius: 18, padding: 18, boxShadow: '0 8px 30px -14px rgba(15,23,42,.25)' }}>
            <div style={{ fontSize: 13, color: '#64748B' }}>Inscrição nº {res.number} · {res.grade}</div>
            <div style={{ fontSize: 22, fontWeight: 800, margin: '2px 0 14px' }}>{res.student_name}</div>
            {dec && <div style={{ background: banner.bg, color: banner.fg, borderRadius: 12, padding: '14px 16px', fontWeight: 800, fontSize: 18 }}>{banner.t}</div>}
            {dec === 'denied' && <div style={{ marginTop: 10, border: '1px solid #E2E8F0', borderRadius: 12, padding: '14px 16px' }}>
              <div style={{ fontSize: 15, lineHeight: 1.5 }}>{res!.denied_message || `Você não foi contemplado com a bolsa, infelizmente. Mas nós${info?.school_name ? ' do ' + info.school_name : ''} temos uma condição especial para você. Entre em contato com a nossa secretaria pelo WhatsApp.`}</div>
              {res!.denied_whatsapp && <a href={`https://wa.me/${res!.denied_whatsapp.length <= 11 ? '55' + res!.denied_whatsapp : res!.denied_whatsapp}?text=${encodeURIComponent(`Olá! Sou responsável por ${res!.student_name} (inscrição ${res!.number}) no ${res!.contest}. Gostaria de saber sobre a condição especial.`)}`} target="_blank" rel="noreferrer" style={{ display: 'block', marginTop: 12, textAlign: 'center', background: '#16A34A', color: '#fff', fontWeight: 800, padding: '13px 16px', borderRadius: 12, textDecoration: 'none', fontSize: 16 }}>Falar com a secretaria no WhatsApp</a>}
            </div>}
            {res.position != null && <div style={{ marginTop: 10, border: '1px solid #E2E8F0', borderRadius: 12, padding: '10px 14px', fontWeight: 800 }}>Colocação: {res.position}º lugar <span style={{ fontWeight: 600, color: '#64748B' }}>de {res.position_of} na {res.grade}</span>{res.tie_note && <div style={{ fontWeight: 600, fontSize: 13.5, color: '#92400E', marginTop: 4 }}>{res.tie_note}</div>}</div>}
            {(() => {
              const showObj = res.vis?.objective !== false && res.objective != null
              const showEssay = stage >= 2 && !!res.has_essay
              const showFinal = stage >= 2 && res.final != null && !(res.has_essay && res.essay == null)
              const n = (showObj ? 1 : 0) + (showEssay ? 1 : 0) + (showFinal ? 1 : 0)
              if (res.absent) return <div style={{ marginTop: 14, background: '#F1F5F9', borderRadius: 12, padding: '14px 16px', fontSize: 15, color: '#334155' }}><b style={{ display: 'block', fontSize: 16, color: '#0F172A', marginBottom: 2 }}>Não compareceu à prova</b>Este aluno não fez a prova do concurso, por isso não há nota nem colocação. Em caso de dúvida, fale com a secretaria da escola.</div>
              if (res.corrected === false || (res.corrected === undefined && res.objective == null)) return <div style={{ marginTop: 14, fontSize: 14, color: '#64748B' }}>A prova deste aluno ainda não foi corrigida. Procure a secretaria da escola.</div>
              if (!n) return null
              return (
                <div style={{ display: 'grid', gridTemplateColumns: `repeat(${n},1fr)`, gap: 8, marginTop: 14 }}>
                  {showObj && <Box t="Prova objetiva" v={`${res.hits}/${res.total}`} s={`${res.objective} de 100`} />}
                  {showEssay && <Box t="Redação" v={res.essay != null ? `${res.essay}` : 'em correção'} s="de 100" />}
                  {showFinal && <Box t="Nota final" v={`${res.final}`} s="de 100" strong color={color} />}
                </div>
              )
            })()}
            {stage < 3 && !res.absent && <div style={{ marginTop: 12, fontSize: 13, color: '#3730A3', background: '#E0E7FF', borderRadius: 10, padding: '9px 12px' }}>{stage < 2 ? 'A nota da redação, a nota final, a colocação e a bolsa serão liberadas em breve.' : 'A colocação e a decisão da bolsa serão liberadas em breve.'}</div>}
            {!!res.questions?.length && (
              <div style={{ marginTop: 16 }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
                  {([['questoes', 'Questões'], ['espelho', 'Espelho do gabarito']] as const).map(([k, t]) => (
                    <button key={k} onClick={() => setView(k)} style={{ flex: 1, padding: '10px 8px', borderRadius: 10, border: `1px solid ${view === k ? color : '#D5DCE6'}`, background: view === k ? color : '#fff', color: view === k ? '#fff' : '#1A2B4A', fontWeight: 800, fontSize: 14, fontFamily: 'inherit', cursor: 'pointer' }}>{t}</button>
                  ))}
                </div>
                {view === 'espelho' ? (
                  <div style={{ border: '1px solid #E2E8F0', borderRadius: 12, overflow: 'hidden' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '44px 1fr 1fr 1.2fr', background: '#F1F5F9', fontSize: 12, fontWeight: 800, color: '#475569', padding: '8px 10px' }}><span>Nº</span><span>Você marcou</span><span>Gabarito</span><span>Resultado</span></div>
                    {res.questions.map(q => (
                      <div key={q.n} style={{ display: 'grid', gridTemplateColumns: '44px 1fr 1fr 1.2fr', alignItems: 'center', padding: '7px 10px', borderTop: '1px solid #EEF2F6', fontSize: 14 }}>
                        <b>{q.n}</b><span>{q.mine ?? '—'}</span><b>{q.correct}</b>
                        <span style={{ background: ST[q.status].bg, color: ST[q.status].fg, borderRadius: 99, padding: '2px 8px', fontSize: 12.5, fontWeight: 800, justifySelf: 'start' }}>{ST[q.status].t}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ display: 'grid', gap: 10 }}>
                    {res.questions.map(q => (
                      <details key={q.n} style={{ border: `1px solid ${ST[q.status].bg}`, borderRadius: 12, padding: '10px 12px' }}>
                        <summary style={{ cursor: 'pointer', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontWeight: 800, fontSize: 14.5 }}>
                          <span>Questão {q.n}</span>{q.subject && <span style={{ fontWeight: 600, color: '#64748B', fontSize: 13 }}>{q.subject}</span>}
                          <span style={{ marginLeft: 'auto', background: ST[q.status].bg, color: ST[q.status].fg, borderRadius: 99, padding: '2px 9px', fontSize: 12.5 }}>{ST[q.status].t}</span>
                        </summary>
                        <div style={{ marginTop: 10, fontSize: 15, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{q.statement}</div>
                        {q.images?.map(pth => media[pth] ? <img key={pth} src={media[pth]} alt="" style={{ display: 'block', maxWidth: '100%', maxHeight: 320, margin: '10px auto', objectFit: 'contain' }} /> : <div key={pth} style={{ height: 60, background: '#F1F5F9', borderRadius: 8, margin: '10px 0' }} />)}
                        <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>
                          {q.alternatives.map((t, i) => {
                            const L = LET[i], isMine = q.mine === L, isOk = q.correct === L
                            return (
                              <div key={i} style={{ display: 'flex', gap: 8, borderRadius: 10, padding: '8px 10px', border: `1px solid ${isOk ? '#34D399' : isMine ? '#F87171' : '#E2E8F0'}`, background: isOk ? '#ECFDF5' : isMine ? '#FEF2F2' : '#fff', fontSize: 14.5 }}>
                                <b style={{ width: 18 }}>{L}</b><span style={{ flex: 1 }}>{t}</span>
                                {(isOk || isMine) && <span style={{ fontSize: 12, fontWeight: 800, color: isOk ? '#047857' : '#B91C1C', whiteSpace: 'nowrap' }}>{isOk && isMine ? 'Sua resposta · correta' : isOk ? 'Correta' : 'Sua resposta'}</span>}
                              </div>
                            )
                          })}
                        </div>
                        {q.status === 'annulled' && <div style={{ marginTop: 8, fontSize: 13, color: '#B45309', fontWeight: 700 }}>{q.mode === 'remove' ? 'Questão anulada e retirada da prova. Não conta na nota.' : 'Questão anulada. Vale ponto para todos os alunos.'}</div>}
                      </details>
                    ))}
                  </div>
                )}
              </div>
            )}
            {(scans.card || scans.essay) && (
              <div style={{ marginTop: 16, display: 'grid', gap: 14 }}>
                {scans.card && <div><div style={{ fontWeight: 800, fontSize: 15, marginBottom: 6 }}>Seu cartão-resposta</div><div style={{ fontSize: 12.5, color: '#64748B', marginBottom: 6 }}>Foto da folha que o aluno entregou. Toque para ampliar.</div><a href={scans.card} target="_blank" rel="noreferrer"><img src={scans.card} alt="Cartão-resposta do aluno" style={{ width: '100%', borderRadius: 12, border: '1px solid #E2E8F0' }} /></a></div>}
                {scans.essay && <div><div style={{ fontWeight: 800, fontSize: 15, marginBottom: 6 }}>Sua redação</div><div style={{ fontSize: 12.5, color: '#64748B', marginBottom: 6 }}>Foto da folha de redação do aluno. Toque para ampliar.</div><a href={scans.essay} target="_blank" rel="noreferrer"><img src={scans.essay} alt="Redação do aluno" style={{ width: '100%', borderRadius: 12, border: '1px solid #E2E8F0' }} /></a></div>}
              </div>
            )}
            {appeals && !res.absent && (appeals.open || appeals.items.length > 0) && (
              <div style={{ marginTop: 18, borderTop: '1px solid #E2E8F0', paddingTop: 16 }}>
                <div style={{ fontWeight: 800, fontSize: 16 }}>Contestação</div>
                <div style={{ fontSize: 13.5, color: '#64748B', margin: '2px 0 10px' }}>Viu algo errado em uma questão, no cartão ou na redação? Conte para a coordenação e você recebe a resposta aqui mesmo.{appeals.open && appeals.deadline ? ` Prazo até ${new Date(appeals.deadline).toLocaleDateString('pt-BR')}.` : ''}</div>
                {appeals.items.map(it => {
                  const st = it.status === 'accepted' ? { t: 'Aceita', bg: '#D1FAE5', fg: '#047857' } : it.status === 'rejected' ? { t: 'Não aceita', bg: '#FEE2E2', fg: '#B91C1C' } : { t: 'Em análise', bg: '#FEF3C7', fg: '#B45309' }
                  return (
                    <div key={it.id} style={{ border: '1px solid #E2E8F0', borderRadius: 12, padding: '10px 12px', marginBottom: 8 }}>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <b style={{ fontSize: 14.5 }}>{it.kind === 'questao' ? `Questão ${it.question_n}` : it.kind === 'cartao' ? 'Cartão-resposta' : it.kind === 'redacao' ? 'Redação' : 'Outro assunto'}</b>
                        <span style={{ marginLeft: 'auto', background: st.bg, color: st.fg, borderRadius: 99, padding: '2px 9px', fontSize: 12.5, fontWeight: 800 }}>{st.t}</span>
                      </div>
                      <div style={{ fontSize: 14, marginTop: 6, whiteSpace: 'pre-wrap' }}>{it.message}</div>
                      {it.response && <div style={{ marginTop: 8, background: '#F1F5F9', borderRadius: 10, padding: '9px 11px', fontSize: 14 }}><b style={{ display: 'block', fontSize: 12.5, color: '#475569', marginBottom: 2 }}>Resposta da coordenação</b><span style={{ whiteSpace: 'pre-wrap' }}>{it.response}</span></div>}
                    </div>
                  )
                })}
                {appeals.open && !ap.open && <button onClick={() => setAp({ ...ap, open: true })} style={{ background: color, color: '#fff', border: 0, borderRadius: 12, padding: '12px 14px', fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', width: '100%', fontSize: 15 }}>Fazer uma contestação</button>}
                {appeals.open && ap.open && (
                  <div style={{ border: `1px solid ${color}`, borderRadius: 12, padding: 12, display: 'grid', gap: 10 }}>
                    <label style={{ fontSize: 13, fontWeight: 700, color: '#475569' }}>O que você quer contestar?
                      <select value={ap.kind} onChange={e => setAp({ ...ap, kind: e.target.value, q: '', err: '' })} style={{ ...input, marginTop: 6 }}>
                        <option value="">Escolha…</option>
                        {!!res.questions?.length && <option value="questao">Uma questão</option>}
                        <option value="cartao">Cartão-resposta</option>
                        {res.has_essay && <option value="redacao">Redação</option>}
                        <option value="outro">Outro assunto</option>
                      </select>
                    </label>
                    {ap.kind === 'questao' && (
                      <label style={{ fontSize: 13, fontWeight: 700, color: '#475569' }}>Qual questão?
                        <select value={ap.q} onChange={e => setAp({ ...ap, q: e.target.value, err: '' })} style={{ ...input, marginTop: 6 }}>
                          <option value="">Escolha…</option>
                          {res.questions?.map(q => <option key={q.n} value={q.n}>Questão {q.n}{q.subject ? ` · ${q.subject}` : ''}</option>)}
                        </select>
                      </label>
                    )}
                    <label style={{ fontSize: 13, fontWeight: 700, color: '#475569' }}>Explique o motivo
                      <textarea value={ap.text} maxLength={1500} rows={5} onChange={e => setAp({ ...ap, text: e.target.value, err: '' })} placeholder="Ex.: acredito que a alternativa B também está correta porque…" style={{ ...input, marginTop: 6, resize: 'vertical' }} />
                    </label>
                    {ap.err && <div role="alert" style={{ color: '#B91C1C', background: '#FEF2F2', borderRadius: 10, padding: '9px 11px', fontSize: 14 }}>{ap.err}</div>}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button disabled={ap.busy} onClick={sendAppeal} style={{ flex: 1, background: color, color: '#fff', border: 0, borderRadius: 12, padding: '12px', fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', fontSize: 15 }}>{ap.busy ? 'Enviando…' : 'Enviar contestação'}</button>
                      <button onClick={() => setAp({ open: false, kind: '', q: '', text: '', busy: false, err: '' })} style={{ border: '1px solid #D5DCE6', background: '#fff', color: '#1A2B4A', borderRadius: 12, padding: '12px 14px', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}>Cancelar</button>
                    </div>
                  </div>
                )}
              </div>
            )}
            <div style={{ fontSize: 12.5, color: '#64748B', marginTop: 14 }}>Dúvidas sobre o resultado e a matrícula: fale com a secretaria da escola.</div>
            <button onClick={() => setRes(null)} style={{ marginTop: 12, border: `1px solid ${color}`, color, background: '#fff', borderRadius: 12, padding: '10px 14px', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}>Consultar outra inscrição</button>
          </section>
        )}
      </main>
    </div>
  )
}
function Box({ t, v, s, strong, color }: { t: string; v: string; s: string; strong?: boolean; color?: string }) {
  return <div style={{ border: `1px solid ${strong ? color : '#E2E8F0'}`, borderRadius: 12, padding: '10px 8px', textAlign: 'center' }}><div style={{ fontSize: 12, color: '#64748B', fontWeight: 700 }}>{t}</div><div style={{ fontSize: 22, fontWeight: 800, color: strong ? color : '#1A2B4A' }}>{v}</div><div style={{ fontSize: 11.5, color: '#64748B' }}>{s}{!s.startsWith('d') && s !== '' && !strong ? '%' : ''}</div></div>
}
