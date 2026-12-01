// Aba "Correção": sobe o PDF dos cartões escaneados, lê, corrige, e leva os casos duvidosos para conferência.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Camera, FileUp, Loader2, Keyboard, CheckCircle2, AlertTriangle, FileText, Eye } from 'lucide-react'
import { BRAND } from '../../lib/brand'
import { db, GRADES, LETTERS, essayFor, type Essay, type Candidate, type Contest, type Question, type Subject, candName } from '../../lib/concurso'
import { gradeAnswers, readCard, readCardFree, type Flag } from '../../lib/omr'
import { ContestImg } from '../../components/concurso/media'
import CorrecaoCamera, { type Outcome, type Parsed } from './CorrecaoCamera'
import { pdfPages } from '../../lib/pdfPages'
import { versionFor, type ExamVersionRow } from '../../lib/concursoProva'

type Result = { id: string; candidate_id: string; version: string; answers: (string | null)[]; flags: Flag[]; score: number; total: number; by_subject: Record<string, { hits: number; total: number }>; status: 'ok' | 'review' | 'manual'; source: 'scan' | 'manual'; scan_path: string | null }
const card: React.CSSProperties = { background: '#fff', border: `1px solid ${BRAND.line}`, borderRadius: 16, padding: 16 }
const btn = (primary = false): React.CSSProperties => ({ display: 'inline-flex', gap: 6, alignItems: 'center', justifyContent: 'center', padding: '9px 14px', borderRadius: 12, fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, border: primary ? 0 : `1px solid ${BRAND.line}`, background: primary ? `linear-gradient(135deg, ${BRAND.primary}, ${BRAND.primaryDark})` : '#fff', color: primary ? '#fff' : BRAND.ink })

function toJpeg(rect: { data: Uint8ClampedArray; w: number; h: number }): Promise<Blob | null> {
  const small = document.createElement('canvas'); small.width = Math.round(rect.w / 2); small.height = Math.round(rect.h / 2)
  const full = document.createElement('canvas'); full.width = rect.w; full.height = rect.h
  const id = new ImageData(rect.w, rect.h); for (let i = 0; i < rect.data.length; i++) { const j = i * 4; id.data[j] = id.data[j + 1] = id.data[j + 2] = rect.data[i]; id.data[j + 3] = 255 }
  full.getContext('2d')!.putImageData(id, 0, 0); small.getContext('2d')!.drawImage(full, 0, 0, small.width, small.height)
  return new Promise(r => small.toBlob(r, 'image/jpeg', 0.7))
}

const VIEW_HINT = {
  cards: 'Escaneie os cartões-resposta e confira os que a leitura ficou em dúvida.',
  presenca: 'Marque quem não veio fazer a prova. Quem faltou sai do ranking, das redações e das bolsas.',
  redacoes: 'Acompanhe as redações recebidas e corrigidas, por série. Toque na redação para ver a folha.',
} as const

