// Aba "Resultados": ranking por série, decisão de bolsas pela coordenação, PDF e divulgação (com QR code).
import { useCallback, useEffect, useMemo, useState } from 'react'
import QRCode from 'qrcode'
import { BRAND } from '../../lib/brand'
import AnulacaoQuestoes from './ConcursoAnulacao'
import Contestacoes from './ConcursoContestacoes'
import PlanoBolsas from './ConcursoBolsas'
import CriteriosDesempate from './ConcursoDesempate'
import { db, essayFor, finalScore, GRADES, slugify, isAbsent, rankPool, tiebreakOf, tieLabel, tieNote, type Candidate, type Contest, type Decision, type Essay, type Subject, candName } from '../../lib/concurso'

const card: React.CSSProperties = { background: '#fff', border: `1px solid ${BRAND.line}`, borderRadius: 16, padding: 16 }
const sel: React.CSSProperties = { border: `1px solid ${BRAND.line}`, borderRadius: 10, padding: '7px 9px', fontSize: 13.5, fontFamily: 'inherit', color: BRAND.ink, background: '#fff' }
const btn = (primary = false): React.CSSProperties => ({
  display: 'inline-flex', gap: 6, alignItems: 'center', justifyContent: 'center', padding: '9px 14px', borderRadius: 12, fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5,
  border: primary ? 0 : `1px solid ${BRAND.line}`, background: primary ? `linear-gradient(135deg, ${BRAND.primary}, ${BRAND.primaryDark})` : '#fff', color: primary ? '#fff' : BRAND.ink,
})
type Res = { candidate_id: string; score: number; total: number; by_subject?: Record<string, { hits: number; total: number }> | null }
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))
const waLink = (phone: string, text: string) => { let d = phone.replace(/\D/g, ''); if (d.length <= 11) d = '55' + d; return `https://wa.me/${d}?text=${encodeURIComponent(text)}` }
const decKey = (d?: Decision) => !d ? 'pending' : d.status === 'granted' ? `p:${d.scholarship_pct}` : d.status
const decLabel = (d?: Decision) => !d || d.status === 'pending' ? 'Sem decisão' : d.status === 'granted' ? `Bolsa ${d.scholarship_pct}%` : d.status === 'waitlist' ? `Lista de espera${d.waitlist_pos ? ` · ${d.waitlist_pos}º` : ''}` : 'Não classificado'

const VIEW_HINT = {
  ranking: 'Veja a nota e a posição de cada aluno e escolha a decisão da bolsa. Quem faltou não entra no ranking.',
  bolsas: 'Defina quantas bolsas de cada faixa e distribua pelo ranking. Os pais só veem quando você liberar a etapa 3.',
  contest: 'Responda aos pais que contestaram uma questão, o cartão ou a redação.',
  divulgar: 'Libere o resultado aos pais em etapas e escolha o que eles enxergam.',
} as const

