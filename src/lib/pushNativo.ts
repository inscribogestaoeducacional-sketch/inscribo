import { supabase } from './supabase'

// Avisos do app instalado pela loja (Android agora; iPhone quando a conta Apple estiver ativa).
// O aparelho recebe um código técnico (Firebase) que fica salvo no banco só para entregar os avisos.
// Ligado ao mesmo envio do site: preferências e horário de silêncio de cada pessoa continuam valendo.

const KEY = 'aion-edu:push-token'
type Estado = 'ativo' | 'desligado' | 'bloqueado'

const plugin = async () => (await import('@capacitor/push-notifications')).PushNotifications
const platform = async () => (await import('@capacitor/core')).Capacitor.getPlatform()
const lembrado = () => { try { return localStorage.getItem(KEY) } catch { return null } }
const lembrar = (v: string | null) => { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY) } catch { /* */ } }

async function nomeAparelho() {
  try {
    const { Device } = await import('@capacitor/device')
    const i = await Device.getInfo()
    return `${i.platform === 'ios' ? 'iPhone' : 'Android'} · ${i.model || 'app'} (app)`.slice(0, 80)
  } catch { return 'App Áion Edu' }
}

async function pegarToken(): Promise<string> {
  const P = await plugin()
  return new Promise<string>((resolve, reject) => {
    let fim = false
    const handles: Array<{ remove: () => Promise<void> }> = []
    const limpar = () => handles.forEach(h => h.remove().catch(() => {}))
    const t = setTimeout(() => { if (!fim) { fim = true; limpar(); reject(new Error('Não foi possível registrar este aparelho. Tente de novo.')) } }, 15000)
    Promise.all([
      P.addListener('registration', tk => { if (fim) return; fim = true; clearTimeout(t); limpar(); resolve(tk.value) }),
      P.addListener('registrationError', e => { if (fim) return; fim = true; clearTimeout(t); limpar(); reject(new Error(e.error || 'Falha ao registrar o aparelho')) }),
    ]).then(hs => { handles.push(...hs); if (fim) limpar() }).then(() => P.register()).catch(err => { if (!fim) { fim = true; clearTimeout(t); limpar(); reject(err) } })
  })
}

async function salvar(token: string) {
  const { error } = await supabase.rpc('push_register_app', { p_token: token, p_platform: await platform(), p_device: await nomeAparelho() })
  if (error) throw new Error(error.message)
  lembrar(token)
}

export async function estadoNativo(): Promise<Estado> {
  try {
    const r = await (await plugin()).checkPermissions()
    if (r.receive === 'denied') return 'bloqueado'
    return r.receive === 'granted' && lembrado() ? 'ativo' : 'desligado'
  } catch { return 'desligado' }
}

export async function ativarNativo(): Promise<{ ok: boolean; error?: string }> {
  try {
    const P = await plugin()
    let r = await P.checkPermissions()
    if (r.receive !== 'granted') r = await P.requestPermissions()
    if (r.receive !== 'granted') return { ok: false, error: 'Permissão negada. Libere as notificações da Áion Edu nas configurações do celular.' }
    await salvar(await pegarToken())
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Falha ao ativar os avisos' }
  }
}

export async function desativarNativo() {
  const t = lembrado()
  if (t) await supabase.rpc('push_unregister_app', { p_token: t })
  lembrar(null)
}

/** Garante que o código deste aparelho está com a pessoa logada (o código pode mudar com o tempo). */
export async function sincronizarNativo() {
  try {
    if (!lembrado()) return
    const P = await plugin()
    if ((await P.checkPermissions()).receive !== 'granted') return
    await salvar(await pegarToken())
  } catch { /* silencioso */ }
}

/** Ao sair da conta: este aparelho para de receber os avisos dessa pessoa. */
export async function desvincularNativo() {
  try {
    const t = lembrado()
    if (t) await supabase.rpc('push_unregister_app', { p_token: t })
    lembrar(null)
  } catch { /* silencioso */ }
}

/** Toque no aviso: abre a tela indicada (ex.: a conversa). */
export async function iniciarAvisosApp() {
  try {
    const P = await plugin()
    await P.addListener('pushNotificationActionPerformed', ev => {
      const url = (ev.notification?.data as { url?: string } | undefined)?.url
      if (url && url.startsWith('/')) window.location.assign(url)
    })
  } catch { /* silencioso */ }
}