export default function ConcursoCorrecao({ contest, subjects, questions, cands, onChanged }: { contest: Contest; subjects: Subject[]; questions: Question[]; cands: Candidate[]; onChanged?: () => void }) {
  const [absent, setAbsent] = useState<Set<string>>(() => new Set(cands.filter(c => c.present === false).map(c => c.id)))
  useEffect(() => { setAbsent(new Set(cands.filter(c => c.present === false).map(c => c.id))) }, [cands])
  const [confirmAbs, setConfirmAbs] = useState(false)
  const [view, setView] = useState<'cards' | 'presenca' | 'redacoes'>('cards')
  const [essayTeachers, setEssayTeachers] = useState<{ user_id: string | null; full_name: string }[]>([])
  useEffect(() => { db.from('contest_essay_teachers').select('contest_teachers(user_id, full_name)').eq('contest_id', contest.id).then(({ data }: any) => setEssayTeachers((data ?? []).map((x: any) => x.contest_teachers).filter((t: any) => t?.full_name))) }, [contest.id])
  const [versions, setVersions] = useState<ExamVersionRow[]>([])
  const [results, setResults] = useState<Result[]>([])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [log, setLog] = useState<string[]>([])
  const [filter, setFilter] = useState<'all' | 'review' | 'ok' | 'missing' | 'absent' | 'noessay' | 'togradeessay' | 'gradedessay'>('all')
  const [essays, setEssays] = useState<Essay[]>([])
  const [viewEssay, setViewEssay] = useState<Candidate | null>(null)
  const [grade, setGrade] = useState('')
  const [editing, setEditing] = useState<Candidate | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [camOpen, setCamOpen] = useState(false)

  const load = useCallback(async () => {
    const [v, r, e] = await Promise.all([
      db.from('contest_exam_versions').select('*').eq('contest_id', contest.id),
      db.from('contest_results').select('*').eq('contest_id', contest.id),
      db.from('contest_essays').select('*').eq('contest_id', contest.id),
    ])
    setVersions(v.data ?? []); setResults(r.data ?? []); setEssays(e.data ?? [])
  }, [contest.id])
  useEffect(() => { load() }, [load])

  const subjectsOf = useMemo(() => {
    const qmap = new Map(questions.map(q => [q.id, q.subject_id]))
    const m = new Map<string, string[]>()
    versions.forEach(v => m.set(`${v.grade}|${v.version}`, v.items.map(it => qmap.get(it.question_id) ?? '-')))
    return m
  }, [versions, questions])
  const keyOf = (c: Candidate, version: string) => versions.find(v => v.grade === c.grade && v.version === version)

  const save = async (c: Candidate, version: string, answers: (string | null)[], flags: Flag[], status: Result['status'], source: Result['source'], scanPath: string | null) => {
    const v = keyOf(c, version); if (!v) return false
    const g = gradeAnswers(answers, v.answer_key, subjectsOf.get(`${c.grade}|${version}`) ?? [])
    const row = { institution_id: contest.institution_id, contest_id: contest.id, candidate_id: c.id, version, answers, flags, score: g.score, total: g.total, by_subject: g.by, status, source, ...(scanPath ? { scan_path: scanPath } : {}), updated_at: new Date().toISOString() }
    const { data, error } = await db.from('contest_results').upsert(row, { onConflict: 'contest_id,candidate_id' }).select('score,total').maybeSingle()
    if (error) return null
    return { score: (data?.score ?? g.score) as number, total: (data?.total ?? g.total) as number }
  }

  // Lê uma página (cartão ou folha de redação) sem salvar nada: devolve o que entendeu.
  // `free`: foto/câmera, em que a folha pode estar em qualquer lugar do quadro. Para PDF escaneado vale a leitura de sempre.
  const readPage = async (image: ImageData, free = false): Promise<Parsed> => {
    let r = free ? readCardFree(image, 1, contest.alternatives_count) : readCard(image, 1, contest.alternatives_count) // 1ª leitura: só alinhar e ler o QR
    if ((!r.ok || !r.qr) && !free) { const alt = readCardFree(image, 1, contest.alternatives_count); if (alt.ok && alt.qr) { r = alt; free = true } } // foto enviada da galeria
    if (!r.ok || !r.qr) return { kind: 'fail', msg: r.error ?? 'QR code não lido' }
    if (r.qr.contestId !== contest.id) return { kind: 'fail', msg: 'cartão de outro concurso' }
    const c = cands.find(x => x.number === r.qr!.number)
    if (!c) return { kind: 'fail', msg: `inscrição ${r.qr.number} não existe` }
    if (r.qr.version === 'R') return { kind: 'essay', number: c.number, name: candName(c), sig: `R${c.number}`, payload: { c, rect: r.rectified } }
    const nQ = versions.find(v => v.grade === c.grade)?.items.length ?? 0
    if (!nQ) return { kind: 'fail', msg: `a prova de ${c.grade} ainda não foi fechada` }
    const rr = free ? readCardFree(image, nQ, contest.alternatives_count) : readCard(image, nQ, contest.alternatives_count)
    if (!rr.ok || !rr.qr) return { kind: 'fail', msg: rr.error ?? 'não consegui ler as respostas' }
    return { kind: 'card', number: c.number, name: candName(c), sig: `C${c.number}:${rr.answers.map(a => a ?? '-').join('')}`, payload: { c, version: r.qr.version, rr } }
  }

  // Salva o que readPage entendeu.
  const commitPage = async (p: Parsed): Promise<Outcome> => {
    if (p.kind === 'fail') return { kind: 'fail', msg: p.msg }
    const { c } = p.payload
    if (p.kind === 'essay') {
      let path: string | null = null
      if (p.payload.rect) {
        const blob = await toJpeg(p.payload.rect)
        if (blob) { path = `${contest.institution_id}/${contest.id}/redacao-${c.number}.jpg`; const up = await db.storage.from('contest-scans').upload(path, blob, { upsert: true, contentType: 'image/jpeg' }); if (up.error) path = null }
      }
      if (!path) return { kind: 'fail', msg: `não consegui guardar a redação de ${candName(c)}` }
      const { error: ee } = await db.from('contest_essays').upsert({ institution_id: contest.institution_id, contest_id: contest.id, candidate_id: c.id, grade: c.grade, scan_path: path }, { onConflict: 'contest_id,candidate_id' })
      if (ee) return { kind: 'fail', msg: 'erro ao salvar a redação' }
      return { kind: 'essay' }
    }
    const { rr, version } = p.payload
    let path: string | null = null
    if (rr.rectified) {
      const blob = await toJpeg(rr.rectified)
      if (blob) { path = `${contest.institution_id}/${contest.id}/${c.number}.jpg`; const up = await db.storage.from('contest-scans').upload(path, blob, { upsert: true, contentType: 'image/jpeg' }); if (up.error) path = null }
    }
    const status = rr.flags.length ? 'review' : 'ok'
    const saved = await save(c, version, rr.answers, rr.flags, status, 'scan', path)
    if (saved) return { kind: status, flags: rr.flags.length, hits: saved.score, total: saved.total }
    return { kind: 'fail', msg: `não consegui salvar o resultado de ${candName(c)}` }
  }

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return
    setBusy(true); setLog([]); const lines: string[] = []; let okN = 0, revN = 0, failN = 0, essayN = 0
    for (const file of Array.from(files)) {
      try {
        for await (const { page, image } of pdfPages(file)) {
          setProgress(`${file.name} · página ${page}`)
          await new Promise(r => setTimeout(r, 0))
          const out = await commitPage(await readPage(image))
          if (out.kind === 'fail') { failN++; lines.push(`${file.name} p.${page}: ${out.msg}`) }
          else if (out.kind === 'essay') essayN++
          else if (out.kind === 'ok') okN++
          else revN++
        }
      } catch (e: any) { failN++; lines.push(`${file.name}: ${e?.message || 'erro ao abrir o arquivo'}`) }
    }
    setBusy(false); setProgress(''); setLog([`Lidos sem dúvida: ${okN} · Para conferir: ${revN} · Redações recebidas: ${essayN} · Com problema: ${failN}`, ...lines]); load()
    if (fileRef.current) fileRef.current.value = ''
  }

  const resOf = (id: string) => results.find(r => r.candidate_id === id)
  const essayOf = (id: string) => essays.find(e => e.candidate_id === id)
  const hasEssayFor = (c: Candidate) => contest.has_essay && essayFor(contest, c.grade).enabled
  const essayDone = (e?: Essay) => !!e && (e.total != null || e.annulled)
  const rows = cands.filter(c => (!grade || c.grade === grade) && (() => {
    const r = resOf(c.id), ab = absent.has(c.id), e = essayOf(c.id)
    if (view === 'redacoes') {
      if (ab || !hasEssayFor(c)) return false
      if (filter === 'noessay') return !e
      if (filter === 'togradeessay') return !!e && !essayDone(e)
      if (filter === 'gradedessay') return essayDone(e)
      return true
    }
    if (view === 'presenca') return filter === 'all' || (filter === 'missing' && !r && !ab) || (filter === 'absent' && ab)
    if (ab) return false
    return filter === 'all' || (filter === 'missing' && !r) || (filter === 'review' && r?.status === 'review') || (filter === 'ok' && !!r && r.status !== 'review')
  })())
  const counts = { total: cands.length, read: results.filter(r => r.status !== 'review').length, review: results.filter(r => r.status === 'review').length, missing: cands.filter(c => !resOf(c.id) && !absent.has(c.id)).length, absent: absent.size }
  const withEssay = cands.filter(c => !absent.has(c.id)).filter(hasEssayFor)
  const setPresent = async (ids: string[], present: boolean) => {
    if (!ids.length) return
    const { error } = await db.from('contest_candidates').update({ present }).in('id', ids)
    if (error) { setLog([`Não foi possível salvar: ${error.message}`]); return }
    setAbsent(s => { const n = new Set(s); ids.forEach(i => present ? n.delete(i) : n.add(i)); return n }); setConfirmAbs(false); onChanged?.()
  }
  const eCounts = { total: withEssay.length, got: withEssay.filter(c => essayOf(c.id)).length, graded: withEssay.filter(c => essayDone(essayOf(c.id))).length }
  const hasExam = versions.length > 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {camOpen && <CorrecaoCamera read={img => readPage(img, true)} commit={commitPage} onClose={() => { setCamOpen(false); load() }} />}
      {!hasExam && <div style={{ ...card, background: '#FEF3C7', borderColor: '#FCD34D', color: '#92400E', fontWeight: 700, fontSize: 14 }}>O envio dos cartões só libera depois que você fecha a prova de pelo menos uma série. Vá em Preparar → Montar prova e clique em "Fechar prova e gerar versões". É nesse momento que o gabarito de cada versão é criado.</div>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {([['cards', 'Ler cartões'], ['presenca', 'Presença'], ['redacoes', 'Redações']] as [typeof view, string][]).map(([k, l]) => {
          const on = view === k
          return (
            <button key={k} type="button" role="tab" aria-selected={on} onClick={() => { setView(k); setFilter('all') }}
              style={{ display: 'flex', alignItems: 'center', gap: 6, border: on ? 'none' : '1px solid #E3E8F0', background: on ? 'var(--aion-grad)' : '#fff', color: on ? '#fff' : '#5B6B86', fontWeight: 800, fontSize: 12.5, padding: '8px 14px', borderRadius: 999, fontFamily: 'inherit', cursor: 'pointer', boxShadow: on ? '0 8px 18px -10px rgba(0,122,110,.8)' : 'none' }}>
              {l}{k === 'cards' && counts.review > 0 && <span style={{ background: on ? '#fff' : '#B45309', color: on ? BRAND.primary : '#fff', borderRadius: 99, padding: '1px 7px', fontSize: 12 }}>{counts.review}</span>}
            </button>
          )
        })}
      </div>
      <div style={{ fontSize: 13.5, color: BRAND.muted }}>{VIEW_HINT[view]}</div>

      {view === 'cards' && <>
      <div style={card}>
        <div style={{ fontWeight: 800, color: BRAND.ink }}>Ler cartões e redações</div>
        <div style={{ fontSize: 13, color: BRAND.muted, margin: '4px 0 12px' }}>Use a câmera (celular ou computador): passe a folha na frente e ela é lida e salva sozinha. Ou envie PDF/fotos (todas as páginas, em ordem qualquer). A leitura acontece neste aparelho; só o resultado é salvo.</div>
        <input ref={fileRef} type="file" accept="application/pdf,image/*" multiple hidden onChange={e => onFiles(e.target.files)} />
        {typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && <button style={{ ...btn(true), marginRight: 8 }} disabled={busy || !hasExam} onClick={() => setCamOpen(true)}><Camera size={15} /> Escanear com a câmera</button>}
        <button style={btn()} disabled={busy || !hasExam} onClick={() => fileRef.current?.click()}>{busy ? <Loader2 size={15} className="animate-spin" /> : <FileUp size={15} />} {busy ? `Lendo… ${progress}` : 'Enviar PDF ou fotos'}</button>
        {!hasExam && <span style={{ marginLeft: 10, fontSize: 13, color: '#92400E', fontWeight: 700 }}>Feche a prova primeiro.</span>}
        {log.length > 0 && (
          <div style={{ marginTop: 12, fontSize: 13.5 }}>
            <div style={{ fontWeight: 800, color: BRAND.ink }}>{log[0]}</div>
            {log.slice(1, 12).map((l, i) => <div key={i} style={{ color: '#B45309' }}>{l}</div>)}
            {log.length > 12 && <div style={{ color: BRAND.muted }}>… e mais {log.length - 12}</div>}
          </div>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 10 }}>
        {([['Cartões lidos', counts.read, BRAND.success], ['Para conferir', counts.review, '#B45309'], ['Sem cartão', counts.missing, BRAND.muted]] as const).map(([l, v, c]) => (
          <div key={l} style={card}><div style={{ fontSize: 12.5, fontWeight: 700, color: BRAND.muted }}>{l}</div><div style={{ fontSize: 26, fontWeight: 800, color: c }}>{v}</div></div>
        ))}
      </div>
      </>}

      {view === 'presenca' && <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 10 }}>
        {([['Inscritos', counts.total, BRAND.ink], ['Vieram', counts.total - counts.absent - counts.missing, BRAND.success], ['Sem cartão', counts.missing, BRAND.muted], ['Faltaram', counts.absent, '#B91C1C']] as const).map(([l, v, c]) => (
          <div key={l} style={card}><div style={{ fontSize: 12.5, fontWeight: 700, color: BRAND.muted }}>{l}</div><div style={{ fontSize: 26, fontWeight: 800, color: c }}>{v}</div></div>
        ))}
      </div>
      {counts.missing > 0 && (
        <div style={{ ...card, background: '#FFFBEB', borderColor: '#FCD34D', display: 'grid', gap: 8 }}>
          <div style={{ fontWeight: 800, color: BRAND.ink }}>{counts.missing} {counts.missing === 1 ? 'aluno sem cartão lido' : 'alunos sem cartão lido'}</div>
          <div style={{ fontSize: 13.5, color: '#92400E' }}>Se eles não vieram fazer a prova, marque como "faltou". Quem faltou sai do ranking, da conta de redações e das bolsas, e o pai vê "não compareceu". Dá para desfazer aluno por aluno.</div>
          {confirmAbs ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <b style={{ fontSize: 13.5, color: BRAND.ink }}>Marcar {counts.missing} como faltaram?</b>
              <button style={btn(true)} onClick={() => setPresent(cands.filter(c => !resOf(c.id) && !absent.has(c.id)).map(c => c.id), false)}>Sim, marcar</button>
              <button style={btn()} onClick={() => setConfirmAbs(false)}>Cancelar</button>
            </div>
          ) : <div><button style={btn(true)} onClick={() => setConfirmAbs(true)}>Marcar os {counts.missing} sem cartão como faltaram</button></div>}
        </div>
      )}

      </>}

      {view === 'redacoes' && <>
      {eCounts.total > 0 && (
        <div style={{ ...card, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontWeight: 800, color: BRAND.ink }}>Redações</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 8 }}>
            {([['Recebidas', `${eCounts.got} de ${eCounts.total}`, BRAND.ink], ['Faltam chegar', eCounts.total - eCounts.got, eCounts.total - eCounts.got ? '#B45309' : BRAND.success], ['Faltam corrigir', eCounts.got - eCounts.graded, eCounts.got - eCounts.graded ? '#B45309' : BRAND.success]] as const).map(([l, v, c]) => (
              <div key={l}><div style={{ fontSize: 12, fontWeight: 700, color: BRAND.muted }}>{l}</div><div style={{ fontSize: 20, fontWeight: 800, color: c }}>{v}</div></div>
            ))}
          </div>
          <div style={{ height: 8, borderRadius: 99, background: '#F1F5F9', overflow: 'hidden' }}><div style={{ width: `${(eCounts.graded / eCounts.total) * 100}%`, height: '100%', background: BRAND.success }} /></div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {(contest.grades.length ? contest.grades : GRADES).filter(g => essayFor(contest, g).enabled && cands.some(c => c.grade === g)).map(g => {
              const l = cands.filter(c => c.grade === g && !absent.has(c.id)), got = l.filter(c => essayOf(c.id)).length, gr = l.filter(c => essayDone(essayOf(c.id))).length
              return <div key={g} style={{ display: 'flex', gap: 8, fontSize: 13.5, flexWrap: 'wrap' }}><b style={{ minWidth: 92, color: BRAND.ink }}>{g}</b><span style={{ color: got === l.length ? '#047857' : '#B45309', fontWeight: 700 }}>{got} de {l.length} recebidas</span><span style={{ color: BRAND.muted }}>· {gr} corrigidas</span></div>
            })}
          </div>
          <div style={{ fontSize: 12.5, color: BRAND.muted }}>Só as séries com redação entram na conta. Toque em "Redação" no aluno para ver a folha escaneada.</div>
        </div>
      )}

      {eCounts.total === 0 && <div style={{ ...card, fontSize: 14, color: BRAND.muted }}>Nenhuma série tem redação neste concurso.</div>}
      {essayTeachers.length > 0 && (() => {
        const doneEs = essays.filter(e => essayDone(e) && !absent.has(e.candidate_id))
        const byTeacher = essayTeachers.map(t => ({ name: t.full_name, n: doneEs.filter(e => t.user_id && e.graded_by === t.user_id).length }))
        const other = doneEs.length - byTeacher.reduce((a, b) => a + b.n, 0)
        const toGrade = essays.filter(e => !essayDone(e) && !absent.has(e.candidate_id)).length
        return (
          <div style={{ ...card, display: 'grid', gap: 6 }}>
            <div style={{ fontWeight: 800, color: BRAND.ink }}>Correção por professor</div>
            {byTeacher.map(t => <div key={t.name} style={{ display: 'flex', gap: 8, fontSize: 14, alignItems: 'baseline' }}><b style={{ flex: 1, minWidth: 0, color: BRAND.ink }}>{t.name}</b><span style={{ fontWeight: 800, color: t.n ? '#047857' : BRAND.muted }}>{t.n} {t.n === 1 ? 'corrigida' : 'corrigidas'}</span></div>)}
            {other > 0 && <div style={{ display: 'flex', gap: 8, fontSize: 14, alignItems: 'baseline' }}><span style={{ flex: 1, color: BRAND.muted }}>Corrigidas pela coordenação ou sem registro</span><span style={{ fontWeight: 800, color: BRAND.muted }}>{other}</span></div>}
            <div style={{ fontSize: 12.5, color: BRAND.muted }}>{toGrade} {toGrade === 1 ? 'redação aguardando correção' : 'redações aguardando correção'}. Qualquer professor designado pega a próxima da fila.</div>
          </div>
        )
      })()}
      {essayTeachers.length === 0 && eCounts.total > 0 && <div style={{ background: '#FEF3C7', color: '#92400E', borderRadius: 12, padding: '10px 14px', fontSize: 13.5 }}>Nenhum professor designado para corrigir redação. Vá em Questões → Professores e cotas → Redação.</div>}
      </>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {(view === 'cards' ? [['all', 'Todos'], ['review', 'Para conferir'], ['ok', 'Corrigidos'], ['missing', 'Sem cartão']]
          : view === 'presenca' ? [['all', 'Todos'], ['missing', 'Sem cartão'], ['absent', 'Faltaram']]
          : [['all', 'Todos'], ['noessay', 'Sem redação'], ['togradeessay', 'A corrigir'], ['gradedessay', 'Corrigidas']]).map(([k, l]) => (
          <button key={k} onClick={() => setFilter(k as typeof filter)} style={{ padding: '6px 12px', borderRadius: 99, fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit', border: `1px solid ${filter === k ? BRAND.primary : BRAND.line}`, background: filter === k ? BRAND.soft : '#fff', color: filter === k ? BRAND.primaryDark : BRAND.muted }}>{l}</button>
        ))}
        <select value={grade} onChange={e => setGrade(e.target.value)} style={{ border: `1px solid ${BRAND.line}`, borderRadius: 10, padding: '6px 10px', fontSize: 13, fontFamily: 'inherit' }}>
          <option value="">Todas as séries</option>{(contest.grades.length ? contest.grades : GRADES).map(g => <option key={g}>{g}</option>)}
        </select>
      </div>

      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        {rows.length === 0 && <div style={{ padding: 16, fontSize: 14, color: BRAND.muted }}>Nada nesta lista.</div>}
        {rows.map((c, i) => {
          const r = resOf(c.id), e = essayOf(c.id)
          return (
            <div key={c.id} style={{ display: 'flex', gap: 10, padding: '10px 14px', alignItems: 'center', borderTop: i ? `1px solid ${BRAND.line}` : 0, flexWrap: 'wrap' }}>
              <div style={{ width: 48, fontWeight: 800, color: BRAND.primaryDark }}>{c.number}</div>
              <div style={{ flex: 1, minWidth: 160 }}><div style={{ fontWeight: 700, color: BRAND.ink, fontSize: 14.5 }}>{candName(c)}</div><div style={{ fontSize: 12.5, color: BRAND.muted }}>{c.grade}</div></div>
              {view === 'cards' && (r ? (
                <>
                  <div style={{ fontWeight: 800, color: BRAND.ink, minWidth: 64 }}>{r.score}/{r.total}</div>
                  {r.status === 'review' ? <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 12, fontWeight: 700, color: '#B45309', background: '#FEF3C7', padding: '3px 9px', borderRadius: 99 }}><AlertTriangle size={13} /> Conferir ({r.flags.length})</span>
                    : <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 12, fontWeight: 700, color: '#047857', background: '#D1FAE5', padding: '3px 9px', borderRadius: 99 }}><CheckCircle2 size={13} /> {r.status === 'manual' ? 'Digitado' : 'Corrigido'}</span>}
                  <button style={{ ...btn(), padding: '6px 10px', fontSize: 12.5 }} onClick={() => setEditing(c)}>{r.status === 'review' ? 'Conferir' : 'Ver / corrigir'}</button>
                </>
              ) : <button style={{ ...btn(), padding: '6px 10px', fontSize: 12.5 }} onClick={() => setEditing(c)}><Keyboard size={14} /> Digitar respostas</button>)}
              {view === 'presenca' && (
                <>
                  {absent.has(c.id) ? <span style={{ fontSize: 12, fontWeight: 800, color: '#B91C1C', background: '#FEE2E2', padding: '4px 10px', borderRadius: 99 }}>Faltou</span>
                    : r ? <span style={{ fontSize: 12, fontWeight: 800, color: '#047857', background: '#D1FAE5', padding: '4px 10px', borderRadius: 99 }}>Veio</span>
                    : <span style={{ fontSize: 12, fontWeight: 800, color: '#64748B', background: '#F1F5F9', padding: '4px 10px', borderRadius: 99 }}>Sem cartão</span>}
                  {absent.has(c.id) ? <button style={{ ...btn(), padding: '6px 10px', fontSize: 12.5 }} onClick={() => setPresent([c.id], true)}>Desfazer</button>
                    : !r && <button style={{ ...btn(), padding: '6px 10px', fontSize: 12.5, color: '#B91C1C' }} onClick={() => setPresent([c.id], false)}>Marcar que faltou</button>}
                </>
              )}
              {view === 'redacoes' && (() => {
                const st = !e ? { t: 'Redação não recebida', fg: '#B91C1C', bg: '#FEE2E2' } : e.annulled ? { t: 'Redação zerada', fg: '#475569', bg: '#E2E8F0' } : e.total != null ? { t: `Redação ${e.total}/${e.max_total}`, fg: '#047857', bg: '#D1FAE5' } : { t: 'Falta corrigir', fg: '#B45309', bg: '#FEF3C7' }
                return <button disabled={!e} onClick={() => setViewEssay(c)} style={{ display: 'inline-flex', gap: 5, alignItems: 'center', fontSize: 12, fontWeight: 700, color: st.fg, background: st.bg, padding: '5px 10px', borderRadius: 99, border: 0, fontFamily: 'inherit', cursor: e ? 'pointer' : 'default' }}><FileText size={13} /> {st.t}{e ? ' · ver folha' : ''}</button>
              })()}
            </div>
          )
        })}
      </div>

      {viewEssay && <EssayView cand={viewEssay} essay={essayOf(viewEssay.id)!} onClose={() => setViewEssay(null)} />}

      {editing && (
        <Conference
          cand={editing} contest={contest} result={resOf(editing.id) ?? null}
          version={resOf(editing.id)?.version ?? versionFor(editing.number, contest.versions_count)}
          exam={keyOf(editing, resOf(editing.id)?.version ?? versionFor(editing.number, contest.versions_count))}
          subjects={subjects} questions={questions} subjectOf={subjectsOf.get(`${editing.grade}|${resOf(editing.id)?.version ?? versionFor(editing.number, contest.versions_count)}`) ?? []}
          onClose={() => setEditing(null)}
          onSave={async (answers, version, pending) => { const r = resOf(editing.id); const ok = await save(editing, version, answers, pending, pending.length ? 'review' : r && r.source === 'scan' ? 'ok' : 'manual', r?.source ?? 'manual', r?.scan_path ?? null); if (ok) { setEditing(null); load() } return !!ok }}
        />
      )}
    </div>
  )
}

