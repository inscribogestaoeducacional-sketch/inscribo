// Aba "Resultados": quantas bolsas de cada faixa, por série ou por segmento, e distribuição pelo ranking.
import { useMemo, useState } from 'react'
import { BRAND } from '../../lib/brand'
import { db, candName, defaultSegments, GRADES, isAbsent, type Candidate, type Contest, type Decision, type ScholarshipPlan } from '../../lib/concurso'

type Row = { c: Candidate; final: number | null; obj: number | null; dec?: Decision }
const card: React.CSSProperties = { background: '#fff', border: `1px solid ${BRAND.line}`, borderRadius: 16, padding: 16 }
const field: React.CSSProperties = { border: `1px solid ${BRAND.line}`, borderRadius: 10, padding: '9px 11px', fontSize: 14, fontFamily: 'inherit', color: BRAND.ink, background: '#fff', boxSizing: 'border-box' }
const btn = (primary = false): React.CSSProperties => ({
  display: 'inline-flex', gap: 6, alignItems: 'center', justifyContent: 'center', padding: '10px 14px', borderRadius: 12, fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', fontSize: 14,
  border: primary ? 0 : `1px solid ${BRAND.line}`, background: primary ? `linear-gradient(135deg, ${BRAND.primary}, ${BRAND.primaryDark})` : '#fff', color: primary ? '#fff' : BRAND.ink,
})