export default function ConcursoResultados({ contest, cands, onChanged }: { contest: Contest; cands: Candidate[]; onChanged: () => void }) {
  const [results, setResults] = useState<Res[]>([])
  const [subjects, setSubjects] = useState<Subject[]>([])
  const [essays, setEssays] = useState<Essay[]>([])
  const [decs, setDecs] = useState<Decision[]>([])
  const [school, setSchool] = useState<{ name: string; logo_url: string | null } | null>(null)
  const [grade, setGrade] = useState('')
  const [qr, setQr] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [confirmPub, setConfirmPub] = useState<number | null>(null)
  const [view, setView] = useState<'ranking' | 'bolsas' | 'contest' | 'divulgar'>('ranking')
  const [appealsPending, setAppealsPending] = useState(0)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [bulk, setBulk] = useState('')
  const link = contest.public_slug ? `${window.location.origin}/bolsas/${contest.public_slug}/resultado` : ''

  const load = useCallback(async () => {
    db.from('contest_appeals').select('id', { count: 'exact', head: true }).eq('contest_id', contest.id).eq('status', 'pending').then(({ count }: any) => setAppealsPending(count ?? 0))
    const [r, e, d, i, sb] = await Promise.all([
      db.from('contest_results').select('candidate_id,score,total,by_subject').eq('contest_id', contest.id),
      db.from('contest_essays').select('*').eq('contest_id', contest.id),
      db.from('contest_decisions').select('*').eq('contest_id', contest.id),
      db.from('institutions').select('name, logo_url').eq('id', contest.institution_id).maybeSingle(),
      db.from('contest_subjects').select('id,name,position,contest_id').eq('contest_id', contest.id).order('position'),
    ])
    setSubjects(sb.data ?? []); setResults(r.data ?? []); setEssays(e.data ?? []); setDecs(d.data ?? []); setSchool(i.data)
  }, [contest.id, contest.institution_id])
  useEffect(() => { load() }, [load])
  useEffect(() => { if (link) QRCode.toDataURL(link, { margin: 1, width: 360 }).then(setQr) }, [link])
  const flash = (m: string) => { setMsg(m); setTimeout(() => setMsg(''), 5000) }

  const rules = useMemo(() => tiebreakOf(contest.result_rules, subjects), [contest.result_rules, subjects])
  const rows = useMemo(() => {
    const all = cands.map(c => {
      const res = results.find(r => r.candidate_id === c.id)
      const abs = isAbsent(c)
      const f = abs ? { ...finalScore(contest, c.grade, null, null), pending: false } : finalScore(contest, c.grade, res, essays.find(e => e.candidate_id === c.id))
      const subj: Record<string, number> = {}
      if (!abs && res?.by_subject) Object.entries(res.by_subject).forEach(([id, v]) => { subj[id] = v.hits })
      return { c, ...f, subj, hits: !abs && res ? `${res.score}/${res.total}` : null, dec: decs.find(d => d.candidate_id === c.id) }
    })
    const out: ((typeof all)[number] & { pos: number | null; tieBy: string | null; tieTotal: boolean })[] = []
    for (const g of contest.grades.length ? contest.grades : GRADES) {
      const list = all.filter(x => x.c.grade === g)
      rankPool(list.filter(x => x.final != null), rules).forEach(x => out.push(x))
      list.filter(x => x.final == null).forEach(x => out.push({ ...x, pos: null, tieBy: null, tieTotal: false }))
    }
    return out
  }, [cands, results, essays, decs, contest, rules])
  const waitlistSize = contest.result_rules?.waitlist_size ?? 4
  const shown = rows.filter(r => !grade || r.c.grade === grade)
  const absentN = rows.filter(r => isAbsent(r.c)).length
  const missing = rows.filter(r => r.final == null && !isAbsent(r.c)).length
  const essayPending = rows.filter(r => r.pending).length
  const undecided = rows.filter(r => r.final != null && (!r.dec || r.dec.status === 'pending')).length
  const published = contest.status === 'published'

  const setDecision = async (candId: string, value: string) => {
    const base = { institution_id: contest.institution_id, contest_id: contest.id, candidate_id: candId, decided_at: new Date().toISOString() }
    const r0 = rows.find(x => x.c.id === candId)
    const pos = r0?.pos != null ? { position: r0.pos, position_of: rows.filter(x => x.c.grade === r0.c.grade && x.pos != null).length, tie_note: tieNote(r0, subjects) } : {}
    const wl = Math.max(0, ...rows.filter(x => x.dec?.status === 'waitlist' && x.c.id !== candId).map(x => x.dec?.waitlist_pos ?? 0)) + 1
    const row = value.startsWith('p:') ? { ...base, ...pos, status: 'granted', scholarship_pct: Number(value.slice(2)), waitlist_pos: null } : { ...base, ...pos, status: value, scholarship_pct: null, waitlist_pos: value === 'waitlist' ? (r0?.dec?.waitlist_pos ?? wl) : null }
    const { error } = await db.from('contest_decisions').upsert(row, { onConflict: 'contest_id,candidate_id' })
    if (error) flash('Não foi possível salvar: ' + error.message); else { flash('Decisão salva.'); load() }
  }
  const bulkApply = async () => {
    if (!bulk || picked.size === 0) return
    const base = { institution_id: contest.institution_id, contest_id: contest.id, decided_at: new Date().toISOString() }
    const chosen = rows.filter(r => picked.has(r.c.id) && r.final != null)
    const poolN = (g: string) => rows.filter(r => r.c.grade === g && r.pos != null).length
    let wl = Math.max(0, ...rows.filter(r => r.dec?.status === 'waitlist' && !picked.has(r.c.id)).map(r => r.dec?.waitlist_pos ?? 0))
    const up = chosen.map(r => {
      const pos = r.pos != null ? { position: r.pos, position_of: poolN(r.c.grade), tie_note: tieNote(r, subjects) } : {}
      if (bulk.startsWith('p:')) return { ...base, ...pos, candidate_id: r.c.id, status: 'granted', scholarship_pct: Number(bulk.slice(2)), waitlist_pos: null }
      if (bulk === 'waitlist') return { ...base, ...pos, candidate_id: r.c.id, status: 'waitlist', scholarship_pct: null, waitlist_pos: ++wl }
      return { ...base, ...pos, candidate_id: r.c.id, status: bulk, scholarship_pct: null, waitlist_pos: null }
    })
    if (!up.length) return flash('Nenhum dos selecionados tem nota.')
    const { error } = await db.from('contest_decisions').upsert(up, { onConflict: 'contest_id,candidate_id' })
    if (error) return flash('Não foi possível salvar: ' + error.message)
    flash(`${up.length} ${up.length === 1 ? 'aluno atualizado' : 'alunos atualizados'}.`); setPicked(new Set()); setBulk(''); load()
  }
  const stage = published ? Math.max(1, contest.release_stage ?? 0) : 0
  const setStage = async (n: number) => {
    setBusy(true); setConfirmPub(null)
    if (n >= 3) { // grava a colocação já com o desempate, para a página dos pais mostrar a mesma posição
      const sync = rows.filter(r => r.dec && r.pos != null).map(r => ({ institution_id: contest.institution_id, contest_id: contest.id, candidate_id: r.c.id, status: r.dec!.status, scholarship_pct: r.dec!.scholarship_pct, waitlist_pos: r.dec!.waitlist_pos ?? null, decided_at: new Date().toISOString(), position: r.pos, position_of: rows.filter(x => x.c.grade === r.c.grade && x.pos != null).length, tie_note: tieNote(r, subjects) }))
      if (sync.length) await db.from('contest_decisions').upsert(sync, { onConflict: 'contest_id,candidate_id' })
    }
    const { error } = await db.from('contests').update({ release_stage: n, status: n >= 1 ? 'published' : 'closed' }).eq('id', contest.id)
    setBusy(false); if (error) flash('Erro: ' + error.message); else { flash(n === 0 ? 'Divulgação retirada. Ninguém vê mais nada.' : `Etapa ${n} liberada. As famílias já podem consultar.`); onChanged() }
  }

  const exportRanking = () => {
    const hdr = ['Série', 'Posição', 'Inscrição', 'Aluno', 'Responsável', 'WhatsApp', 'Acertos', 'Objetiva', 'Redação', 'Nota final', 'Situação', 'Decisão da bolsa', 'Desempate']
    const list = rows.filter(r => !grade || r.c.grade === grade)
    const data = list.map(r => [r.c.grade, r.pos ?? '', r.c.number, candName(r.c), r.c.responsible_name ?? '', r.c.phone ?? '', r.hits ?? '', r.obj ?? '', r.essay ?? '', r.final ?? '',
      r.c.duplicate_of ? 'Inscrição repetida' : r.c.present === false ? 'Faltou' : r.final == null ? 'Sem nota' : 'Classificado', decLabel(r.dec), r.tieBy ? tieLabel(r.tieBy, subjects) : r.tieTotal ? 'Empate total' : ''])
    const csv = [hdr, ...data].map(l => l.map(v => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\n')
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }))
    a.download = `ranking-${contest.public_slug || 'concurso'}${grade ? '-' + slugify(grade) : ''}.csv`; a.click()
    flash(`Planilha com ${data.length} alunos baixada.`)
  }
  const printRanking = (onlyApproved = false) => {
    const w = window.open('', '_blank'); if (!w) return flash('Libere pop-ups para gerar o PDF.')
    const grades = grade ? [grade] : (contest.grades.length ? contest.grades : GRADES)
    const body = grades.map(g => {
      const list = rows.filter(r => r.c.grade === g && r.pos != null && (!onlyApproved || r.dec?.status === 'granted' || r.dec?.status === 'waitlist'))
      if (!list.length) return ''
      const hasE = essayFor(contest, g).enabled
      return `<h2>${esc(g)}</h2><table><thead><tr><th>Pos.</th><th>Insc.</th><th style="text-align:left">Aluno</th><th>Acertos</th><th>Objetiva</th>${hasE ? '<th>Redação</th>' : ''}<th>Nota final</th><th>Decisão</th><th>Desempate</th></tr></thead><tbody>${list.map(r => `<tr><td>${r.pos}º</td><td>${r.c.number}</td><td style="text-align:left">${esc(candName(r.c))}</td><td>${r.hits ?? '-'}</td><td>${r.obj ?? '-'}</td>${hasE ? `<td>${r.essay ?? '-'}</td>` : ''}<td><b>${r.final}</b></td><td>${esc(decLabel(r.dec))}</td><td>${r.tieBy ? 'Empate · ' + esc(tieLabel(r.tieBy, subjects)) : r.tieTotal ? 'Empate total' : ''}</td></tr>`).join('')}</tbody></table>${rows.filter(r => r.c.grade === g && r.pos == null && !isAbsent(r.c)).length ? `<div class="sub">Sem nota lançada: ${rows.filter(r => r.c.grade === g && r.pos == null && !isAbsent(r.c)).map(r => esc(candName(r.c)) + ' (' + r.c.number + ')').join(', ')}</div>` : ''}${rows.filter(r => r.c.grade === g && isAbsent(r.c)).length ? `<div class="sub">Faltaram: ${rows.filter(r => r.c.grade === g && isAbsent(r.c)).map(r => esc(candName(r.c)) + ' (' + r.c.number + ')').join(', ')}</div>` : ''}`
    }).join('')
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Ranking — ${esc(contest.name)}</title><style>@page{size:A4;margin:14mm}body{font-family:Arial,sans-serif;color:#000;font-size:11pt}h1{font-size:16pt;margin:0}h2{font-size:13pt;margin:16px 0 6px;border-bottom:2px solid ${esc(contest.print_color || BRAND.primary)};padding-bottom:3px}table{width:100%;border-collapse:collapse;font-size:10pt;break-inside:auto}th,td{border:1px solid #999;padding:3px 6px;text-align:center}th{background:#eee}tr{break-inside:avoid}.sub{color:#444;font-size:10pt;margin:2px 0 8px}</style></head><body><h1>${esc(school?.name ?? '')} — ${esc(contest.name)}</h1><div class="sub">Ranking por série · uso da coordenação${published ? '' : ' · resultado ainda não divulgado'}</div>${body || '<p>Sem notas lançadas.</p>'}<script>setTimeout(()=>window.print(),400)</script></body></html>`)
    w.document.close()
  }
  const printQr = () => {
    const w = window.open('', '_blank'); if (!w) return flash('Libere pop-ups para imprimir.')
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>QR do resultado</title><style>@page{size:A4;margin:20mm}body{font-family:Arial,sans-serif;text-align:center;color:#000}h1{font-size:26pt;margin:20mm 0 6mm}p{font-size:14pt}img{width:110mm;height:110mm}</style></head><body><h1>Resultado do ${esc(contest.name)}</h1><p>Aponte a câmera do celular para o QR code</p><img src="${qr}"/><p>ou acesse:<br><b>${esc(link)}</b></p><p style="font-size:12pt">Tenha em mãos o número da inscrição e a data de nascimento do aluno.</p><script>setTimeout(()=>window.print(),400)</script></body></html>`)
    w.document.close()
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {msg && <div role="status" style={{ position: 'fixed', left: '50%', bottom: 24, transform: 'translateX(-50%)', zIndex: 200, maxWidth: 'min(520px, calc(100vw - 24px))', background: BRAND.ink, color: '#fff', borderRadius: 14, padding: '12px 18px', fontSize: 14.5, fontWeight: 700, boxShadow: '0 14px 40px -12px rgba(0,0,0,.5)' }}>{msg}</div>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {([['ranking', 'Ranking'], ['bolsas', 'Bolsas'], ['contest', 'Contestações'], ['divulgar', 'Lançar resultado']] as [typeof view, string][]).map(([k, l]) => {
          const on = view === k
          return (
            <button key={k} type="button" role="tab" aria-selected={on} onClick={() => setView(k)}
              style={{ display: 'flex', alignItems: 'center', gap: 6, border: on ? 'none' : '1px solid #E3E8F0', background: on ? 'var(--aion-grad)' : '#fff', color: on ? '#fff' : '#5B6B86', fontWeight: 800, fontSize: 12.5, padding: '8px 11px', borderRadius: 999, fontFamily: 'inherit', cursor: 'pointer', boxShadow: on ? '0 8px 18px -10px rgba(0,122,110,.8)' : 'none' }}>
              {l}{k === 'contest' && appealsPending > 0 && <span style={{ background: on ? '#fff' : '#B45309', color: on ? BRAND.primary : '#fff', borderRadius: 99, padding: '1px 7px', fontSize: 12 }}>{appealsPending}</span>}
            </button>
          )
        })}
      </div>
      <div style={{ fontSize: 13.5, color: BRAND.muted }}>{VIEW_HINT[view]}</div>

      {view === 'ranking' && <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 10 }}>
        {([['Inscritos', cands.length], ['Faltaram ou repetidas', absentN], ['Com nota', rows.filter(r => r.final != null).length], ['Sem nota', missing], ['Redação por corrigir', essayPending], ['Sem decisão', undecided]] as [string, number][]).map(([l, v]) => (
          <div key={l} style={card}><div style={{ fontSize: 12.5, fontWeight: 700, color: BRAND.muted }}>{l}</div><div style={{ fontSize: 26, fontWeight: 800, color: BRAND.ink }}>{v}</div></div>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <select style={sel} value={grade} onChange={e => setGrade(e.target.value)}><option value="">Todas as séries</option>{(contest.grades.length ? contest.grades : GRADES).map(g => <option key={g}>{g}</option>)}</select>
        <button style={btn()} onClick={() => printRanking(false)}>Imprimir lista (PDF)</button>
        <button style={btn(true)} onClick={() => printRanking(true)}>Imprimir aprovados</button>
        <button style={btn()} onClick={exportRanking}>Baixar planilha</button>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13.5, fontWeight: 700, color: BRAND.ink }}>
          <input type="checkbox" style={{ width: 20, height: 20, accentColor: BRAND.primary }} checked={shown.filter(r => r.final != null).length > 0 && shown.filter(r => r.final != null).every(r => picked.has(r.c.id))} onChange={e => setPicked(e.target.checked ? new Set(shown.filter(r => r.final != null).map(r => r.c.id)) : new Set())} />
          Selecionar todos{grade ? ` de ${grade}` : ''}
        </label>
      </div>
      {picked.size > 0 && (
        <div style={{ position: 'sticky', top: 8, zIndex: 20, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', background: BRAND.ink, color: '#fff', borderRadius: 14, padding: '10px 12px', boxShadow: '0 14px 30px -14px rgba(0,0,0,.5)' }}>
          <b style={{ fontSize: 14 }}>{picked.size} {picked.size === 1 ? 'selecionado' : 'selecionados'}</b>
          <select style={{ ...sel, flex: '1 1 160px', minWidth: 0 }} value={bulk} onChange={e => setBulk(e.target.value)} aria-label="Decisão para os selecionados">
            <option value="">Escolher decisão…</option>
            {contest.scholarship_tiers.map(t => <option key={t.label} value={`p:${t.percent}`}>Bolsa {t.label}</option>)}
            <option value="waitlist">Lista de espera</option><option value="denied">Não classificado</option><option value="pending">Sem decisão</option>
          </select>
          <button style={btn(true)} disabled={!bulk} onClick={bulkApply}>Aplicar</button>
          <button style={{ ...btn(), padding: '9px 12px' }} onClick={() => setPicked(new Set())}>Limpar</button>
        </div>
      )}

      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        {shown.length === 0 && <div style={{ padding: 16, fontSize: 14, color: BRAND.muted }}>Nenhum inscrito.</div>}
        {shown.map((r, i) => (
          <div key={r.c.id} style={{ padding: '12px 14px', borderTop: i ? `1px solid ${BRAND.line}` : 0, display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <input type="checkbox" disabled={r.final == null} checked={picked.has(r.c.id)} onChange={e => setPicked(p => { const n = new Set(p); e.target.checked ? n.add(r.c.id) : n.delete(r.c.id); return n })} aria-label={`Selecionar ${r.c.student_name}`} style={{ width: 22, height: 22, accentColor: BRAND.primary, flex: 'none' }} />
              <div style={{ width: 38, fontWeight: 800, fontSize: 16, color: BRAND.primaryDark, flex: 'none' }}>{r.pos != null ? `${r.pos}º` : '—'}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 700, color: BRAND.ink, fontSize: 14.5 }}>{candName(r.c)}</div>
                <div style={{ fontSize: 12.5, color: BRAND.muted }}>nº {r.c.number} · {r.c.grade}{r.tieBy && <b style={{ color: '#92400E' }}> · desempate: {tieLabel(r.tieBy, subjects)}</b>}{r.tieTotal && <b style={{ color: '#B91C1C' }}> · empate total</b>}</div>
              </div>
              <div style={{ textAlign: 'right', flex: 'none' }}>
                <div style={{ fontWeight: 800, fontSize: 18, color: BRAND.ink, lineHeight: 1 }}>{r.final ?? '-'}</div>
                <div style={{ fontSize: 11.5, color: BRAND.muted }}>nota final</div>
              </div>
            </div>
            <div style={{ fontSize: 13, color: BRAND.muted, paddingLeft: 66 }}>{isAbsent(r.c) ? <b style={{ color: '#B91C1C' }}>Faltou, não fez a prova</b> : <>{r.hits ? <b style={{ color: BRAND.ink }}>{r.hits} acertos</b> : 'Sem cartão lido'} · Objetiva {r.obj ?? '-'}{r.hasEssay ? ` · Redação ${r.essay ?? 'pendente'}` : ''}</>}</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingLeft: 66 }}>
              <select style={{ ...sel, flex: '1 1 150px', minWidth: 0 }} value={decKey(r.dec)} disabled={r.final == null} onChange={e => setDecision(r.c.id, e.target.value)} aria-label={`Decisão para ${r.c.student_name}`}>
                <option value="pending">Sem decisão</option>
                {contest.scholarship_tiers.map(t => <option key={t.label} value={`p:${t.percent}`}>Bolsa {t.label}</option>)}
                <option value="waitlist">Lista de espera</option><option value="denied">Não classificado</option>
              </select>
              {r.dec?.status === 'waitlist' && r.dec.waitlist_pos != null && <span style={{ alignSelf: 'center', fontSize: 12.5, fontWeight: 800, color: '#92400E', background: '#FEF3C7', borderRadius: 99, padding: '3px 10px' }}>{r.dec.waitlist_pos}º da lista</span>}
              {published && r.c.phone && <a style={{ ...btn(), textDecoration: 'none', padding: '7px 12px', fontSize: 12.5 }} target="_blank" rel="noreferrer" href={waLink(r.c.phone, `Olá, ${r.c.responsible_name}! O resultado do ${contest.name} já está disponível. Para ver o de ${r.c.student_name}, acesse ${link} e informe o número da inscrição (${r.c.number}) e a data de nascimento do aluno.`)}>Avisar no WhatsApp</a>}
            </div>
          </div>
        ))}
      </div>
      </>}

      {view === 'bolsas' && <>
      <CriteriosDesempate contest={contest} subjects={subjects} rules={rules} waitlistSize={waitlistSize} onChanged={onChanged} flash={flash} />
      <PlanoBolsas contest={contest} rows={rows} rules={rules} subjects={subjects} waitlistSize={waitlistSize} onChanged={onChanged} flash={flash} reload={load} />

      </>}

      {view === 'contest' && <>
      <Contestacoes contest={contest} cands={cands} onChanged={onChanged} flash={flash} />

      </>}

      {view === 'divulgar' && <>
      {(() => {
        const totalTies = rows.filter(r => r.tieTotal).length
        const items: [boolean, string][] = [
          [missing === 0, missing === 0 ? 'Todos os presentes têm nota lançada' : `${missing} sem nota lançada (corrija na aba Correção)`],
          [essayPending === 0, essayPending === 0 ? 'Redações corrigidas' : `${essayPending} redações por corrigir`],
          [appealsPending === 0, appealsPending === 0 ? 'Nenhuma contestação aguardando' : `${appealsPending} contestações aguardando resposta`],
          [totalTies === 0, totalTies === 0 ? 'Sem empate que o desempate não resolva' : `${totalTies} alunos em empate total (confira o ranking)`],
          [undecided === 0, undecided === 0 ? 'Todos têm decisão (bolsa, lista de espera ou não classificado)' : `${undecided} sem decisão (use Bolsas > Gravar e completar a lista)`],
        ]
        const ok = items.every(i => i[0])
        return (
          <div style={{ ...card, borderColor: ok ? '#A7F3D0' : '#FCD34D' }}>
            <div style={{ fontWeight: 800, fontSize: 16, color: BRAND.ink }}>{ok ? 'Pronto para lançar' : 'Antes de lançar'}</div>
            <div style={{ display: 'grid', gap: 4, marginTop: 8 }}>
              {items.map(([good, t]) => <div key={t} style={{ fontSize: 13.5, color: good ? '#047857' : '#B45309', fontWeight: 700 }}>{good ? '✓' : '!'} {t}</div>)}
            </div>
          </div>
        )
      })()}
      <div style={card}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ fontWeight: 800, fontSize: 16, color: BRAND.ink, flex: 1 }}>Divulgação do resultado</div>
          <span style={{ fontSize: 12.5, fontWeight: 800, padding: '4px 10px', borderRadius: 99, background: stage > 0 ? '#D1FAE5' : '#FEF3C7', color: stage > 0 ? '#047857' : '#B45309' }}>{stage === 0 ? 'Ainda não divulgado' : `Etapa ${stage} liberada`}</span>
        </div>
        <div style={{ fontSize: 13.5, color: BRAND.muted, margin: '8px 0' }}>Você libera em etapas. Enquanto uma etapa não for liberada, ninguém vê aquele conteúdo, mesmo com o QR code. A família consulta com o número da inscrição e a data de nascimento do aluno.</div>
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          {qr && <img src={qr} alt="QR code do resultado" style={{ width: 110, height: 110, border: `1px solid ${BRAND.line}`, borderRadius: 10 }} />}
          <div style={{ flex: 1, minWidth: 220 }}>
            <div style={{ fontSize: 13, color: BRAND.muted, overflowWrap: 'anywhere' }}>{link || 'Defina o endereço da página na aba Concurso para gerar o QR code.'}</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
              {link && <button style={btn()} onClick={() => navigator.clipboard?.writeText(link).then(() => flash('Link copiado.'))}>Copiar link</button>}
              {qr && <button style={btn()} onClick={printQr}>Imprimir QR code</button>}
            </div>
          </div>
        </div>
        <div style={{ marginTop: 14, display: 'grid', gap: 8 }}>
          {([
            [1, 'Gabarito e acertos', 'O aluno vê as questões, o que marcou, a resposta correta e quantas acertou.', missing > 0 ? `${missing} sem nota` : ''],
            [2, 'Redação e nota final', 'Mostra a nota da redação e a nota final.', essayPending > 0 ? `${essayPending} com redação por corrigir` : ''],
            [3, 'Colocação e bolsa', 'Mostra a colocação na série e a decisão da bolsa.', undecided > 0 ? `${undecided} sem decisão de bolsa` : ''],
          ] as [number, string, string, string][]).map(([n, t, d, warn]) => {
            const on = stage >= n
            return (
              <div key={n} style={{ border: `1px solid ${on ? '#A7F3D0' : BRAND.line}`, background: on ? '#F0FDF9' : '#fff', borderRadius: 12, padding: '10px 12px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ fontWeight: 800, fontSize: 14, color: BRAND.ink }}>Etapa {n} · {t} {on && <span style={{ color: '#047857', fontSize: 12.5 }}>· liberada</span>}</div>
                  <div style={{ fontSize: 12.5, color: BRAND.muted }}>{d}{!on && warn && <b style={{ color: '#B45309' }}> Atenção: {warn}.</b>}</div>
                </div>
                {confirmPub === n ? (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 13, fontWeight: 700, color: BRAND.ink }}>Liberar para as famílias agora?</span>
                    <button style={btn(true)} onClick={() => setStage(n)}>Sim, liberar</button><button style={btn()} onClick={() => setConfirmPub(null)}>Cancelar</button>
                  </div>
                ) : stage === n ? <button style={btn()} disabled={busy} onClick={() => setStage(n - 1)}>Retirar</button>
                  : stage < n ? <button style={btn(true)} disabled={busy} onClick={() => setConfirmPub(n)}>Liberar</button>
                  : <span style={{ fontSize: 12.5, color: BRAND.muted }}>retire a etapa {stage} antes</span>}
              </div>
            )
          })}
        </div>
      </div>

      <VisibilidadePais contest={contest} onChanged={onChanged} flash={flash} />

      <AnulacaoQuestoes contest={contest} onChanged={onChanged} flash={flash} />

      </>}
    </div>
  )
}


