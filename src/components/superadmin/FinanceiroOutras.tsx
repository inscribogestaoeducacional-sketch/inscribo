// Inadimplência e Nota Fiscal das demais empresas (Business, FIES, QSL...). A Edu continua com as telas próprias de escolas.
import { useEffect, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { EDU_COMPANY_ID, brl, fmtDate, todayISO, inp, lbl } from './financeiroShared'

type Row = {
  id: string; type: string; amount: number; description: string; entry_date: string; due_date: string | null
  status: string; company_id: string; nf_status: string | null; nf_number: string | null; nf_issued_at: string | null; nf_url: string | null
}
type Comp = { id: string; name: string; color?: string | null }

export const NF_ALERT_DAYS_OUTRAS = 5
const daysBetween = (a: string, b: string) => Math.max(0, Math.round((new Date(b + 'T12:00:00').getTime() - new Date(a + 'T12:00:00').getTime()) / 86400000))

// Contagens para as marcas vermelhas das abas.
export async function loadOutrasCounts() {
  const today = todayISO()
  const [od, nf] = await Promise.all([
    supabase.from('financial_entries').select('id', { count: 'exact', head: true })
      .eq('type', 'entrada').eq('status', 'pendente').neq('company_id', EDU_COMPANY_ID).lt('due_date', today),
    supabase.from('financial_entries').select('entry_date').eq('nf_status', 'pendente').neq('company_id', EDU_COMPANY_ID),
  ])
  const pend = (nf.data || []) as { entry_date: string }[]
  return { overdue: od.count || 0, nfPending: pend.length, nfLate: pend.filter(r => daysBetween(r.entry_date, today) >= NF_ALERT_DAYS_OUTRAS).length }
}

function useCompanies() {
  const [list, setList] = useState<Comp[]>([])
  useEffect(() => { supabase.from('fin_companies').select('id, name, color').eq('active', true).order('sort_order').then(r => setList(((r.data || []) as Comp[]).filter(c => c.id !== EDU_COMPANY_ID))) }, [])
  return list
}

const Dot = ({ c }: { c?: string | null }) => <span className="inline-block w-2 h-2 rounded-full mr-2" style={{ background: c || '#94A3B8' }} />

export function InadimplenciaOutras({ showToast, onChanged }: { showToast: (m: string, ok?: boolean) => void; onChanged: () => void }) {
  const companies = useCompanies()
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [target, setTarget] = useState<Row | null>(null)
  const [date, setDate] = useState(todayISO())
  const load = async () => {
    const { data } = await supabase.from('financial_entries').select('*').eq('type', 'entrada').eq('status', 'pendente')
      .neq('company_id', EDU_COMPANY_ID).lt('due_date', todayISO()).order('due_date')
    setRows((data || []) as Row[]); setLoading(false)
  }
  useEffect(() => { load() }, [])
  const receive = async () => {
    if (!target) return
    const { error } = await supabase.from('financial_entries').update({ status: 'pago', entry_date: date, updated_at: new Date().toISOString() }).eq('id', target.id)
    if (error) { showToast('Não foi possível registrar: ' + error.message, false); return }
    setTarget(null); showToast('Recebimento registrado.'); load(); onChanged()
  }
  const total = rows.reduce((s, r) => s + r.amount, 0)
  const today = todayISO()
  return (
    <div className="space-y-3">
      <div>
        <h2 className="font-bold text-gray-900">Outras empresas</h2>
        <p className="text-xs text-gray-500">Entradas em aberto que já passaram do vencimento (Áion Business, Áion FIES, QSL Concursos).</p>
      </div>
      {loading ? <div className="h-16 bg-gray-50 rounded-2xl animate-pulse" />
        : rows.length === 0 ? (
          <div className="bg-white rounded-2xl border border-gray-200 p-6 text-center text-sm text-gray-500">Nenhuma entrada em atraso nas outras empresas.</div>
        ) : (
          <>
            <div className="bg-red-50 border border-red-200 rounded-2xl p-4 text-sm text-red-700">
              <strong>{rows.length}</strong> entrada{rows.length > 1 ? 's' : ''} em atraso · total <strong>{brl(total)}</strong>
            </div>
            {companies.map(c => {
              const list = rows.filter(r => r.company_id === c.id)
              if (!list.length) return null
              return (
                <div key={c.id} className="bg-white rounded-2xl border border-gray-200 p-4">
                  <p className="font-bold text-gray-900 text-sm mb-2"><Dot c={c.color} />{c.name} <span className="font-normal text-gray-400">· {brl(list.reduce((s, r) => s + r.amount, 0))}</span></p>
                  <div className="divide-y divide-gray-100">
                    {list.map(r => (
                      <div key={r.id} className="py-2.5 flex items-center gap-3 flex-wrap">
                        <div className="flex-1 min-w-[160px]">
                          <p className="text-sm font-semibold text-gray-800">{r.description}</p>
                          <p className="text-xs text-gray-400">Venceu {fmtDate(r.due_date)}</p>
                        </div>
                        <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-500 text-white">{daysBetween(r.due_date || today, today)}d</span>
                        <span className="text-sm font-bold text-gray-800">{brl(r.amount)}</span>
                        <button onClick={() => { setTarget(r); setDate(todayISO()) }} className="text-xs font-semibold text-cyan-700 bg-cyan-50 hover:bg-cyan-100 px-2.5 py-1.5 rounded-lg whitespace-nowrap">Marcar recebido</button>
                      </div>
                    ))}
                  </div>
                </div>
              )
            })}
          </>
        )}
      {target && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[200] p-4" onClick={() => setTarget(null)}>
          <div className="bg-white rounded-2xl w-full max-w-sm p-5" onClick={e => e.stopPropagation()}>
            <h3 className="font-bold text-gray-900">Marcar como recebido</h3>
            <p className="text-sm text-gray-500 mt-1">{target.description} · {brl(target.amount)}</p>
            <label className={lbl + ' mt-4'}>Data em que recebeu</label>
            <input type="date" value={date} max={todayISO()} onChange={e => setDate(e.target.value)} className={inp} />
            <div className="flex gap-2 mt-4">
              <button onClick={() => setTarget(null)} className="flex-1 px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-semibold text-gray-600">Cancelar</button>
              <button onClick={receive} className="flex-1 px-4 py-2.5 rounded-xl text-white text-sm font-semibold" style={{ background: 'var(--aion-grad)' }}>Confirmar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export function NotaFiscalOutras({ showToast, onChanged }: { showToast: (m: string, ok?: boolean) => void; onChanged: () => void }) {
  const companies = useCompanies()
  const cname = (id: string) => companies.find(c => c.id === id)
  const [nfs, setNfs] = useState<Row[]>([])
  const [semNota, setSemNota] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [show, setShow] = useState(false)
  const [issue, setIssue] = useState<Row | null>(null)
  const [f, setF] = useState({ number: '', date: todayISO(), url: '' })
  const load = async () => {
    const [a, b] = await Promise.all([
      supabase.from('financial_entries').select('*').not('nf_status', 'is', null).neq('company_id', EDU_COMPANY_ID).order('entry_date', { ascending: false }),
      supabase.from('financial_entries').select('*').eq('type', 'entrada').eq('status', 'pago').is('nf_status', null).neq('company_id', EDU_COMPANY_ID).order('entry_date', { ascending: false }).limit(40),
    ])
    setNfs((a.data || []) as Row[]); setSemNota((b.data || []) as Row[]); setLoading(false)
  }
  useEffect(() => { load() }, [])
  const set = async (id: string, patch: Record<string, unknown>, msg: string) => {
    const { error } = await supabase.from('financial_entries').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id)
    if (error) { showToast('Não foi possível salvar: ' + error.message, false); return }
    showToast(msg); load(); onChanged()
  }
  const today = todayISO()
  const pend = nfs.filter(n => n.nf_status === 'pendente')
  const late = pend.filter(n => daysBetween(n.entry_date, today) >= NF_ALERT_DAYS_OUTRAS)
  const ST: Record<string, { l: string; c: string; bg: string }> = {
    pendente: { l: 'Pendente', c: '#B45309', bg: '#FEF3C7' }, emitida: { l: 'Emitida', c: '#047857', bg: '#D1FAE5' }, dispensada: { l: 'Não precisa', c: '#475569', bg: '#F1F5F9' },
  }
  return (
    <div className="space-y-3">
      <div>
        <h2 className="font-bold text-gray-900">Outras empresas</h2>
        <p className="text-xs text-gray-500">Notas avulsas: você escolhe qual recebimento precisa de nota e o sistema lembra das pendentes.</p>
      </div>
      <div className={`border rounded-2xl p-4 text-sm ${late.length ? 'bg-red-50 border-red-200 text-red-700' : pend.length ? 'bg-amber-50 border-amber-200 text-amber-700' : 'bg-white border-gray-200 text-gray-500'}`}>
        {pend.length === 0 ? 'Nenhuma nota pendente nas outras empresas.' : <><strong>{pend.length}</strong> nota{pend.length > 1 ? 's' : ''} pendente{pend.length > 1 ? 's' : ''}{late.length ? ` · ${late.length} há mais de ${NF_ALERT_DAYS_OUTRAS} dias sem emitir` : ' · dentro do prazo'}</>}
      </div>
      {loading ? <div className="h-16 bg-gray-50 rounded-2xl animate-pulse" /> : nfs.length > 0 && (
        <div className="bg-white rounded-2xl border border-gray-200 divide-y divide-gray-100">
          {nfs.map(n => {
            const st = ST[n.nf_status || 'pendente']; const c = cname(n.company_id)
            return (
              <div key={n.id} className="p-3.5 flex items-center gap-3 flex-wrap">
                <div className="flex-1 min-w-[170px]">
                  <p className="text-sm font-semibold text-gray-800">{n.description}</p>
                  <p className="text-xs text-gray-400"><Dot c={c?.color} />{c?.name || '—'} · recebido {fmtDate(n.entry_date)}{n.nf_number ? ` · nota ${n.nf_number}` : ''}</p>
                </div>
                <span className="text-sm font-bold text-gray-800">{brl(n.amount)}</span>
                <span className="text-xs font-bold px-2.5 py-1 rounded-full" style={{ color: st.c, background: st.bg }}>{st.l}</span>
                {n.nf_status === 'pendente' ? (
                  <div className="flex gap-2 flex-wrap">
                    <button onClick={() => { setIssue(n); setF({ number: '', date: todayISO(), url: '' }) }} className="text-xs font-semibold text-white px-2.5 py-1.5 rounded-lg whitespace-nowrap" style={{ background: 'var(--aion-grad)' }}>Marcar emitida</button>
                    <button onClick={() => set(n.id, { nf_status: 'dispensada' }, 'Marcado como "não precisa".')} className="text-xs font-semibold text-gray-600 border border-gray-200 px-2.5 py-1.5 rounded-lg whitespace-nowrap">Não precisa</button>
                  </div>
                ) : (
                  <div className="flex gap-2 items-center">
                    {n.nf_url && <a href={n.nf_url} target="_blank" rel="noopener noreferrer" className="text-xs font-semibold text-cyan-600">Ver nota</a>}
                    <button onClick={() => set(n.id, { nf_status: 'pendente', nf_number: null, nf_issued_at: null, nf_url: null }, 'Voltou para pendente.')} className="text-xs font-semibold text-gray-600 border border-gray-200 px-2.5 py-1.5 rounded-lg">Desfazer</button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <button onClick={() => setShow(v => !v)} className="text-xs font-semibold text-cyan-700 underline">{show ? 'Esconder recebimentos sem nota' : `Escolher recebimentos que precisam de nota (${semNota.length})`}</button>
      {show && (
        <div className="bg-white rounded-2xl border border-gray-200 divide-y divide-gray-100">
          {semNota.length === 0 ? <p className="p-4 text-sm text-gray-500">Nenhum recebimento recente sem controle de nota.</p> : semNota.map(n => {
            const c = cname(n.company_id)
            return (
              <div key={n.id} className="p-3.5 flex items-center gap-3 flex-wrap">
                <div className="flex-1 min-w-[170px]">
                  <p className="text-sm font-semibold text-gray-800">{n.description}</p>
                  <p className="text-xs text-gray-400"><Dot c={c?.color} />{c?.name || '—'} · recebido {fmtDate(n.entry_date)}</p>
                </div>
                <span className="text-sm font-bold text-gray-800">{brl(n.amount)}</span>
                <button onClick={() => set(n.id, { nf_status: 'pendente' }, 'Nota pendente criada.')} className="text-xs font-semibold text-cyan-700 bg-cyan-50 px-2.5 py-1.5 rounded-lg whitespace-nowrap">Precisa de nota</button>
              </div>
            )
          })}
        </div>
      )}
      {issue && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[200] p-4" onClick={() => setIssue(null)}>
          <div className="bg-white rounded-2xl w-full max-w-sm p-5" onClick={e => e.stopPropagation()}>
            <h3 className="font-bold text-gray-900">Marcar nota como emitida</h3>
            <p className="text-sm text-gray-500 mt-1">{issue.description} · {brl(issue.amount)}</p>
            <label className={lbl + ' mt-4'}>Número da nota (opcional)</label>
            <input value={f.number} onChange={e => setF({ ...f, number: e.target.value })} className={inp} />
            <label className={lbl + ' mt-3'}>Data de emissão</label>
            <input type="date" value={f.date} max={todayISO()} onChange={e => setF({ ...f, date: e.target.value })} className={inp} />
            <label className={lbl + ' mt-3'}>Link da nota (opcional)</label>
            <input value={f.url} onChange={e => setF({ ...f, url: e.target.value })} placeholder="https://" className={inp} />
            <div className="flex gap-2 mt-4">
              <button onClick={() => setIssue(null)} className="flex-1 px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-semibold text-gray-600">Cancelar</button>
              <button onClick={() => { const i = issue; setIssue(null); set(i.id, { nf_status: 'emitida', nf_number: f.number.trim() || null, nf_issued_at: f.date, nf_url: f.url.trim() || null }, 'Nota registrada como emitida.') }}
                className="flex-1 px-4 py-2.5 rounded-xl text-white text-sm font-semibold" style={{ background: 'var(--aion-grad)' }}>Confirmar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
