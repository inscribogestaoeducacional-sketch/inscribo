import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, ChevronLeft, Eye, EyeOff, Send } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../contexts/AuthContext'
import { irParaSenha, liberar, setUltimoLogin, ultimoLogin } from './biometria'
import type { Logo3D } from './logo3d'
import './entrada-app.css'

// Entrada do app (celular): boas-vindas em stories, login em dois passos,
// primeiro acesso e esqueci a senha. Usa o mesmo login do site.

type Tela = 'boas' | 'login' | 'senha' | 'link' | 'enviado'
const SITE = 'https://aionedu.com.br'
const WA = 'https://wa.me/5583993444383?text=' + encodeURIComponent('Olá! Quero conhecer a Áion Edu para a minha escola.')
const SL = [
  { t: 'A sua escola inteira no bolso', d: 'Atendimento, leads e matrículas da Áion Edu, agora num app feito para o celular.' },
  { t: 'Todo o atendimento num só lugar', d: 'WhatsApp oficial da escola com a equipe toda: conversas, transferências e respostas rápidas.' },
  { t: 'Do primeiro contato à matrícula', d: 'Leads, visitas e funil organizados. Você sabe quem está esperando resposta e o que fazer agora.' },
  { t: 'Campanha de matrículas e rematrículas', d: 'Metas, ritmo do mês e famílias pendentes, com números claros para decidir.' },
  { t: 'Relatórios e IA a seu favor', d: 'Satisfação, equipe e origem dos leads, com análises prontas para ler em um minuto.' },
]
const DUR = 4500
const valido = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())