// O que o pai enxerga na página de resultado. Cada item só aparece depois da etapa em que é liberado; aqui você escolhe se ele aparece ou não.
type VisKey = 'questions' | 'objective' | 'annulment' | 'card_scan' | 'essay' | 'essay_scan' | 'final' | 'position' | 'tiebreak' | 'scholarship'
const VIS_GROUPS: { etapa: string; items: [VisKey, string, string][] }[] = [
  { etapa: 'Etapa 1 · gabarito', items: [
    ['objective', 'Acertos e nota da prova objetiva', 'Ex.: 31/40 · 77,5 de 100'],
    ['questions', 'Questões e espelho do gabarito', 'Enunciado, o que o aluno marcou e o gabarito de cada questão'],
    ['card_scan', 'Foto do cartão-resposta do aluno', 'O pai vê a folha que o aluno entregou, para conferir as marcações'],
    ['annulment', 'Avisar quando a questão foi anulada', 'Desligado: ponto para todos aparece como acerto e a questão tirada da prova some da lista'],
  ] },
  { etapa: 'Etapa 2 · notas', items: [
    ['essay', 'Nota da redação', 'Só nas séries que têm redação'],
    ['essay_scan', 'Foto da redação do aluno', 'O pai vê a folha escaneada da redação'],
    ['final', 'Nota final', 'Objetiva + redação'],
  ] },
  { etapa: 'Etapa 3 · decisão', items: [
    ['position', 'Colocação na série', 'Ex.: 3º lugar de 38'],
    ['tiebreak', 'Aviso de empate e desempate', 'Ex.: empate na nota final, desempate por acertos em Língua Portuguesa'],
    ['scholarship', 'Resultado da bolsa', 'Parabéns, bolsa de X% / lista de espera / sem bolsa'],
  ] },
]
function VisibilidadePais({ contest, onChanged, flash }: { contest: Contest; onChanged: () => void; flash: (m: string) => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const vis = contest.result_visibility ?? {}
  const on = (k: VisKey) => vis[k] !== false
  const set = async (k: VisKey, v: boolean) => {
    setBusy(true)
    const { error } = await db.from('contests').update({ result_visibility: { ...vis, [k]: v } }).eq('id', contest.id)
    setBusy(false)
    if (error) flash('Erro: ' + error.message); else onChanged()
  }
  const hidden = (Object.keys(vis) as VisKey[]).filter(k => vis[k] === false).length
  return (
    <div style={card}>
      <button onClick={() => setOpen(o => !o)} style={{ all: 'unset', cursor: 'pointer', display: 'flex', width: '100%', alignItems: 'center', gap: 10 }} aria-expanded={open}>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 800, color: BRAND.ink }}>O que o pai vê no resultado</div>
          <div style={{ fontSize: 13, color: BRAND.muted }}>{hidden ? `${hidden} ${hidden === 1 ? 'item escondido' : 'itens escondidos'}` : 'Tudo aparece, conforme a etapa liberada.'}</div>
        </div>
        <span style={{ fontWeight: 800, color: BRAND.primaryDark, fontSize: 13 }}>{open ? 'Fechar' : 'Escolher'}</span>
      </button>
      {open && (
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {VIS_GROUPS.map(g => (
            <div key={g.etapa}>
              <div style={{ fontSize: 12.5, fontWeight: 800, color: BRAND.muted, marginBottom: 6 }}>{g.etapa}</div>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {g.items.map(([k, label, hint], i) => (
                  <label key={k} style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '10px 0', borderTop: i ? `1px solid ${BRAND.line}` : 0, cursor: 'pointer' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 700, color: BRAND.ink, fontSize: 14.5 }}>{label}</div>
                      <div style={{ fontSize: 12.5, color: BRAND.muted }}>{hint}</div>
                    </div>
                    <input type="checkbox" role="switch" checked={on(k)} disabled={busy} onChange={e => set(k, e.target.checked)} style={{ width: 22, height: 22, accentColor: BRAND.primary, flex: '0 0 auto' }} />
                  </label>
                ))}
              </div>
            </div>
          ))}
          <div style={{ fontSize: 12.5, color: BRAND.muted }}>Vale na hora. O que está desligado nem sai do servidor para a página do pai.</div>
        </div>
      )}
    </div>
  )
}
