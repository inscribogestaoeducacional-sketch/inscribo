// Aba "Resultados": contestações enviadas pelos pais e parecer da coordenação.
import { useCallback, useEffect, useState } from 'react'
import { BRAND } from '../../lib/brand'
import { db, candName, APPEAL_KIND, type Appeal, type Candidate, type Contest } from '../../lib/concurso'

const card: React.CSSProperties = { background: '#fff', border: `1px solid ${BRAND.line}`, borderRadius: 16, padding: 16 }
const field: React.CSSProperties = { border: `1px solid ${BRAND.line}`, borderRadius: 10, padding: '9px 11px', fontSize: 14, fontFamily: 'inherit', color: BRAND.ink, background: '#fff', boxSizing: 'border-box' }
const btn = (primary = false, color?: string): React.CSSProperties => ({
  display: 'inline-flex', gap: 6, alignItems: 'center', justifyContent: 'center', padding: '10px 14px', borderRadius: 12, fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', fontSize: 14,
  border: primary ? 0 : `1px solid ${color ?? BRAND.line}`, background: primary ? (color ?? BRAND.primary) : '#fff', color: primary ? '#fff' : (color ?? BRAND.ink),
})
const ST = { pending: { t: 'Aguardando', bg: '#FEF3C7', fg: '#B45309' }, accepted: { t: 'Aceita', bg: '#D1FAE5', fg: '#047857' }, rejected: { t: 'Não aceita', bg: '#FEE2E2', fg: '#B91C1C' } } as const

export default function Contestacoes({ contest, cands, onChanged, flash }: { contest: Contest; cands: Candidate[]; onChanged: () => void; flash: (m: string) => void }) {
  const [items, setItems] = useState<Appeal[]>([])
  const [text, setText] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [showDone, setShowDone] = useState(false)
  const [open, setOpen] = useState(contest.appeals_open !== false)
  const [deadline, setDeadline] = useState((contest.appeals_deadline ?? '').slice(0, 10))

  const load = useCallback(async () => {
    const { data } = await db.from('contest_appeals').select('*').eq('contest_id', contest.id).order('created_at', { ascending: false })
    setItems(data ?? [])
  }, [contest.id])
  useEffect(() => { load() }, [load])

  const by = new Map(cands.map(c => [c.id, c]))
  const pend = items.filter(a => a.status === 'pending')
  const done = items.filter(a => a.status !== 'pending')

  const answer = async (a: Appeal, status: 'accepted' | 'rejected') => {
    const response = (text[a.id] ?? a.response ?? '').trim()
    if (response.length < 3) return flash('Escreva o parecer para o pai antes de responder.')
    setBusy(a.id)
    const { error } = await db.from('contest_appeals').update({ status, response, responded_at: new Date().toISOString() }).eq('id', a.id)
    setBusy(null)
    if (error) return flash('Erro: ' + error.message)
    flash(status === 'accepted' ? 'Contestação aceita. O pai já vê o parecer.' : 'Parecer enviado. O pai já vê a resposta.')
    load()
  }
  const saveSettings = async (o: boolean, d: string) => {
    const { error } = await db.from('contests').update({ appeals_open: o, appeals_deadline: d ? new Date(d + 'T23:59:59-03:00').toISOString() : null }).eq('id', contest.id)
    if (error) flash('Erro: ' + error.message); else onChanged()
  }

  const Row = ({ a }: { a: Appeal }) => {
    const c = by.get(a.candidate_id); const st = ST[a.status]
    return (
      <div style={{ border: `1px solid ${BRAND.line}`, borderRadius: 12, padding: 12, display: 'grid', gap: 8 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <b style={{ color: BRAND.ink }}>{c ? candName(c) : 'Aluno'}</b>
          {c && <span style={{ fontSize: 12.5, color: BRAND.muted }}>nº {c.number} · {c.grade}</span>}
          <span style={{ marginLeft: 'auto', background: st.bg, color: st.fg, borderRadius: 99, padding: '2px 9px', fontSize: 12.5, fontWeight: 800 }}>{st.t}</span>
        </div>
        <div style={{ fontSize: 13.5, fontWeight: 700, color: BRAND.ink }}>{a.kind === 'questao' ? `Questão ${a.question_n}` : APPEAL_KIND[a.kind]} <span style={{ fontWeight: 500, color: BRAND.muted }}>· {new Date(a.created_at).toLocaleDateString('pt-BR')}</span></div>
        <div style={{ fontSize: 14, whiteSpace: 'pre-wrap', background: '#F8FAFC', borderRadius: 10, padding: '9px 11px' }}>{a.message}</div>
        {a.status === 'pending' ? (
          <>
            <textarea rows={3} style={{ ...field, resize: 'vertical' }} placeholder="Parecer da coordenação (o pai lê este texto)" value={text[a.id] ?? ''} onChange={e => setText({ ...text, [a.id]: e.target.value })} />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button style={btn(true, '#047857')} disabled={busy === a.id} onClick={() => answer(a, 'accepted')}>Aceitar</button>
              <button style={btn(false, '#B91C1C')} disabled={busy === a.id} onClick={() => answer(a, 'rejected')}>Não aceitar</button>
            </div>
            {a.kind === 'questao' && <div style={{ fontSize: 12.5, color: BRAND.muted }}>Se aceitar e a questão tiver erro, use "Anular questões" acima para valer para todos.</div>}
          </>
        ) : a.response && <div style={{ fontSize: 14, background: '#F1F5F9', borderRadius: 10, padding: '9px 11px' }}><b style={{ display: 'block', fontSize: 12.5, color: BRAND.muted }}>Seu parecer</b><span style={{ whiteSpace: 'pre-wrap' }}>{a.response}</span></div>}
      </div>
    )
  }

  return (
    <div style={{ ...card, display: 'grid', gap: 12 }}>
      <div>
        <div style={{ fontWeight: 800, color: BRAND.ink }}>Contestações dos pais {pend.length > 0 && <span style={{ background: '#FEF3C7', color: '#B45309', borderRadius: 99, padding: '2px 9px', fontSize: 12.5, marginLeft: 6 }}>{pend.length} aguardando</span>}</div>
        <div style={{ fontSize: 13, color: BRAND.muted }}>{items.length === 0 ? 'Nenhuma contestação recebida até agora.' : `${items.length} recebida(s), ${done.length} respondida(s).`}</div>
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 14, fontWeight: 700, color: BRAND.ink }}>
          <input type="checkbox" checked={open} onChange={e => { setOpen(e.target.checked); saveSettings(e.target.checked, deadline) }} /> Receber contestações
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5, fontWeight: 700, color: BRAND.muted }}>Prazo (opcional)
          <input type="date" style={field} value={deadline} onChange={e => setDeadline(e.target.value)} onBlur={() => saveSettings(open, deadline)} />
        </label>
      </div>
      {pend.map(a => <Row key={a.id} a={a} />)}
      {done.length > 0 && <div>
        <button style={{ ...btn(), padding: '7px 12px', fontSize: 13 }} onClick={() => setShowDone(s => !s)}>{showDone ? 'Esconder respondidas' : `Ver respondidas (${done.length})`}</button>
        {showDone && <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>{done.map(a => <Row key={a.id} a={a} />)}</div>}
      </div>}
    </div>
  )
}
