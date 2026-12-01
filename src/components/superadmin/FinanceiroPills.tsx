// Abas em pílulas do Financeiro (mesmo visual do resto do sistema; quebram de linha em vez de arrastar para o lado).
export default function FinanceiroPills({ tabs, value, onChange, small }: {
  tabs: { id: string; label: string; alert?: boolean }[]; value: string; onChange: (id: string) => void; small?: boolean
}) {
  return (
    <div role="tablist" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {tabs.map(t => {
        const on = value === t.id
        return (
          <button key={t.id} type="button" role="tab" aria-selected={on} onClick={() => onChange(t.id)}
            style={{ display: 'flex', alignItems: 'center', gap: 6, border: on ? 'none' : '1px solid #E3E8F0', background: on ? 'var(--aion-grad)' : '#fff', color: on ? '#fff' : '#5B6B86', fontWeight: 800, fontSize: small ? 12.5 : 13, padding: small ? '6px 12px' : '8px 14px', borderRadius: 999, fontFamily: 'inherit', cursor: 'pointer', boxShadow: on ? '0 8px 18px -10px rgba(0,122,110,.8)' : 'none' }}>
            {t.label}
            {t.alert && <span style={{ width: 8, height: 8, borderRadius: 99, background: on ? '#fff' : '#EF4444' }} />}
          </button>
        )
      })}
    </div>
  )
}
