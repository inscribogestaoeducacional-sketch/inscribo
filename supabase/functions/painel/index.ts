// Ligação da Áion Edu com o Painel ÁION (painel.somosaion.com.br).
// verify_jwt = false: quem autentica aqui é a assinatura Ed25519 do Painel.
//
// POST { token } — token = base64url(payload) + "." + base64url(assinatura do payload)
// payload: { sistema:'edu', acao, exp, n (nonce), ...dados da ação }
// Ações: resumo | entrar | suporte_responder
//
// Qualquer falha de assinatura, validade, sistema ou nonce repetido responde 401
// sem dizer o motivo.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SISTEMA = 'edu'
// Chave pública do Painel (não é segredo), 32 bytes raw em base64url
const PUB = 'KQGsubuHy4psYVv-51nlFdykLkcg8tOGpSK3m1ZfZCI'
const SITE = 'https://www.aionedu.com.br'
const BUCKET = 'support-attachments'
const MAX_FILE = 10 * 1024 * 1024
const URL_TTL = 3 * 24 * 3600 // links de anexo assinados: 3 dias

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const sb = createClient(SUPABASE_URL, SERVICE_KEY)

const d = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0))

class Recusa extends Error {}

async function conferir(token: string, sistema: string) {
  if (typeof token !== 'string' || token.length > 20000) throw new Recusa()
  const [p, s, extra] = token.split('.')
  if (!p || !s || extra !== undefined) throw new Recusa()
  const k = await crypto.subtle.importKey('raw', d(PUB), { name: 'Ed25519' }, false, ['verify'])
  if (!(await crypto.subtle.verify({ name: 'Ed25519' }, k, d(s), new TextEncoder().encode(p)))) throw new Recusa()
  const j = JSON.parse(new TextDecoder().decode(d(p)))
  const agora = Date.now() / 1000
  if (typeof j.exp !== 'number' || j.exp < agora || j.sistema !== sistema) throw new Recusa()
  if (typeof j.iat === 'number' && agora - j.iat > 60) throw new Recusa() // pedido só vale por 60 s
  return j
}

const resp = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const negado = () => resp(401, { erro: 'nao_autorizado' })

// ─── resumo ─────────────────────────────────────────────────────────────────
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const dataBR = (iso: string) => new Date(iso + 'T12:00:00').toLocaleDateString('pt-BR')

async function anexosAssinados(lista: any): Promise<{ url: string; nome: string; tipo: string }[]> {
  if (!Array.isArray(lista)) return []
  const out: { url: string; nome: string; tipo: string }[] = []
  for (const a of lista) {
    if (a?.path) {
      const { data } = await sb.storage.from(BUCKET).createSignedUrl(String(a.path), URL_TTL)
      if (data?.signedUrl) out.push({ url: data.signedUrl, nome: String(a.nome || 'arquivo'), tipo: String(a.tipo || '') })
    } else if (typeof a?.url === 'string' && a.url.startsWith('https://')) {
      out.push({ url: a.url, nome: String(a.nome || 'arquivo'), tipo: String(a.tipo || '') })
    }
  }
  return out
}