function Conference({ cand, contest, result, version, exam, subjects, questions, subjectOf, onClose, onSave }: {
  cand: Candidate; contest: Contest; result: Result | null; version: string; exam?: ExamVersionRow; subjects: Subject[]; questions: Question[]; subjectOf: string[]; onClose: () => void; onSave: (a: (string | null)[], v: string, pending: Flag[]) => Promise<boolean>
}) {
  const n = exam?.items.length ?? 0
  const [answers, setAnswers] = useState<(string | null)[]>(() => Array.from({ length: n }, (_, i) => result?.answers?.[i] ?? null))
  const [img, setImg] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const flagged = new Map((result?.flags ?? []).map(f => [f.q, f.kind]))
  const flagList = result?.flags ?? []
  const [decided, setDecided] = useState<Set<number>>(new Set()) // questões marcadas que eu já resolvi (letra escolhida ou anulada)
  const pending = flagList.filter(f => !decided.has(f.q))
  const [viewQ, setViewQ] = useState<number | null>(null) // questão aberta para leitura
  const pick = (i: number, L: string | null) => { setAnswers(cur => cur.map((x, j) => j === i ? L : x)); if (flagged.has(i)) setDecided(d => new Set(d).add(i)) }
  useEffect(() => {
    let alive = true
    if (result?.scan_path) db.storage.from('contest-scans').createSignedUrl(result.scan_path, 3600).then(({ data }: any) => { if (alive) setImg(data?.signedUrl ?? null) })
    return () => { alive = false }
  }, [result?.scan_path])
  if (!exam) return null
  const g = gradeAnswers(answers, exam.answer_key, subjectOf)
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.5)', zIndex: 80, overflowY: 'auto', padding: '20px 10px' }}>
      <div style={{ background: '#fff', borderRadius: 18, maxWidth: 860, margin: '0 auto', padding: 18 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div><div style={{ fontWeight: 800, fontSize: 17, color: BRAND.ink }}>{candName(cand)}</div><div style={{ fontSize: 13, color: BRAND.muted }}>Inscrição {cand.number} · {cand.grade} · versão {version}</div></div>
          <div style={{ fontSize: 22, fontWeight: 800, color: BRAND.primaryDark }}>{g.score}/{g.total}</div>
        </div>
        {img && <img src={img} alt="Cartão escaneado" style={{ width: '100%', maxHeight: 420, objectFit: 'contain', objectPosition: 'top', border: `1px solid ${BRAND.line}`, borderRadius: 10, marginTop: 12, background: '#f8fafc' }} />}
        {flagList.length > 0 && (
          <div style={{ marginTop: 12, border: '1px solid #FCD34D', background: '#FFFBEB', borderRadius: 14, padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontWeight: 800, color: '#92400E' }}>{pending.length ? `${pending.length} ${pending.length === 1 ? 'questão para decidir' : 'questões para decidir'}` : 'Tudo decidido'}</div>
            <div style={{ fontSize: 12.5, color: '#92400E' }}>Escolha a letra, ou anule a questão (fica em branco, sem ponto). O que você não decidir fica pendente para a coordenação resolver depois.</div>
            {flagList.map(f => {
              const done = decided.has(f.q), cur = answers[f.q]
              return (
                <div key={f.q} style={{ background: '#fff', borderRadius: 12, padding: 10, border: `1px solid ${done ? '#A7F3D0' : '#FDE68A'}`, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <b style={{ color: BRAND.ink }}>Questão {f.q + 1}</b>
                    <span style={{ fontSize: 12.5, fontWeight: 700, color: '#B45309' }}>{f.kind === 'double' ? 'o aluno marcou mais de uma alternativa' : 'marca fraca, o sistema não teve certeza'}</span>
                    <span style={{ flex: 1 }} />
                    <button onClick={() => setViewQ(f.q)} style={{ ...btn(), padding: '5px 10px', fontSize: 12.5 }}><Eye size={14} /> Ver questão</button>
                    <span style={{ fontSize: 12, fontWeight: 800, color: done ? '#047857' : '#B45309' }}>{done ? (cur ? `Decidida: ${cur}` : 'Anulada (em branco)') : 'Falta decidir'}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {LETTERS.slice(0, contest.alternatives_count).map(L => (
                      <button key={L} onClick={() => pick(f.q, L)} style={{ width: 40, height: 40, borderRadius: 99, cursor: 'pointer', fontFamily: 'inherit', fontWeight: 800, fontSize: 14, border: `1px solid ${done && cur === L ? BRAND.primary : BRAND.line}`, background: done && cur === L ? BRAND.primary : '#fff', color: done && cur === L ? '#fff' : BRAND.ink }}>{L}</button>
                    ))}
                    <button onClick={() => pick(f.q, null)} style={{ ...btn(), padding: '8px 12px', fontSize: 13, border: `1px solid ${done && !cur ? '#B91C1C' : BRAND.line}`, color: '#B91C1C' }}>Anular</button>
                    {done && <button onClick={() => { setDecided(d => { const n = new Set(d); n.delete(f.q); return n }); setAnswers(c => c.map((x, j) => j === f.q ? (result?.answers?.[f.q] ?? null) : x)) }} style={{ ...btn(), padding: '8px 12px', fontSize: 13 }}>Desfazer</button>}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        <div style={{ fontSize: 12.5, color: BRAND.muted, margin: '12px 0 6px' }}>Toque na letra certa de cada questão. Em amarelo, as que o sistema não teve certeza.</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(210px,1fr))', gap: 6 }}>
          {answers.map((a, i) => {
            const fl = flagged.get(i); const sid = subjectOf[i]
            return (
              <div key={i} title={subjects.find(s => s.id === sid)?.name} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px', borderRadius: 8, background: fl ? '#FEF3C7' : 'transparent' }}>
                <div style={{ width: 26, fontSize: 12.5, fontWeight: 800, color: BRAND.muted, textAlign: 'right' }}>{i + 1}</div>
                {LETTERS.slice(0, contest.alternatives_count).map(L => (
                  <button key={L} onClick={() => pick(i, a === L && !fl ? null : L)} style={{ width: 30, height: 30, borderRadius: 99, cursor: 'pointer', fontFamily: 'inherit', fontWeight: 800, fontSize: 12.5, border: `1px solid ${a === L ? BRAND.primary : BRAND.line}`, background: a === L ? BRAND.primary : '#fff', color: a === L ? '#fff' : BRAND.ink }}>{L}</button>
                ))}
                {fl && <span style={{ fontSize: 11, color: '#B45309', fontWeight: 700 }}>{fl === 'double' ? 'duas' : 'fraca'}</span>}
                <button onClick={() => setViewQ(i)} aria-label={`Ver questão ${i + 1}`} style={{ border: 0, background: 'transparent', cursor: 'pointer', color: BRAND.muted, padding: 4, display: 'inline-flex' }}><Eye size={16} /></button>
              </div>
            )
          })}
        </div>
        {viewQ != null && (() => {
          const it = exam.items[viewQ]; const q = questions.find(x => x.id === it?.question_id)
          const right = exam.answer_key[viewQ]
          return (
            <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.55)', zIndex: 90, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }} onClick={() => setViewQ(null)}>
              <div onClick={e => e.stopPropagation()} style={{ background: '#fff', borderRadius: '18px 18px 0 0', width: '100%', maxWidth: 720, maxHeight: '86vh', overflowY: 'auto', padding: 16, boxSizing: 'border-box' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                  <b style={{ flex: 1, color: BRAND.ink, fontSize: 16 }}>Questão {viewQ + 1} <span style={{ color: BRAND.muted, fontWeight: 600, fontSize: 13 }}>· {subjects.find(x => x.id === subjectOf[viewQ])?.name ?? ''}</span></b>
                  <button style={btn(true)} onClick={() => setViewQ(null)}>Fechar</button>
                </div>
                {!q ? <div style={{ color: BRAND.muted }}>Não encontrei o texto desta questão.</div> : (
                  <>
                    <div style={{ whiteSpace: 'pre-wrap', fontSize: 15, color: BRAND.ink, lineHeight: 1.5 }}>{q.statement}</div>
                    {q.statement_images?.length > 0 && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>{q.statement_images.map(pth => <ContestImg key={pth} path={pth} />)}</div>}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 12 }}>
                      {it.alt_order.map((orig, pos) => {
                        const L = LETTERS[pos], isRight = L === right, mine = answers[viewQ] === L
                        return (
                          <div key={pos} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '8px 10px', borderRadius: 10, border: `1px solid ${isRight ? '#6EE7B7' : BRAND.line}`, background: isRight ? '#ECFDF5' : '#fff' }}>
                            <b style={{ width: 22, color: isRight ? '#047857' : BRAND.ink }}>{L}</b>
                            <span style={{ flex: 1, fontSize: 14.5, color: BRAND.ink }}>{q.alternatives[orig]?.text}</span>
                            {isRight && <span style={{ fontSize: 12, fontWeight: 800, color: '#047857' }}>Gabarito</span>}
                            {mine && <span style={{ fontSize: 12, fontWeight: 800, color: BRAND.primaryDark }}>Marcada</span>}
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}
              </div>
            </div>
          )
        })()}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 16 }}>
          <button style={btn()} onClick={onClose}>Cancelar</button>
          <button style={btn(true)} disabled={saving} onClick={async () => { setSaving(true); await onSave(answers, version, pending); setSaving(false) }}>{saving && <Loader2 size={15} className="animate-spin" />} {pending.length ? `Salvar e deixar ${pending.length} para a coordenação` : 'Confirmar e salvar'}</button>
        </div>
      </div>
    </div>
  )
}


// Folha de redação escaneada de um aluno, para a coordenação conferir (o professor corrige às cegas, em outra tela).
function EssayView({ cand, essay, onClose }: { cand: Candidate; essay: Essay; onClose: () => void }) {
  const [img, setImg] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  useEffect(() => {
    let alive = true
    if (essay.scan_path) db.storage.from('contest-scans').createSignedUrl(essay.scan_path, 3600).then(({ data }: any) => { if (alive) setImg(data?.signedUrl ?? null) })
    return () => { alive = false }
  }, [essay.scan_path])
  const done = essay.total != null || essay.annulled
  return (
    <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 0, background: '#fff', zIndex: 80, display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 8, borderBottom: `1px solid ${BRAND.line}` }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 800, color: BRAND.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Redação de {candName(cand)}</div>
          <div style={{ fontSize: 12.5, color: BRAND.muted }}>Inscrição {cand.number} · {cand.grade} · {essay.annulled ? 'zerada' : done ? `nota ${essay.total}/${essay.max_total}` : 'ainda não corrigida'}</div>
        </div>
        <button style={btn()} onClick={() => setZoom(z => Math.max(.6, z - .25))} aria-label="Diminuir">−</button>
        <button style={btn()} onClick={() => setZoom(z => Math.min(3, z + .25))} aria-label="Aumentar">+</button>
        <button style={btn(true)} onClick={onClose}>Fechar</button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', background: '#E5E7EB', textAlign: 'center' }}>
        {img ? <img src={img} alt="Folha de redação" style={{ width: `${zoom * 100}%`, maxWidth: 'none' }} /> : <div style={{ padding: 40 }}><Loader2 className="animate-spin" /></div>}
      </div>
      {essay.note && <div style={{ padding: 12, borderTop: `1px solid ${BRAND.line}`, fontSize: 13.5, color: BRAND.ink }}><b>Observação do professor:</b> {essay.note}</div>}
    </div>
  )
}
