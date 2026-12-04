// Critérios de desempate e tamanho da lista de espera, configuráveis por concurso (cada escola tem o seu edital).
import { useState } from 'react'
import { BRAND } from '../../lib/brand'
import { db, tieLabel, type Contest, type Subject, type TieRule } from '../../lib/concurso'

const card: React.CSSProperties = { background: '#fff', border: `1px solid ${BRAND.line}`, borderRadius: 16, padding: 16 }
const mini: React.CSSProperties = { border: `1px solid ${BRAND.line}`, background: '#fff', borderRadius: 8, width: 34, height: 34, fontSize: 15, fontWeight: 800, cursor: 'pointer', color: BRAND.ink, fontFamily: 'inherit' }

export default function CriteriosDesempate({ contest, subjects, rules, waitlistSize, onChanged, flash }: { contest: Contest; subjects: Subject[]; rules: TieRule[]; waitlistSize: number; onChanged: () => void; flash: (m: string) => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const save = async (next: { tiebreak?: TieRule[]; waitlist_size?: number }) => {
    setBusy(true)
    const { error } = await db.from('contests').update({ result_rules: { ...(contest.result_rules ?? {}), tiebreak: rules, waitlist_size: waitlistSize, ...next } }).eq('id', contest.id)
    setBusy(false)
    if (error) flash('Erro: ' + error.message); else onChanged()
  }
  const move = (i: number, d: number) => { const n = [...rules]; const j = i + d; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; save({ tiebreak: n }) }
  const toggle = (i: number) => save({ tiebreak: rules.map((r, k) => k === i ? { ...r, on: !r.on } : r) })
  const active = rules.filter(r => r.on)
  return (
    <div style={card}>
      <button onClick={() => setOpen(o => !o)} aria-expanded={open} style={{ all: 'unset', cursor: 'pointer', display: 'flex', width: '100%', alignItems: 'center', gap: 10 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 800, color: BRAND.ink }}>Desempate e lista de espera</div>
          <div style={{ fontSize: 13, color: BRAND.muted }}>{active.length ? `Empate na nota final: ${active.map(r => tieLabel(r.key, subjects)).join(', depois ')}.` : 'Sem critério de desempate: empatados dividem a colocação.'} Lista de espera: {waitlistSize} por ranking.</div>
        </div>
        <span style={{ fontWeight: 800, color: BRAND.primaryDark, fontSize: 13 }}>{open ? 'Fechar' : 'Editar'}</span>
      </button>
      {open && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 13, color: BRAND.muted, marginBottom: 8 }}>Quando dois alunos têm a mesma nota final, vale o primeiro critério ligado em que eles diferem. Use as setas para mudar a ordem do edital.</div>
          {rules.map((r, i) => (
            <div key={r.key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderTop: i ? `1px solid ${BRAND.line}` : 0, opacity: r.on ? 1 : .6 }}>
              <input type="checkbox" checked={r.on} disabled={busy} onChange={() => toggle(i)} style={{ width: 22, height: 22, accentColor: BRAND.primary, flex: 'none' }} aria-label={`Usar ${tieLabel(r.key, subjects)}`} />
              <div style={{ flex: 1, minWidth: 0, fontWeight: 700, color: BRAND.ink, fontSize: 14.5 }}>{tieLabel(r.key, subjects)}<span style={{ display: 'block', fontSize: 12.5, fontWeight: 500, color: BRAND.muted }}>{r.key === 'essay' ? 'Só vale entre alunos que têm redação' : r.key === 'age' ? 'Quem nasceu depois (mais novo) fica na frente' : 'Mais acertos fica na frente'}</span></div>
              <button style={mini} disabled={busy || i === 0} onClick={() => move(i, -1)} aria-label="Subir">↑</button>
              <button style={mini} disabled={busy || i === rules.length - 1} onClick={() => move(i, 1)} aria-label="Descer">↓</button>
            </div>
          ))}
          <label style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 10, paddingTop: 10, borderTop: `1px solid ${BRAND.line}`, fontWeight: 700, color: BRAND.ink, fontSize: 14.5 }}>
            <span style={{ flex: 1 }}>Alunos na lista de espera, por ranking</span>
            <input type="number" min={0} max={50} defaultValue={waitlistSize} disabled={busy} onBlur={e => { const v = Math.max(0, Math.min(50, Number(e.target.value) || 0)); if (v !== waitlistSize) save({ waitlist_size: v }) }} style={{ width: 70, border: `1px solid ${BRAND.line}`, borderRadius: 10, padding: '8px 10px', fontSize: 15, fontFamily: 'inherit' }} />
          </label>
        </div>
      )}
    </div>
  )
}
