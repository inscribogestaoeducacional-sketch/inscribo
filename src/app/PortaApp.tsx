import { useEffect, useState, type ReactNode } from 'react'
import { ScanFace } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../contexts/AuthContext'
import { ehApp } from '../lib/nativo'
import { bioAtiva, bioPerguntada, biometriaDisponivel, confirmarBiometria, liberadoAgora, liberar, modoApp, pedirSenhaDepois, setBio, setUltimoLogin, ultimoLogin } from './biometria'
import './entrada-app.css'

// Porta do app: depois do primeiro login oferece Face ID/digital;
// nas próximas aberturas, quem ativou entra com um olhar ("Olá de novo").
export default function PortaApp({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const sessao = user
  const [bio, setBioD] = useState<{ ok: boolean; nome: string } | null>(null)
  const [, atualizar] = useState(0)
  const app = modoApp()

  useEffect(() => { if (app && sessao) biometriaDisponivel().then(setBioD) }, [app, sessao])

  // prévia no navegador (?app=1&porta=oferta|ola) para conferir as telas sem entrar
  const previa = app && !ehApp() ? new URLSearchParams(location.search).get('porta') : null
  if (previa === 'oferta') return <Oferta nome="Face ID" aoFim={() => {}} />
  if (previa === 'ola') return <OlaDeNovo nome="Face ID" aoLiberar={() => {}} />
  if (!app || !sessao) return <>{children}</>
  if (bioAtiva() && !liberadoAgora()) return <OlaDeNovo nome={bio?.nome || 'Face ID'} aoLiberar={() => { liberar(); atualizar(v => v + 1) }} />
  if (bio === null) return <>{children}</>
  if (bio.ok && !bioPerguntada()) return <Oferta nome={bio.nome} aoFim={() => atualizar(v => v + 1)} />
  return <>{children}</>
}

function Oferta({ nome, aoFim }: { nome: string; aoFim: () => void }) {
  const [msg, setMsg] = useState('')
  async function ativar() {
    if (await confirmarBiometria('Ativar a entrada com ' + nome)) {
      setBio(true); setMsg(`${nome[0].toUpperCase() + nome.slice(1)} ativado. Na próxima vez, é só entrar.`); setTimeout(aoFim, 1300)
    } else setMsg('Não deu certo agora. O app oferece de novo na próxima entrada.')
  }
  return (
    <div className="ea">
      <section className="ea-tela on">
        <div className="ea-meio">
          <div className="ea-fid"><ScanFace size={66} strokeWidth={1.5} /></div>
          <h1 className="ea-h">Entrar com {nome === 'digital' ? 'a digital' : 'um olhar'}</h1>
          <p className="ea-p" style={{ maxWidth: 300 }}>Ative {nome === 'digital' ? 'a digital' : 'o ' + nome} e entre no Áion Edu sem digitar a senha.</p>
        </div>
        <div className="ea-rodape" style={{ flexDirection: 'column' }}>
          <button type="button" className="ea-cta cheio" onClick={ativar}>Ativar {nome === 'digital' ? 'a digital' : nome}</button>
          <button type="button" className="ea-fantasma" onClick={() => { setBio(false); aoFim() }}>Agora não</button>
        </div>
      </section>
      <div className={'ea-aviso-t' + (msg ? ' on' : '')}>{msg}</div>
    </div>
  )
}

function OlaDeNovo({ nome, aoLiberar }: { nome: string; aoLiberar: () => void }) {
  const login = ultimoLogin()
  const [tentando, setTentando] = useState(false)
  async function tentar() {
    setTentando(true)
    if (await confirmarBiometria()) aoLiberar(); else setTentando(false)
  }
  useEffect(() => { const t = setTimeout(tentar, 500); return () => clearTimeout(t) }, [])
  async function comSenha() { pedirSenhaDepois(login); await supabase.auth.signOut({ scope: 'local' }); location.reload() }
  async function trocar() { setBio(null); setUltimoLogin(null); await supabase.auth.signOut({ scope: 'local' }); location.reload() }
  return (
    <div className="ea">
      <section className="ea-tela on ea-roxo">
        <div className="ea-luz" />
        <div className="ea-meio" style={{ position: 'relative', zIndex: 2, color: '#fff' }}>
          <div className="ea-ola-av">{(login[0] ?? 'Á').toUpperCase()}</div>
          <h1 className="ea-h" style={{ color: '#fff' }}>Olá de novo!</h1>
          <p className="ea-p" style={{ color: 'rgba(255,255,255,.85)' }}>{login}</p>
          <button type="button" className="ea-face" onClick={tentar} disabled={tentando} aria-label={'Entrar com ' + nome}>
            {tentando ? <span className="ea-gira" style={{ borderColor: 'rgba(0,105,95,.25)', borderTopColor: '#05907B', width: 34, height: 34 }} /> : <ScanFace size={52} strokeWidth={1.5} />}
          </button>
          <span style={{ fontSize: 13, opacity: .85, marginTop: 10 }}>Toque para entrar com {nome === 'digital' ? 'a digital' : nome}</span>
        </div>
        <div className="ea-acoes"><button type="button" className="ea-b2" onClick={comSenha}>Entrar com senha</button><button type="button" className="ea-lk" onClick={trocar}>Não é você? Trocar de conta</button></div>
      </section>
    </div>
  )
}