export default function PlanoBolsas({ contest, rows, onChanged, flash, reload }: { contest: Contest; rows: Row[]; onChanged: () => void; flash: (m: string) => void; reload: () => void }) {
  const grades = contest.grades.length ? contest.grades : GRADES
  const tiers = useMemo(() => [...contest.scholarship_tiers].sort((a, b) => b.percent - a.percent), [contest.scholarship_tiers])
  const saved = contest.scholarship_plan
  const [mode, setMode] = useState<'grade' | 'group'>(saved?.mode ?? 'grade')
  const [groups, setGroups] = useState(saved?.groups?.length ? saved.groups : defaultSegments(grades))
  const [counts, setCounts] = useState<ScholarshipPlan['counts']>(saved?.counts ?? {})
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const [newSeg, setNewSeg] = useState('')

  const units = mode === 'grade' ? grades.map(g => ({ id: g, name: g, grades: [g] })) : groups.filter(g => g.grades.length).map(g => ({ ...g }))
  const key = (id: string) => `${mode}:${id}`
  const setCount = (id: string, label: string, v: number) => setCounts(c => ({ ...c, [key(id)]: { ...(c[key(id)] ?? {}), [label]: Math.max(0, v) } }))
  const countOf = (id: string, label: string) => counts[key(id)]?.[label] ?? 0

  // Quem disputa: fez a prova e tem nota, em qualquer série do grupo. Ordem: nota final, depois objetiva, depois número.
  const plan = units.map(u => {
    const pool = rows.filter(r => u.grades.includes(r.c.grade) && r.final != null && !isAbsent(r.c)).sort((a, b) => (b.final! - a.final!) || (b.obj ?? 0) - (a.obj ?? 0) || a.c.number - b.c.number)
    const slots: { label: string; percent: number }[] = []
    tiers.forEach(t => { for (let k = 0; k < countOf(u.id, t.label); k++) slots.push(t) })
    const given = pool.slice(0, slots.length).map((r, i) => ({ r, t: slots[i] }))
    const ties: Row[] = []
    pool.forEach((r, i) => { if (i < slots.length + 1 && i > 0 && pool[i - 1].final === r.final && (i === slots.length || slots[i].percent !== slots[i - 1].percent)) { if (!ties.includes(pool[i - 1])) ties.push(pool[i - 1]); ties.push(r) } })
    return { u, pool, slots, given, ties }
  })
  const totalSlots = plan.reduce((s, p) => s + p.slots.length, 0)

  const save = async () => {
    const { error } = await db.from('contests').update({ scholarship_plan: { mode, groups, counts } }).eq('id', contest.id)
    if (error) { flash('Erro: ' + error.message); return false }
    onChanged(); return true
  }
  const apply = async () => {
    setBusy(true)
    if (!(await save())) return setBusy(false)
    const at = new Date().toISOString(), base = { institution_id: contest.institution_id, contest_id: contest.id, decided_at: at }
    const up: any[] = []
    plan.forEach(p => {
      const got = new Map(p.given.map(g => [g.r.c.id, g.t.percent]))
      p.pool.forEach(r => {
        if (got.has(r.c.id)) up.push({ ...base, candidate_id: r.c.id, status: 'granted', scholarship_pct: got.get(r.c.id) })
        else if (r.dec?.status === 'granted') up.push({ ...base, candidate_id: r.c.id, status: 'pending', scholarship_pct: null })
      })
    })
    const { error } = up.length ? await db.from('contest_decisions').upsert(up, { onConflict: 'contest_id,candidate_id' }) : { error: null }
    setBusy(false)
    if (error) return flash('Erro: ' + error.message)
    flash(`${plan.reduce((s, p) => s + p.given.length, 0)} bolsas gravadas pelo ranking. Você ainda pode ajustar aluno por aluno.`)
    setPreview(false); reload()
  }

  const moveGrade = (g: string, to: string) => setGroups(gs => gs.map(s => ({ ...s, grades: s.id === to ? [...s.grades.filter(x => x !== g), g] : s.grades.filter(x => x !== g) })))
  const segOf = (g: string) => groups.find(s => s.grades.includes(g))?.id ?? ''

  return (
    <div style={{ ...card, display: 'grid', gap: 14 }}>
      <div>
        <div style={{ fontWeight: 800, fontSize: 16, color: BRAND.ink }}>Quantas bolsas</div>
        <div style={{ fontSize: 13, color: BRAND.muted }}>Defina quantas bolsas de cada faixa cada turma ou segmento tem. Quem faltou não entra.</div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {([['grade', 'Por série'], ['group', 'Por segmento']] as const).map(([k, l]) => (
          <button key={k} onClick={() => { setMode(k); setPreview(false) }} aria-pressed={mode === k} style={{ ...btn(mode === k), padding: '8px 14px' }}>{l}</button>
        ))}
      </div>
      <div style={{ fontSize: 13, color: BRAND.muted }}>{mode === 'grade' ? 'Cada série tem o seu ranking e as suas bolsas.' : 'Séries do mesmo segmento disputam juntas, num ranking só.'}</div>

      {mode === 'group' && (
        <div style={{ border: `1px solid ${BRAND.line}`, borderRadius: 12, padding: 12, display: 'grid', gap: 10 }}>
          <div style={{ fontWeight: 800, fontSize: 14, color: BRAND.ink }}>Séries de cada segmento</div>
          {groups.map(s => (
            <input key={s.id} aria-label="Nome do segmento" style={{ ...field, fontWeight: 700 }} value={s.name} onChange={e => setGroups(gs => gs.map(x => x.id === s.id ? { ...x, name: e.target.value } : x))} />
          ))}
          <div style={{ display: 'flex', gap: 8 }}>
            <input style={{ ...field, flex: 1, minWidth: 0 }} placeholder="Novo segmento (ex.: Anos iniciais)" value={newSeg} onChange={e => setNewSeg(e.target.value)} />
            <button style={btn()} disabled={!newSeg.trim()} onClick={() => { setGroups(gs => [...gs, { id: 'seg' + Date.now(), name: newSeg.trim(), grades: [] }]); setNewSeg('') }}>Adicionar</button>
          </div>
          <div style={{ display: 'grid', gap: 6 }}>
            {grades.map(g => (
              <label key={g} style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 14 }}>
                <b style={{ width: 96, color: BRAND.ink }}>{g}</b>
                <select style={{ ...field, flex: 1, minWidth: 0, padding: '7px 9px' }} value={segOf(g)} onChange={e => moveGrade(g, e.target.value)}>
                  <option value="">Sem segmento</option>{groups.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
            ))}
          </div>
          {grades.some(g => !segOf(g)) && <div style={{ fontSize: 12.5, color: '#B45309' }}>Séries sem segmento não recebem bolsa nesta distribuição.</div>}
        </div>
      )}

      <div style={{ display: 'grid', gap: 10 }}>
        {plan.map(p => (
          <div key={p.u.id} style={{ border: `1px solid ${p.slots.length > p.pool.length ? '#FCD34D' : BRAND.line}`, borderRadius: 12, padding: 12, display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <b style={{ color: BRAND.ink, fontSize: 15 }}>{p.u.name}</b>
              <span style={{ fontSize: 12.5, color: BRAND.muted }}>{p.pool.length} {p.pool.length === 1 ? 'aluno com nota' : 'alunos com nota'}{mode === 'group' && p.u.grades.length > 1 ? ` · ${p.u.grades.join(', ')}` : ''}</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(96px,1fr))', gap: 8 }}>
              {tiers.map(t => (
                <label key={t.label} style={{ display: 'grid', gap: 3, fontSize: 12.5, fontWeight: 700, color: BRAND.muted }}>Bolsa {t.label}
                  <input type="number" inputMode="numeric" min={0} style={{ ...field, width: '100%', minWidth: 0 }} value={countOf(p.u.id, t.label) || ''} placeholder="0" onChange={e => setCount(p.u.id, t.label, Number(e.target.value) || 0)} />
                </label>
              ))}
            </div>
            <div style={{ fontSize: 13, fontWeight: 700, color: p.slots.length > p.pool.length ? '#B45309' : BRAND.ink }}>Total: {p.slots.length} {p.slots.length === 1 ? 'bolsa' : 'bolsas'}{p.slots.length > p.pool.length ? ` (só ${p.pool.length} alunos com nota)` : ''}</div>
          </div>
        ))}
        {plan.length === 0 && <div style={{ fontSize: 14, color: BRAND.muted }}>Escolha em qual segmento fica cada série.</div>}
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button style={btn()} onClick={async () => { if (await save()) flash('Quantidades salvas.') }}>Salvar quantidades</button>
        <button style={btn(true)} disabled={totalSlots === 0} onClick={() => setPreview(p => !p)}>{preview ? 'Esconder prévia' : `Ver prévia (${totalSlots})`}</button>
      </div>

      {preview && (
        <div style={{ display: 'grid', gap: 12 }}>
          {plan.filter(p => p.slots.length).map(p => (
            <div key={p.u.id} style={{ border: `1px solid ${BRAND.line}`, borderRadius: 12, overflow: 'hidden' }}>
              <div style={{ padding: '9px 12px', background: '#F8FAFC', fontWeight: 800, color: BRAND.ink, fontSize: 14 }}>{p.u.name}</div>
              {p.given.map(({ r, t }, i) => (
                <div key={r.c.id} style={{ display: 'flex', gap: 10, padding: '8px 12px', alignItems: 'center', borderTop: `1px solid ${BRAND.line}`, fontSize: 14 }}>
                  <b style={{ width: 30, color: BRAND.primaryDark }}>{i + 1}º</b>
                  <span style={{ flex: 1, minWidth: 0 }}>{candName(r.c)}<span style={{ display: 'block', fontSize: 12, color: BRAND.muted }}>{r.c.grade}</span></span>
                  <span style={{ fontWeight: 700 }}>{r.final}</span>
                  <span style={{ background: '#D1FAE5', color: '#047857', borderRadius: 99, padding: '2px 9px', fontSize: 12.5, fontWeight: 800 }}>{t.label}</span>
                </div>
              ))}
              {p.ties.length > 0 && <div style={{ padding: '9px 12px', borderTop: `1px solid ${BRAND.line}`, background: '#FFFBEB', fontSize: 13, color: '#92400E' }}><b>Empate na nota:</b> {p.ties.map(r => `${candName(r.c)} (${r.final})`).join(', ')}. Confira antes de gravar e ajuste na lista abaixo se precisar.</div>}
            </div>
          ))}
          <div style={{ fontSize: 12.5, color: BRAND.muted }}>Ao gravar, as bolsas deste plano substituem as já dadas pelo ranking nesses grupos. Quem ficou de fora volta para "sem decisão", menos quem está em lista de espera ou sem bolsa. Os pais só veem quando você libera a etapa 3.</div>
          <div><button style={btn(true)} disabled={busy} onClick={apply}>{busy ? 'Gravando…' : 'Gravar bolsas'}</button></div>
        </div>
      )}
    </div>
  )
}
