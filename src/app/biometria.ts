import { ehApp } from '../lib/nativo'

// Entrada do app: Face ID / digital como trava do aparelho.
// A sessão continua guardada pelo Supabase; a biometria só libera a abertura do app.
// A senha nunca é guardada no celular.

const BIO = 'aion-edu:biometria'            // '1' ativa · '0' recusada · vazio: ainda não perguntou
const ULTIMO = 'aion-edu:ultimo-login'      // e-mail ou CPF da última entrada, para o "Olá de novo"
const IR_SENHA = 'aion-edu:ir-para-senha'

// Prévia no navegador: abra com ?app=1 para ver as telas do app (biometria simulada).
export function modoApp() {
  if (ehApp()) return true
  try {
    if (new URLSearchParams(location.search).has('app')) sessionStorage.setItem('aion-edu:previa-app', '1')
    return sessionStorage.getItem('aion-edu:previa-app') === '1'
  } catch { return false }
}

const ler = (k: string) => { try { return localStorage.getItem(k) } catch { return null } }
const gravar = (k: string, v: string | null) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v) } catch { /* */ } }

export const bioAtiva = () => ler(BIO) === '1'
// "Agora não" vale 30 dias; depois o app oferece de novo
export const bioPerguntada = () => { const v = ler(BIO); if (v == null) return false; if (v === '1') return true; return Date.now() - Number(v.split(':')[1] || 0) < 30 * 864e5 }
export const setBio = (v: boolean | null) => gravar(BIO, v == null ? null : v ? '1' : '0:' + Date.now())
export const ultimoLogin = () => ler(ULTIMO) ?? ''
export const setUltimoLogin = (v: string | null) => gravar(ULTIMO, v)

export function pedirSenhaDepois(login: string) { try { sessionStorage.setItem(IR_SENHA, login) } catch { /* */ } }
export function irParaSenha() { try { const v = sessionStorage.getItem(IR_SENHA); sessionStorage.removeItem(IR_SENHA); return v } catch { return null } }

// Liberado nesta abertura do app (entrou com senha agora ou já passou pela biometria).
let liberado = false
export const liberadoAgora = () => liberado
export const liberar = () => { liberado = true }

export type Disponivel = { ok: boolean; nome: string }

export async function biometriaDisponivel(): Promise<Disponivel> {
  if (!ehApp()) return { ok: modoApp(), nome: 'Face ID' }
  try {
    const { NativeBiometric, BiometryType } = await import('@capgo/capacitor-native-biometric')
    const r = await NativeBiometric.isAvailable()
    if (!r.isAvailable) return { ok: false, nome: '' }
    const face = r.biometryType === BiometryType.FACE_ID || r.biometryType === BiometryType.FACE_AUTHENTICATION
    return { ok: true, nome: face ? (/iPhone|iPad/.test(navigator.userAgent) ? 'Face ID' : 'reconhecimento facial') : 'digital' }
  } catch { return { ok: false, nome: '' } }
}

export async function confirmarBiometria(motivo = 'Entrar na Áion Edu'): Promise<boolean> {
  if (!ehApp()) return new Promise(r => setTimeout(() => r(true), 700))
  try {
    const { NativeBiometric } = await import('@capgo/capacitor-native-biometric')
    await NativeBiometric.verifyIdentity({ reason: motivo, title: 'Áion Edu', subtitle: motivo, negativeButtonText: 'Usar senha', useFallback: true })
    return true
  } catch { return false }
}