export default function EntradaApp() {
  const { signIn } = useAuth()
  const retorno = useRef(irParaSenha())
  const [pilha, setPilha] = useState<Tela[]>(retorno.current ? ['boas', 'login', 'senha'] : ['boas'])
  const tela = pilha[pilha.length - 1]
  const ir = (t: Tela) => setPilha(p => [...p, t])
  const voltar = () => setPilha(p => (p.length > 1 ? p.slice(0, -1) : p))

  const [email, setEmail] = useState(retorno.current ?? ultimoLogin())
  const [senha, setSenha] = useState('')
  const [ver, setVer] = useState(false)
  const [erro, setErro] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [motivo, setMotivo] = useState<'primeiro' | 'esqueci'>('esqueci')
  const [linkEmail, setLinkEmail] = useState('')
  const [espera, setEspera] = useState(0)

  const [sl, setSl] = useState(0)
  const [ciclo, setCiclo] = useState(0)
  useEffect(() => {
    if (tela !== 'boas') return
    const t = setTimeout(() => { setSl(s => (s + 1) % SL.length); setCiclo(c => c + 1) }, DUR)
    return () => clearTimeout(t)
  }, [sl, ciclo, tela])
  const vaiPara = (n: number) => { setSl((n + SL.length) % SL.length); setCiclo(c => c + 1) }
  useEffect(() => { if (espera <= 0) return; const t = setTimeout(() => setEspera(e => e - 1), 1000); return () => clearTimeout(t) }, [espera])

  const palco = useRef<HTMLDivElement>(null), lugar = useRef<HTMLDivElement>(null), logo = useRef<Logo3D | null>(null)
  useEffect(() => {
    let vivo = true
    import('./logo3d').then(({ montarLogo3D }) => {
      if (!vivo || !palco.current) return
      const caixa = () => { const r = lugar.current!.getBoundingClientRect(), p = palco.current!.getBoundingClientRect(); return { x: r.left - p.left + r.width / 2, y: r.top - p.top + r.height / 2, h: r.height } }
      const icone = () => { const p = palco.current!.getBoundingClientRect(); return { x: innerWidth / 2 - p.left, y: innerHeight / 2 - p.top, h: 96 } }
      logo.current = montarLogo3D(palco.current, caixa, icone)
    }).catch(() => { /* sem 3D: fica só o fundo */ })
    return () => { vivo = false; logo.current?.parar() }
  }, [])

  const toque = useRef<number | null>(null)
  const naVis = {
    onPointerDown: (e: React.PointerEvent) => { toque.current = e.clientX },
    onPointerUp: (e: React.PointerEvent) => {
      if (toque.current == null) return
      const dx = e.clientX - toque.current; toque.current = null
      if (Math.abs(dx) > 40) return vaiPara(sl + (dx < 0 ? 1 : -1))
      if (sl === 0) return logo.current?.girar()
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
      vaiPara(sl + (e.clientX - r.left > r.width * 0.35 ? 1 : -1))
    },
  }

  async function entrar() {
    setErro(''); setEnviando(true)
    const l = email.trim().toLowerCase()
    try {
      await signIn(l, senha)
      setUltimoLogin(l); liberar()
    } catch (err) {
      const m = (err as Error)?.message ?? ''
      setErro(m.includes('Invalid login credentials') ? 'E-mail ou senha incorretos.' : m.includes('Email not confirmed') ? 'E-mail ainda não confirmado.' : m.includes('Too many') ? 'Muitas tentativas. Aguarde um pouco.' : 'Não foi possível entrar. Tente de novo.')
      setEnviando(false)
    }
  }

  function abrirLink(m: 'primeiro' | 'esqueci') { setMotivo(m); setLinkEmail(email); setErro(''); ir('link') }
  async function enviarLink() {
    setErro(''); setEnviando(true)
    const { error } = await supabase.auth.resetPasswordForEmail(linkEmail.trim().toLowerCase(), { redirectTo: `${SITE}/reset-password` })
    setEnviando(false)
    if (error) {
      const m = (error.message ?? '').toLowerCase()
      return setErro(m.includes('rate limit') ? 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' : 'Não foi possível enviar agora. Tente de novo em alguns minutos.')
    }
    setEspera(60); ir('enviado')
  }

  const cls = (t: Tela) => 'ea-tela' + (t === tela ? ' on' : pilha.includes(t) ? ' atras' : '')
  const Voltar = () => <button type="button" className="ea-ib" onClick={voltar} aria-label="Voltar"><ChevronLeft size={24} strokeWidth={2.4} /></button>

  return (
    <div className="ea">
      <section className={cls('boas') + ' ea-roxo'}>
        <div className="ea-luz" />
        <div className="ea-barras">{SL.map((_, i) => <i key={i + '-' + ciclo} className={i < sl ? 'feita' : i === sl ? 'agora' : ''}><b /></i>)}</div>
        <div className="ea-topo"><img src="/brand/logo-edu-branca.png" alt="Áion Edu" /><button type="button" className="ea-pular" onClick={() => vaiPara(SL.length - 1)}>Pular</button></div>
        <div className="ea-vis" {...naVis}>
          <div className="ea-3d" ref={palco} style={{ opacity: sl === 0 ? 1 : 0 }} />
          <div className={'ea-sl' + (sl === 0 ? ' on' : '')}><div className="ea-lugar" ref={lugar} /><div className="ea-sombra" /></div>
          <div className={'ea-sl' + (sl === 1 ? ' on' : '')}>
            <div className="ea-card ea-fl" style={{ left: 22, right: 40, top: '4%' }}>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', paddingBottom: 10, borderBottom: '1px solid #E6ECEB', marginBottom: 10 }}><div className="ea-av">MF</div><div><b style={{ fontSize: 13.5 }}>Mariana · mãe do Pedro</b><div style={{ fontSize: 11, color: '#16a34a', fontWeight: 700 }}>● online agora</div></div></div>
              <div className="ea-bal" style={{ marginTop: 0, maxWidth: '82%', borderTopLeftRadius: 4 }}>Oi! Ainda tem vaga para o 1º ano em 2027?</div>
              <div className="ea-bal" style={{ maxWidth: '82%', marginLeft: 'auto', background: '#DCF8EE', borderTopRightRadius: 4 }}>Olá, Mariana! Tem sim 😊 Posso agendar uma visita para você conhecer a escola?</div>
              <div className="ea-bal" style={{ maxWidth: '82%', borderTopLeftRadius: 4 }}>Pode ser na quinta de manhã</div>
              <div style={{ position: 'absolute', right: 16, top: -14, background: '#2DCBA4', color: '#003b34', fontSize: 11.5, fontWeight: 800, padding: '7px 11px', borderRadius: 99 }}>+ Lead novo</div>
            </div>
            <div className="ea-card ea-mini ea-fl2" style={{ width: 180 }}><b>Fila de atendimento</b><div className="r"><span>Aguardando</span><span>3</span></div><div className="r"><span>Em atendimento</span><span>7</span></div><div className="r"><span>Resolvidas hoje</span><span>42</span></div></div>
          </div>
          <div className={'ea-sl' + (sl === 2 ? ' on' : '')}>
            <div className="ea-card ea-fl" style={{ left: 22, right: 22, top: '12%' }}>
              <div className="ea-ttl">Funil de matrículas <small>Campanha 2027</small></div>
              {[['Novos', 148, 100], ['Em contato', 112, 78], ['Visita', 71, 52], ['Matrícula', 46, 34]].map(([n, v, w], i) => <div key={n as string} className="ea-ln"><span>{n}</span><i style={{ width: w + '%', animationDelay: i * 0.1 + 's' }}>{v}</i></div>)}
            </div>
            <div className="ea-card ea-mini ea-fl2" style={{ bottom: 18, width: 180 }}><b>Esperando resposta</b><div className="r"><span>Há mais de 1 dia</span><span>5</span></div><div className="r"><span>Visitas hoje</span><span>4</span></div></div>
          </div>
          <div className={'ea-sl' + (sl === 3 ? ' on' : '')}>
            <div className="ea-card ea-fl" style={{ left: '50%', marginLeft: -118, width: 236, top: '14%', textAlign: 'center', padding: 18 }}>
              <svg viewBox="0 0 160 160" width="150" height="150" style={{ transform: 'rotate(-90deg)' }}><circle cx="80" cy="80" r="65" fill="none" strokeWidth="14" stroke="#EAF2F0" /><circle cx="80" cy="80" r="65" fill="none" strokeWidth="14" strokeLinecap="round" stroke="#05907B" strokeDasharray="408" strokeDashoffset="114" /></svg>
              <div style={{ position: 'absolute', left: 0, right: 0, top: 70, fontFamily: "'Bricolage Grotesque',sans-serif", fontSize: 34, fontWeight: 800 }}>72%<div style={{ font: "600 11px 'Plus Jakarta Sans'", color: '#6B7A78' }}>da meta do mês</div></div>
              <p style={{ fontSize: 12.5, color: '#6B7A78', marginTop: 6 }}><b style={{ color: '#0B1F1C' }}>130 de 180</b> rematrículas · faltam 12 famílias para a meta</p>
            </div>
          </div>
          <div className={'ea-sl' + (sl === 4 ? ' on' : '')}>
            <div className="ea-card ea-fl" style={{ left: 22, right: 22, top: '24%' }}>
              <div className="ea-ttl" style={{ color: '#00695F' }}>✦ Resumo da semana pela IA</div>
              <p style={{ fontSize: 12.8, lineHeight: 1.5 }}>As visitas cresceram 18% e a maioria dos leads veio do Instagram. Três famílias esperam resposta há mais de um dia.</p>
              <div className="ea-kp"><div><b>4,8</b><span>satisfação</span></div><div><b>11 min</b><span>1ª resposta</span></div><div><b>38%</b><span>conversão</span></div></div>
            </div>
          </div>
        </div>
        <div className="ea-txt"><div key={sl}><h1>{SL[sl].t}</h1><p>{SL[sl].d}</p></div></div>
        <div className="ea-acoes">
          <button type="button" className="ea-b1" onClick={() => ir('login')}>Entrar</button>
          <button type="button" className="ea-b2" onClick={() => abrirLink('primeiro')}>Primeiro acesso</button>
          <button type="button" className="ea-lk" onClick={() => window.open(WA, '_blank')}>Quero conhecer a Áion Edu</button>
        </div>
      </section>

      <section className={cls('login')}>
        <div className="ea-nav"><Voltar /><div className="ea-passos"><i className="on" /><i /></div><span style={{ width: 44 }} /></div>
        <form className="ea-corpo" onSubmit={e => { e.preventDefault(); if (valido(email)) { setErro(''); ir('senha') } }}>
          <h1 className="ea-h">Qual é o seu e-mail?</h1>
          <p className="ea-p">Use o e-mail que a sua escola cadastrou na Áion Edu.</p>
          <div className="ea-grande"><input type="email" inputMode="email" autoCapitalize="none" autoCorrect="off" autoComplete="username" placeholder="seu@email.com" value={email} onChange={e => setEmail(e.target.value)} /></div>
          <button type="submit" hidden />
        </form>
        <Rodape dica={<>Seus dados ficam protegidos<br />pela LGPD.</>}><button type="button" className="ea-cta red" disabled={!valido(email)} onClick={() => { setErro(''); ir('senha') }} aria-label="Continuar"><ArrowRight size={24} strokeWidth={2.6} /></button></Rodape>
      </section>

      <section className={cls('senha')}>
        <div className="ea-nav"><Voltar /><div className="ea-passos"><i className="on" /><i className="on" /></div><span style={{ width: 44 }} /></div>
        <form className="ea-corpo" onSubmit={e => { e.preventDefault(); if (senha && !enviando) entrar() }}>
          <h1 className="ea-h">Agora, sua senha</h1>
          <div className="ea-pilula"><div className="ea-av">{(email.trim()[0] ?? '?').toUpperCase()}</div><span>{email.trim()}</span><button type="button" onClick={voltar}>Trocar</button></div>
          <div className="ea-grande">
            <input type={ver ? 'text' : 'password'} autoComplete="current-password" placeholder="••••••••" value={senha} onChange={e => { setSenha(e.target.value); setErro('') }} />
            <button type="button" className="ea-olho" onClick={() => setVer(v => !v)} aria-label={ver ? 'Ocultar senha' : 'Mostrar senha'}>{ver ? <EyeOff size={20} /> : <Eye size={20} />}</button>
          </div>
          {erro && tela === 'senha' && <div className="ea-erro" role="alert">{erro}</div>}
          <button type="button" className="ea-link" onClick={() => abrirLink('esqueci')}>Esqueci minha senha</button>
          <button type="submit" hidden />
        </form>
        <Rodape><button type="button" className="ea-cta cheio" disabled={!senha || enviando} onClick={entrar}>{enviando ? <span className="ea-gira" /> : 'Entrar'}</button></Rodape>
      </section>

      <section className={cls('link')}>
        <div className="ea-nav"><Voltar /><span /><span style={{ width: 44 }} /></div>
        <form className="ea-corpo" onSubmit={e => { e.preventDefault(); if (valido(linkEmail) && !enviando) enviarLink() }}>
          <h1 className="ea-h">{motivo === 'primeiro' ? 'Primeiro acesso' : 'Vamos criar uma senha nova'}</h1>
          <p className="ea-p">{motivo === 'primeiro' ? 'Digite o e-mail que a sua escola cadastrou. Vamos enviar um link para você criar a sua senha.' : 'Confirme o seu e-mail. Enviamos um link para você trocar a senha em poucos segundos.'}</p>
          <div className="ea-grande"><input type="email" inputMode="email" autoCapitalize="none" autoCorrect="off" placeholder="seu@email.com" value={linkEmail} onChange={e => { setLinkEmail(e.target.value); setErro('') }} /></div>
          {erro && tela === 'link' && <div className="ea-erro" role="alert">{erro}</div>}
          <p className="ea-p" style={{ fontSize: 13, marginTop: 18 }}>Não lembra o e-mail? Fale com a secretaria ou a direção da sua escola.</p>
          <button type="submit" hidden />
        </form>
        <Rodape><button type="button" className="ea-cta cheio" disabled={!valido(linkEmail) || enviando} onClick={enviarLink}>{enviando ? <span className="ea-gira" /> : 'Enviar link'}</button></Rodape>
      </section>

      <section className={cls('enviado')}>
        <div className="ea-meio">
          <div className="ea-fid" style={{ width: 96, height: 96, borderRadius: 30 }}><Send size={40} /></div>
          <h1 className="ea-h">Confira seu e-mail</h1>
          <p className="ea-p" style={{ maxWidth: 300 }}>Enviamos o link para <b style={{ color: '#0B1F1C' }}>{linkEmail.trim()}</b>. Abra no celular para {motivo === 'primeiro' ? 'criar a sua senha' : 'trocar a sua senha'}.</p>
          <button type="button" className="ea-link" style={{ alignSelf: 'center' }} disabled={espera > 0 || enviando} onClick={enviarLink}>{espera > 0 ? `Reenviar em ${espera} s` : 'Reenviar link'}</button>
          <p className="ea-p" style={{ fontSize: 12.5, marginTop: 6 }}>Não chegou? Olhe também a caixa de spam.</p>
        </div>
        <Rodape><button type="button" className="ea-cta cheio" onClick={() => { setEmail(linkEmail); setPilha(['boas', 'login', 'senha']) }}>Já criei a senha, entrar</button></Rodape>
      </section>
    </div>
  )
}

function Rodape({ dica, children }: { dica?: ReactNode; children: ReactNode }) {
  return <div className="ea-rodape">{dica ? <span className="ea-dica">{dica}</span> : null}{children}</div>
}