async function resumo() {
  const inicioMes = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Fortaleza' }))
  inicioMes.setDate(1); inicioMes.setHours(0, 0, 0, 0)
  const iniMesISO = new Date(inicioMes.getTime() + 3 * 3600 * 1000).toISOString() // meia-noite de Fortaleza (UTC-3)

  // mês corrente em Fortaleza, como datas (vencimento das cobranças)
  const hoje = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Fortaleza' }))
  const ym = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}`
  const fimMes = `${ym}-${String(new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0).getDate()).padStart(2, '0')}`

  const [ativas, leadsMes, atrasados, waFora, contratos, aReceber] = await Promise.all([
    sb.from('institutions').select('id', { count: 'exact', head: true }).eq('plan_status', 'active'),
    sb.from('crm_leads').select('id', { count: 'exact', head: true }).gte('created_at', iniMesISO),
    sb.from('payments').select('amount,due_date,institutions(name)').eq('status', 'overdue').order('due_date'),
    sb.from('whatsapp_phone_health').select('down_since,institutions(name)').neq('status', 'CONNECTED'),
    sb.from('contracts').select('status,institutions(name)').neq('status', 'signed').neq('status', 'cancelled'),
    // mensalidades do mês ainda não pagas (pendentes e em atraso)
    sb.from('payments').select('amount').eq('payment_type', 'monthly').in('status', ['pending', 'overdue']).gte('due_date', `${ym}-01`).lte('due_date', fimMes),
  ])
  const totalReceber = (aReceber.data || []).reduce((t: number, p: any) => t + Number(p.amount || 0), 0)

  const alertas: { texto: string; nivel: string }[] = []
  for (const w of waFora.data || []) {
    const nome = (w as any).institutions?.name || 'Escola'
    alertas.push({ texto: `WhatsApp desconectado: ${nome}`, nivel: 'urgente' })
  }
  const porEscola = new Map<string, { total: number; qtd: number; desde: string }>()
  for (const p of atrasados.data || []) {
    const nome = (p as any).institutions?.name || 'Escola'
    const e = porEscola.get(nome) || { total: 0, qtd: 0, desde: (p as any).due_date }
    e.total += Number((p as any).amount || 0); e.qtd += 1
    porEscola.set(nome, e)
  }
  for (const [nome, e] of porEscola) {
    alertas.push({ texto: `Pagamento atrasado: ${nome} (${brl(e.total)}${e.qtd > 1 ? `, ${e.qtd} cobranças` : ''}, desde ${dataBR(e.desde)})`, nivel: 'atencao' })
  }
  for (const c of contratos.data || []) {
    const nome = (c as any).institutions?.name || 'Escola'
    alertas.push({ texto: `Contrato para assinar: ${nome}`, nivel: 'atencao' })
  }
  if (!alertas.length) alertas.push({ texto: 'Tudo em dia: nenhuma pendência hoje', nivel: 'ok' })

  // suporte: conversas com a equipe (escaladas ou resolvidas) dos últimos 30 dias
  const desde = new Date(Date.now() - 30 * 86400000).toISOString()
  const { data: threads } = await sb.from('support_threads')
    .select('id,institution_id,user_id,status,staff_unread,last_message_at,users(full_name,role)')
    .in('status', ['escalated', 'resolved']).gte('last_message_at', desde)
    .order('last_message_at', { ascending: false }).limit(50)

  // support_threads.institution_id não tem chave estrangeira: busca os nomes à parte
  const ids = [...new Set((threads || []).map((t: any) => t.institution_id).filter(Boolean))]
  const nomes = new Map<string, string>()
  if (ids.length) {
    const { data: ins } = await sb.from('institutions').select('id,name').in('id', ids)
    for (const i of ins || []) nomes.set(i.id, i.name)
  }

  const suporte: unknown[] = []
  for (const t of threads || []) {
    const { data: msgs } = await sb.from('support_messages')
      .select('id,author_type,author_name,body,created_at,attachments')
      .eq('thread_id', (t as any).id).order('created_at', { ascending: false }).limit(80)
    const ord = (msgs || []).slice().reverse()
    const nomeCliente = (t as any).users?.full_name || 'Usuário'
    let naoLidas = 0
    if ((t as any).staff_unread) {
      for (let i = ord.length - 1; i >= 0 && ord[i].author_type !== 'staff'; i--) if (ord[i].author_type === 'user') naoLidas++
    }
    const mensagens = []
    for (const m of ord) {
      mensagens.push({
        id: m.id,
        autor: m.author_type === 'user' ? 'cliente' : m.author_type === 'staff' ? 'equipe' : 'robo',
        nome: m.author_type === 'user' ? nomeCliente : m.author_type === 'staff' ? (m.author_name || 'Equipe Áion') : 'Assistente Áion',
        texto: m.body,
        criado_em: m.created_at,
        anexos: await anexosAssinados(m.attachments),
      })
    }
    suporte.push({
      id: (t as any).id,
      cliente: nomes.get((t as any).institution_id) || 'Sem escola',
      contato: nomeCliente,
      cargo: (t as any).users?.role || '',
      status: (t as any).status === 'resolved' ? 'resolvida' : 'aberta',
      nao_lidas: naoLidas,
      mensagens,
    })
  }

  return {
    numeros: [
      { rotulo: 'Escolas ativas', valor: String(ativas.count ?? 0) },
      { rotulo: 'Leads novos no mês', valor: String(leadsMes.count ?? 0) },
      { rotulo: 'Mensalidades a receber no mês', valor: brl(totalReceber) },
    ],
    alertas,
    suporte,
  }
}

// ─── entrar ─────────────────────────────────────────────────────────────────
async function entrar(j: any) {
  const email = typeof j.email === 'string' ? j.email.trim().toLowerCase() : ''
  if (!email || email.length > 200) return resp(403, { erro: 'sem_permissao' })
  // só super administradores deste sistema (users.user_type = 'admin_geral'); nunca cria usuário
  const { data: u } = await sb.from('users').select('id,email,full_name,user_type,active').ilike('email', email).eq('user_type', 'admin_geral').maybeSingle()
  if (!u || u.active === false || String(u.email).toLowerCase() !== email) {
    await auditar(null, 'Painel: entrada recusada (não é super administrador)', email)
    return resp(403, { erro: 'sem_permissao' })
  }
  const { data, error } = await sb.auth.admin.generateLink({ type: 'magiclink', email: u.email, options: { redirectTo: `${SITE}/super-admin` } })
  const url = data?.properties?.action_link
  if (error || !url) return resp(500, { erro: 'falha_ao_gerar_link' })
  await auditar(u, 'Painel: link de entrada gerado', email)
  return resp(200, { url })
}

async function auditar(u: { id: string; full_name?: string } | null, action: string, detalhe: string) {
  await sb.from('audit_logs').insert({
    module: 'painel', action, new_value: detalhe.slice(0, 200),
    user_id: u?.id ?? null, user_name: u?.full_name ?? 'Painel ÁION', user_role: 'painel',
  }).then(() => {}, () => {})
}

// ─── suporte_responder ──────────────────────────────────────────────────────
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const limpaNome = (s: string) => s.replace(/[^\w.\- ()À-ÿ]/g, '_').slice(0, 100) || 'arquivo'

async function guardarAnexo(threadId: string, a: any): Promise<{ path?: string; url?: string; nome: string; tipo: string } | null> {
  if (typeof a?.url !== 'string' || !a.url.startsWith('https://')) return null
  const nome = String(a.nome || 'arquivo').slice(0, 120)
  const tipo = String(a.tipo || '').slice(0, 100)
  try {
    // copia o arquivo para a pasta privada daqui: o link do Painel vence, o nosso é assinado na hora de mostrar
    const r = await fetch(a.url)
    const buf = r.ok ? new Uint8Array(await r.arrayBuffer()) : null
    if (buf && buf.length > 0 && buf.length <= MAX_FILE) {
      const path = `painel/${threadId}/${crypto.randomUUID()}-${limpaNome(nome)}`
      const { error } = await sb.storage.from(BUCKET).upload(path, buf, { contentType: tipo || r.headers.get('content-type') || 'application/octet-stream' })
      if (!error) return { path, nome, tipo }
    }
  } catch (_) { /* cai no link original */ }
  return { url: a.url, nome, tipo }
}

async function responder(j: any) {
  const conversa = String(j.conversa || '')
  const texto = typeof j.texto === 'string' ? j.texto.trim() : ''
  const autor = typeof j.autor === 'string' ? j.autor.trim().slice(0, 80) : ''
  const anexosIn = Array.isArray(j.anexos) ? j.anexos.slice(0, 5) : []
  if (!UUID.test(conversa) || !autor || texto.length > 4000 || (!texto && !anexosIn.length)) return resp(400, { erro: 'dados_invalidos' })

  const { data: t } = await sb.from('support_threads').select('id,user_id,institution_id,status').eq('id', conversa).maybeSingle()
  if (!t) return resp(404, { erro: 'conversa_nao_encontrada' })

  const anexos: unknown[] = []
  for (const a of anexosIn) { const g = await guardarAnexo(t.id, a); if (g) anexos.push(g) }

  const { data: m, error } = await sb.from('support_messages').insert({
    thread_id: t.id, author_type: 'staff', author_name: autor, body: texto || '📎 Anexo', attachments: anexos,
  }).select('id').single()
  if (error || !m) return resp(500, { erro: 'falha_ao_gravar' })

  const { data: th } = await sb.from('support_threads').select('user_unread').eq('id', t.id).single()
  await sb.from('support_threads').update({
    user_unread: (th?.user_unread ?? 0) + 1, last_message_at: new Date().toISOString(), staff_unread: false,
  }).eq('id', t.id)

  // mesmo aviso que o sistema já dá hoje (sino + push via gatilho)
  await sb.from('user_notifications').insert({
    user_id: t.user_id, institution_id: t.institution_id, type: 'support_reply',
    title: 'A equipe da Áion respondeu', body: (texto || 'Enviou um anexo').slice(0, 140), url: '/academia?duvidas=1',
  })
  await auditar(null, 'Painel: resposta de suporte enviada', `${autor} → ${t.id}`)
  return resp(200, { ok: true, id: m.id })
}

// ─── entrada ────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method !== 'POST') return negado()
  let j: any
  try {
    const { token } = await req.json()
    j = await conferir(token, SISTEMA)
    // nonce obrigatório e de uso único
    if (typeof j.n !== 'string' || !j.n || j.n.length > 100) return negado()
    const { error } = await sb.from('painel_nonces').insert({ n: j.n })
    if (error) return negado()
    sb.from('painel_nonces').delete().lt('created_at', new Date(Date.now() - 3600 * 1000).toISOString()).then(() => {}, () => {})
  } catch (_) {
    return negado()
  }
  try {
    switch (j.acao) {
      case 'resumo': return resp(200, await resumo())
      case 'entrar': return await entrar(j)
      case 'suporte_responder': return await responder(j)
      default: return resp(400, { erro: 'acao_invalida' })
    }
  } catch (e) {
    console.error('[painel]', (e as Error).message)
    return resp(500, { erro: 'erro_interno' })
  }
})
