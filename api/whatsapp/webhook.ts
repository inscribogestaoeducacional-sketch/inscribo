import type { VercelRequest, VercelResponse } from '@vercel/node'
import { createClient } from '@supabase/supabase-js'
import { fillHorario } from '../_lib/workingHours.js'
import * as crypto from 'crypto'
// Disable body-parser — raw buffer needed for HMAC-SHA256 validation
export const config = {
  api: { bodyParser: false },
}

async function getWAConfig() {
  const supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
  const { data } = await supabase
    .from('platform_settings')
    .select('key, value')
    .in('key', ['wa_access_token', 'wa_verify_token', 'wa_app_secret', 'wa_waba_id'])
  const cfg: Record<string, string> = {}
  data?.forEach((r: any) => { cfg[r.key] = r.value })
  return {
    accessToken:  cfg['wa_access_token']  || process.env.WA_ACCESS_TOKEN  || '',
    verifyToken:  cfg['wa_verify_token']  || process.env.WA_VERIFY_TOKEN  || '',
    appSecret:    cfg['wa_app_secret']    || process.env.WA_APP_SECRET    || '',
    wabaId:       cfg['wa_waba_id']       || '',
  }
}

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

const GRAPH_URL = 'https://graph.facebook.com/v25.0'

// ── Central de notificações (ETAPA 2): registro dos eventos de conexão ──────
// Guarda em whatsapp_connection_events o que a Meta já manda (account_update,
// qualidade do número, falha de envio). Só registro: o aviso de queda vem da
// conferência a cada 10 min (edge whatsapp-health-check). Nunca derruba nem
// atrasa o processamento — se a função do banco ainda não existir, só loga.
// Payloads de webhook não trazem token; mesmo assim só os campos abaixo vão.
const CONNECTION_EVENT_KEYS = ['event', 'phone_number', 'display_phone_number', 'current_limit', 'old_limit',
  'requested_verified_name', 'decision', 'ban_info', 'restriction_info', 'violation_info', 'lock_info'] as const
async function logConnectionEvent(
  phoneNumberId: string | null, wabaId: string | null, eventType: string, status: string | null, details: Record<string, unknown>,
) {
  try {
    const { error } = await supabase.rpc('whatsapp_connection_event_log', {
      p_phone_number_id: phoneNumberId, p_waba_id: wabaId, p_event_type: eventType, p_status: status, p_details: details,
    })
    if (error) console.warn('[connection-event] não registrado:', error.message)
  } catch (e) {
    console.warn('[connection-event] não registrado:', e)
  }
}
const pickConnectionDetails = (v: Record<string, unknown> | undefined) =>
  Object.fromEntries(CONNECTION_EVENT_KEYS.filter(k => v?.[k] !== undefined).map(k => [k, v![k]]))

// Item A — janela de "reabertura silenciosa": se o cliente manda mensagem
// nova dentro desse intervalo após a conversa ter sido fechada (encerrada
// pelo atendente ou pelo bot, ver whatsapp_conversations.closed_at), reabre
// pro mesmo atendente sem repetir boas-vindas/menu. Passado esse intervalo,
// comportamento normal de atendimento novo.
const REOPEN_RECENT_WINDOW_MS = 2 * 60 * 60 * 1000 // 2 horas

const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker', 'voice'] as const
type MediaType = (typeof MEDIA_TYPES)[number]

// ── Read raw body buffer (required for HMAC before JSON.parse) ───────────────
async function readRawBody(req: VercelRequest): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    )
    req.on('end',   () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// ── Send automatic text message via Meta Cloud API ───────────────────────────
// Liga/desliga por automação (Configurações > WhatsApp > Automações).
// Chave ausente = ligada. 'robo' e 'avaliacao' continuam em bot_enabled e
// satisfaction_survey_enabled; as demais ficam em whatsapp_flows.automations.
function autoOn(flow: any, key: string): boolean {
  return flow?.automations?.[key] !== false
}

// Configuração da avaliação (whatsapp_flows.survey_config). Tudo opcional:
// o que faltar usa o padrão, que mantém o comportamento de antes.
type SurveyCfg = {
  buttons: [string, string, string]; thanks: string; ask_comment: boolean
  comment_question: string; comment_thanks: string; valid_hours: number; other_reply: 'reabrir' | 'repetir'
}
const SURVEY_DEFAULTS: SurveyCfg = {
  buttons: ['😞 Ruim', '😐 Regular', '😊 Ótimo'],
  thanks: 'Obrigado pelo seu feedback! 🙏 Estamos sempre buscando melhorar nosso atendimento.',
  ask_comment: false,
  comment_question: 'O que podemos melhorar no nosso atendimento?',
  comment_thanks: 'Obrigado por contar! Vamos usar o seu comentário para melhorar. 🙏',
  valid_hours: 48,
  other_reply: 'reabrir',
}
function surveyCfg(raw: any): SurveyCfg {
  const r = (raw && typeof raw === 'object') ? raw : {}
  const btn = Array.isArray(r.buttons) && r.buttons.length === 3
    ? (r.buttons.map((t: any, i: number) => (String(t || '').trim().slice(0, 20) || SURVEY_DEFAULTS.buttons[i])) as [string, string, string])
    : SURVEY_DEFAULTS.buttons
  const vh = Number(r.valid_hours)
  return {
    buttons: btn,
    thanks: String(r.thanks || '').trim() || SURVEY_DEFAULTS.thanks,
    ask_comment: r.ask_comment === true,
    comment_question: String(r.comment_question || '').trim() || SURVEY_DEFAULTS.comment_question,
    comment_thanks: String(r.comment_thanks || '').trim() || SURVEY_DEFAULTS.comment_thanks,
    valid_hours: vh > 0 && vh <= 720 ? vh : SURVEY_DEFAULTS.valid_hours,
    other_reply: r.other_reply === 'repetir' ? 'repetir' : 'reabrir',
  }
}

// Horário de atendimento: no modo 'individual' a escola está aberta quando ALGUM
// atendente está no próprio horário; sem horários individuais cadastrados (ou no
// modo 'general') vale o horário único da escola, como sempre.
const DAY_KEYS_SCHED = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const toMinSched = (t: string | null | undefined) => { const [h, m] = String(t || '0:0').split(':').map(Number); return h * 60 + (m || 0) }
function attendantInOwnHours(u: any, day: string, cur: number): boolean {
  return !!(u?.working_hours_start && u?.working_hours_end && (u.working_days || []).includes(day)
    && cur >= toMinSched(u.working_hours_start) && cur <= toMinSched(u.working_hours_end))
}
async function scheduleOpen(flow: any, institutionId: string, defaultTz: string): Promise<boolean> {
  const tz  = flow?.timezone || defaultTz
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: tz }))
  const day = DAY_KEYS_SCHED[now.getDay()]
  const cur = now.getHours() * 60 + now.getMinutes()
  const sp = await activeSpecialDate(flow, institutionId, tz)
  if (sp && specialClosedNow(sp, tz)) return false
  if (flow?.schedule_mode === 'individual') {
    const { data } = await supabase.from('users')
      .select('active, working_days, working_hours_start, working_hours_end').eq('institution_id', institutionId)
    const staff = (data || []).filter((u: any) => u.active !== false && u.working_hours_start && u.working_hours_end && (u.working_days || []).length)
    if (staff.length) return staff.some((u: any) => attendantInOwnHours(u, day, cur))
  }
  return ((flow?.working_days as string[]) ?? []).includes(day)
    && cur >= toMinSched(flow?.working_start || '08:00') && cur <= toMinSched(flow?.working_end || '18:00')
}

// ── Feriados e datas especiais (whatsapp_special_dates) ──────────────────────
// 'closed' = escola fechada o dia todo; 'reduced' = atende só até reduced_end.
// mode: before_robot (avisa e o robô segue), only_message (avisa e o robô não
// atende), after_robot (o aviso vai no lugar da mensagem de "fora do horário"
// quando o robô passa para a equipe).
type SpecialDate = {
  id: string; name: string; date_start: string; date_end: string | null; repeat_yearly: boolean
  day_type: 'closed' | 'reduced'; reduced_end: string | null; mode: 'before_robot' | 'only_message' | 'after_robot'; message: string
}
async function activeSpecialDate(flow: any, institutionId: string, tz: string): Promise<SpecialDate | null> {
  try {
    if (!autoOn(flow, 'data_especial')) return null
    const { data } = await supabase.from('whatsapp_special_dates').select('*').eq('institution_id', institutionId).eq('active', true)
    if (!data?.length) return null
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: tz }))
    const today = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate()
    const tMd = (now.getMonth() + 1) * 100 + now.getDate()
    const ymd = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return y * 10000 + m * 100 + dd }
    const md  = (d: string) => { const [, m, dd] = d.split('-').map(Number); return m * 100 + dd }
    for (const d of data as SpecialDate[]) {
      const end = d.date_end || d.date_start
      if (d.repeat_yearly) {
        const sM = md(d.date_start), eM = md(end)
        if (sM <= eM ? (tMd >= sM && tMd <= eM) : (tMd >= sM || tMd <= eM)) return d
      } else if (today >= ymd(d.date_start) && today <= ymd(end)) return d
    }
  } catch (e) { console.error('[special_dates]', e) }
  return null
}
function specialClosedNow(sp: SpecialDate, tz: string): boolean {
  if (sp.day_type !== 'reduced') return true
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: tz }))
  return (now.getHours() * 60 + now.getMinutes()) > toMinSched(sp.reduced_end || '12:00')
}
// O aviso sai uma vez por dia por cliente (não repete a cada mensagem dele).
async function sentSpecialRecently(institutionId: string, remoteJid: string): Promise<boolean> {
  const { data } = await supabase.from('whatsapp_messages').select('id')
    .eq('institution_id', institutionId).eq('remote_jid', remoteJid).eq('automation', 'data_especial')
    .gte('created_at', new Date(Date.now() - 18 * 3600_000).toISOString()).limit(1)
  return !!data?.length
}
// Mesmo destino de "fora do horário": grupo (rodízio) → atendente fixo → fila sem dono.
async function assignOffHoursFallback(flow: any, institutionId: string, remoteJid: string, why: string): Promise<void> {
  let assigneeId: string | null = null
  let assigneeName: string | null = null
  if (flow.timeout_group_id) {
    const { data: group } = await supabase.from('whatsapp_groups').select('*').eq('id', flow.timeout_group_id).maybeSingle()
    if (group?.member_ids?.length) {
      const availableSet = await getAvailableMemberIds(group.member_ids)
      const availableIds = group.member_ids.filter((id: string) => availableSet.has(id))
      if (availableIds.length) {
        const nextIndex = ((group.last_assigned_index ?? -1) + 1) % availableIds.length
        assigneeId = availableIds[nextIndex]
        const { data: u } = await supabase.from('users').select('full_name').eq('id', assigneeId as string).maybeSingle()
        assigneeName = (u as any)?.full_name || null
        await supabase.from('whatsapp_groups').update({ last_assigned_index: nextIndex }).eq('id', flow.timeout_group_id)
      }
    }
  }
  if (!assigneeId && flow.timeout_assignee_id) {
    assigneeId = flow.timeout_assignee_id
    const { data: u } = await supabase.from('users').select('full_name').eq('id', assigneeId as string).maybeSingle()
    assigneeName = (u as any)?.full_name || flow.timeout_assignee_name || null
  }
  await supabase.from('whatsapp_conversations')
    .update({ status: assigneeId ? 'open' : 'waiting', bot_active: false, assigned_user_id: assigneeId, assigned_user_name: assigneeName, last_message_at: new Date().toISOString() })
    .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
  await supabase.from('whatsapp_conversation_events').insert({
    institution_id: institutionId, remote_jid: remoteJid, event_type: 'assignment',
    description: `${why}: atribuído a ${assigneeName || 'fila geral (sem responsável configurado)'}`,
  })
}

// `automation` marca o tipo do envio (robo, fora_horario, almoco, avaliacao...)
// para o Histórico de envios automáticos.
async function sendAutoMessage(
  institutionId: string,
  to:            string,
  text:          string,
  automation:    string = 'robo'
): Promise<void> {
  try {
    const { data: phone } = await supabase
      .from('whatsapp_phone_numbers')
      .select('phone_number_id')
      .eq('institution_id', institutionId)
      .eq('is_active', true)
      .single()

    const waConfig = await getWAConfig()
    if (!phone?.phone_number_id || !waConfig.accessToken) return

    const resp = await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
      method:  'POST',
      headers: {
        'Authorization': `Bearer ${waConfig.accessToken}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text },
      }),
    })

    if (resp.ok) {
      const d    = await resp.json()
      const wamid = d.messages?.[0]?.id
      const { data: conv } = await supabase
        .from('whatsapp_conversations')
        .select('first_response_at, id')
        .eq('remote_jid', to)
        .eq('institution_id', institutionId)
        .single()
      if (conv && !conv.first_response_at) {
        await supabase
          .from('whatsapp_conversations')
          .update({ first_response_at: new Date().toISOString() })
          .eq('id', conv.id)
      }
      await supabase.from('whatsapp_messages').insert({
        institution_id: institutionId,
        remote_jid:     to,
        message_id:     wamid,
        instance_name:  'cloud-api',
        content:        text,
        message_type:   'text',
        from_me:        true,
        contact_name:   '_bot_',
        is_bot_message: true,
        automation,
        status:         'sent',
        direction:      'outbound',
        timestamp:      new Date().toISOString(),
      })
    }
  } catch (e) {
    console.error('❌ sendAutoMessage error:', e)
  }
}

// ── Disponibilidade manual (toggle no TopBar) ────────────────────────────────
// Retorna o subconjunto de memberIds com users.is_available !== false.
// Usado por toda seleção round-robin de grupo (timeout_group_id) — nunca
// atribui conversa a quem marcou "Ausente". Não mexe em conversas já
// atribuídas a alguém que ficou ausente depois.
async function getAvailableMemberIds(memberIds: string[]): Promise<Set<string>> {
  if (!memberIds.length) return new Set()
  const { data } = await supabase.from('users').select('id, is_available').in('id', memberIds)
  return new Set((data || []).filter((u: any) => u.is_available !== false).map((u: any) => u.id))
}

// ── Send interactive menu (buttons ≤3 / list 4-10) via Meta Cloud API ────────
async function sendInteractiveMenu(
  institutionId: string,
  to:            string,
  headerText:    string,
  bodyText:      string,
  options:       Array<{ text: string }>
): Promise<void> {
  const fallbackText = [headerText, options.map((o, i) => `${i + 1}. ${o.text}`).join('\n')]
    .filter(Boolean).join('\n\n')
  try {
    const { data: phone } = await supabase
      .from('whatsapp_phone_numbers')
      .select('phone_number_id')
      .eq('institution_id', institutionId)
      .eq('is_active', true)
      .single()

    const waConfig = await getWAConfig()
    if (!phone?.phone_number_id || !waConfig.accessToken) {
      if (fallbackText.trim()) await sendAutoMessage(institutionId, to, fallbackText)
      return
    }

    const count = Math.min(options.length, 10)
    let interactive: any

    if (count <= 3) {
      interactive = {
        type: 'button',
        body: { text: (bodyText || headerText).slice(0, 1024) },
        action: {
          buttons: options.slice(0, 3).map((o, i) => ({
            type: 'reply',
            reply: { id: `opt_${i}`, title: o.text.slice(0, 20) },
          })),
        },
      }
      if (headerText && bodyText && headerText !== bodyText) {
        interactive.header = { type: 'text', text: headerText.slice(0, 60) }
      }
    } else {
      interactive = {
        type: 'list',
        body: { text: (bodyText || headerText).slice(0, 1024) },
        action: {
          button: 'Ver opções',
          sections: [{
            title: 'Opções',
            rows: options.slice(0, 10).map((o, i) => ({
              id: `opt_${i}`,
              title: o.text.slice(0, 24),
            })),
          }],
        },
      }
      if (headerText && bodyText && headerText !== bodyText) {
        interactive.header = { type: 'text', text: headerText.slice(0, 60) }
      }
    }

    const resp = await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${waConfig.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type:    'individual',
        to,
        type:              'interactive',
        interactive,
      }),
    })

    if (resp.ok) {
      const d     = await resp.json()
      const wamid = d.messages?.[0]?.id
      await supabase.from('whatsapp_messages').insert({
        institution_id: institutionId,
        remote_jid:     to,
        message_id:     wamid,
        instance_name:  'cloud-api',
        content:        fallbackText,
        message_type:   'interactive',
        from_me:        true,
        contact_name:   '_bot_',
        is_bot_message: true,
        automation:     'robo',
        status:         'sent',
        direction:      'outbound',
        timestamp:      new Date().toISOString(),
      })
    } else {
      console.error('[sendInteractiveMenu] Meta error:', await resp.text())
      if (fallbackText.trim()) await sendAutoMessage(institutionId, to, fallbackText)
    }
  } catch (e) {
    console.error('❌ sendInteractiveMenu error:', e)
    try { if (fallbackText.trim()) await sendAutoMessage(institutionId, to, fallbackText) } catch {}
  }
}

// ── Grupos Escolares: WhatsApp compartilhado (pré-roteamento) ───────────────
// Versões de sendAutoMessage/sendInteractiveMenu que buscam as credenciais em
// whatsapp_phone_numbers por school_group_id em vez de institution_id — usadas
// SÓ enquanto o contato ainda não escolheu a unidade (nenhuma institution real
// resolvida ainda). De propósito não gravam em whatsapp_messages: ainda não
// existe uma conversa de uma institution real pra anexar a mensagem. O rastro
// dessa fase fica só no whatsapp_conversations de pré-roteamento
// (institution_id NULL + school_group_id preenchido).
async function sendGroupAutoMessage(schoolGroupId: string, to: string, text: string): Promise<void> {
  try {
    const { data: phone } = await supabase
      .from('whatsapp_phone_numbers')
      .select('phone_number_id')
      .eq('school_group_id', schoolGroupId)
      .eq('is_active', true)
      .single()
    const waConfig = await getWAConfig()
    if (!phone?.phone_number_id || !waConfig.accessToken) return
    await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${waConfig.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
    })
  } catch (e) {
    console.error('❌ sendGroupAutoMessage error:', e)
  }
}

async function sendGroupInteractiveMenu(
  schoolGroupId: string,
  to:            string,
  headerText:    string,
  bodyText:      string,
  options:       Array<{ text: string }>
): Promise<void> {
  const fallbackText = [headerText, options.map((o, i) => `${i + 1}. ${o.text}`).join('\n')]
    .filter(Boolean).join('\n\n')
  try {
    const { data: phone } = await supabase
      .from('whatsapp_phone_numbers')
      .select('phone_number_id')
      .eq('school_group_id', schoolGroupId)
      .eq('is_active', true)
      .single()
    const waConfig = await getWAConfig()
    if (!phone?.phone_number_id || !waConfig.accessToken) {
      if (fallbackText.trim()) await sendGroupAutoMessage(schoolGroupId, to, fallbackText)
      return
    }

    const count = Math.min(options.length, 10)
    let interactive: any
    if (count <= 3) {
      interactive = {
        type: 'button',
        body: { text: (bodyText || headerText).slice(0, 1024) },
        action: {
          buttons: options.slice(0, 3).map((o, i) => ({
            type: 'reply',
            reply: { id: `opt_${i}`, title: o.text.slice(0, 20) },
          })),
        },
      }
      if (headerText && bodyText && headerText !== bodyText) {
        interactive.header = { type: 'text', text: headerText.slice(0, 60) }
      }
    } else {
      interactive = {
        type: 'list',
        body: { text: (bodyText || headerText).slice(0, 1024) },
        action: {
          button: 'Ver opções',
          sections: [{
            title: 'Opções',
            rows: options.slice(0, 10).map((o, i) => ({
              id: `opt_${i}`,
              title: o.text.slice(0, 24),
            })),
          }],
        },
      }
      if (headerText && bodyText && headerText !== bodyText) {
        interactive.header = { type: 'text', text: headerText.slice(0, 60) }
      }
    }

    const resp = await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${waConfig.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type:    'individual',
        to,
        type:              'interactive',
        interactive,
      }),
    })

    if (!resp.ok) {
      console.error('[sendGroupInteractiveMenu] Meta error:', await resp.text())
      if (fallbackText.trim()) await sendGroupAutoMessage(schoolGroupId, to, fallbackText)
    }
  } catch (e) {
    console.error('❌ sendGroupInteractiveMenu error:', e)
    try { if (fallbackText.trim()) await sendGroupAutoMessage(schoolGroupId, to, fallbackText) } catch {}
  }
}

// Resolve o institution_id real a partir de uma mensagem chegada no WhatsApp
// compartilhado de um school_group. Retorna o institution_id quando resolvido
// (conversa já existente em alguma unidade do grupo, OU o contato acabou de
// responder o menu de unidade com uma opção mapeada) — nesse caso o chamador
// deixa o resto do webhook seguir 100% inalterado, idêntico ao caminho de
// telefone dedicado a uma escola. Retorna null quando ainda não dá pra
// resolver — a função já cuidou de mandar a mensagem/menu necessária, o
// chamador só responde 200 e para.
//
// Suporta apenas os tipos de nó 'start' / 'message' / 'menu' no bot_flow do
// grupo — os demais (transfer/action/lead/condition/...) não fazem sentido
// antes de a unidade ser resolvida, já que dependem de uma institution real
// (usuários, tags, leads etc. são todos escopados por institution_id).
async function resolveOrRouteGroupSharedContact(
  schoolGroupId: string,
  value:         any
): Promise<string | null> {
  const msg = value.messages?.[0]
  if (!msg) return null // status update etc. sem mensagem — nada pra rotear

  const rawJid = (msg.from as string || '')
    .replace(/@s\.whatsapp\.net$/, '')
    .replace(/@g\.us$/, '')
  if (!rawJid || rawJid.includes('@')) return null
  const remoteJid = normalizePhone(rawJid)

  // 1. Essa pessoa já tem conversa em alguma unidade do grupo? Já foi
  //    triada antes — continua na mesma unidade, sem perguntar de novo.
  const { data: groupInstitutions } = await supabase
    .from('institutions')
    .select('id')
    .eq('school_group_id', schoolGroupId)
  const groupInstIds = (groupInstitutions || []).map((i: any) => i.id)

  if (groupInstIds.length) {
    const { data: existingRows } = await supabase
      .from('whatsapp_conversations')
      .select('institution_id')
      .eq('remote_jid', remoteJid)
      .in('institution_id', groupInstIds)
      .limit(1)
    if (existingRows?.length) return existingRows[0].institution_id
  }

  // 2. Contato novo pro número compartilhado — roda o mini-fluxo de menu do
  //    grupo (fonte: whatsapp_flows.school_group_id).
  const { data: groupFlow } = await supabase
    .from('whatsapp_flows')
    .select('bot_flow, bot_enabled, is_active')
    .eq('school_group_id', schoolGroupId)
    .maybeSingle()

  const bf = groupFlow?.bot_flow as { nodes: any[]; edges: any[] } | null
  if (!groupFlow?.is_active || !groupFlow?.bot_enabled || !bf?.nodes?.length) {
    console.log('[group-flow] sem fluxo de menu ativo pro grupo:', schoolGroupId)
    return null
  }

  const { data: groupRow } = await supabase
    .from('school_groups')
    .select('menu_institution_map')
    .eq('id', schoolGroupId)
    .maybeSingle()
  const menuMap: Array<{ option_index: number; institution_id: string }> = groupRow?.menu_institution_map || []

  const msgType = msg.type as string
  const text = msg.text?.body || ''
  let interactiveChoiceId = ''
  if (msgType === 'interactive') {
    const ia = msg.interactive
    if (ia?.type === 'button_reply') interactiveChoiceId = ia.button_reply?.id || ''
    else if (ia?.type === 'list_reply') interactiveChoiceId = ia.list_reply?.id || ''
  }

  // Placeholder de conversa (institution_id NULL) — só existe pra rastrear
  // bot_current_node/bot_variables até a unidade ser resolvida. Mesmo padrão
  // já usado pelo Inbox Áion (institution_id NULL + is_aion_inbox).
  const { data: placeholder } = await supabase
    .from('whatsapp_conversations')
    .select('id, bot_current_node, bot_variables')
    .is('institution_id', null)
    .eq('school_group_id', schoolGroupId)
    .eq('remote_jid', remoteJid)
    .maybeSingle()

  let conversationId = placeholder?.id as string | undefined
  let currentNodeId  = placeholder?.bot_current_node || 'start'
  let variables: Record<string, string> = (placeholder?.bot_variables as any) || {}

  if (!conversationId) {
    const { data: created } = await supabase
      .from('whatsapp_conversations')
      .insert({
        institution_id:   null,
        school_group_id:  schoolGroupId,
        remote_jid:       remoteJid,
        status:           'waiting',
        last_message:     text || `[${msgType}]`,
        last_message_at:  new Date().toISOString(),
      })
      .select('id')
      .maybeSingle()
    conversationId = created?.id
  }

  const findNode = (id: string) => bf.nodes.find((n: any) => n.id === id)
  const edgesFrom = (fromId: string): any[] => bf.edges.filter((e: any) => (e.fromNodeId ?? e.from) === fromId)
  const nextId = (e: any): string => e.toNodeId ?? e.to

  let current = findNode(currentNodeId)
  if (!current) {
    current = bf.nodes.find((n: any) => n.type === 'start')
    currentNodeId = current?.id ?? 'start'
  }

  const persist = async () => {
    if (conversationId) {
      await supabase.from('whatsapp_conversations')
        .update({ bot_current_node: currentNodeId, bot_variables: variables })
        .eq('id', conversationId)
    }
  }

  // Já mandamos o menu e essa mensagem é a resposta — resolve a unidade.
  if (current?.type === 'menu' && variables[`__menu_sent_${currentNodeId}`]) {
    const options = current.data?.options || []
    let optIdx = -1
    if (/^opt_\d+$/.test(interactiveChoiceId)) {
      const parsed = parseInt(interactiveChoiceId.replace('opt_', ''), 10)
      if (parsed >= 0 && parsed < options.length) optIdx = parsed
    }
    if (optIdx < 0) {
      const choice = parseInt(text.trim(), 10)
      if (!isNaN(choice)) optIdx = options.findIndex((o: any, i: number) => (o.number ?? i + 1) === choice)
    }

    const mapped = optIdx >= 0 ? menuMap.find(m => m.option_index === optIdx) : undefined
    if (mapped?.institution_id) {
      return mapped.institution_id
    }

    // Opção inválida ou sem unidade mapeada pra essa opção — reenvia o menu.
    const menuHeader = current.data?.menuText || current.data?.text || 'Escolha uma opção:'
    await sendGroupAutoMessage(schoolGroupId, remoteJid, 'Não entendi sua resposta 😊 Por favor escolha uma das opções abaixo:')
    await sendGroupInteractiveMenu(schoolGroupId, remoteJid, menuHeader, menuHeader, options)
    await persist()
    return null
  }

  // Ainda não chegou no nó de menu — anda pelos nós (start/message) até
  // achar um 'menu' e mandar as opções.
  let guard = 10
  while (current && guard-- > 0) {
    if (current.type === 'start') {
      const nexts = edgesFrom(current.id)
      if (!nexts.length) { current = null; break }
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }
    if (current.type === 'message') {
      if (current.data?.text) await sendGroupAutoMessage(schoolGroupId, remoteJid, current.data.text)
      const nexts = edgesFrom(current.id)
      if (!nexts.length) { current = null; break }
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }
    if (current.type === 'menu') {
      const options = current.data?.options || []
      const menuHeader = current.data?.menuText || current.data?.text || 'Escolha uma opção:'
      await sendGroupInteractiveMenu(schoolGroupId, remoteJid, menuHeader, menuHeader, options)
      variables[`__menu_sent_${current.id}`] = '1'
      currentNodeId = current.id
      await persist()
      return null
    }
    console.warn('[group-flow] tipo de nó não suportado no pré-roteamento:', current.type)
    current = null
  }

  return null
}

// Envia a avaliação ao encerrar a conversa, se a escola ligou. Usado por TODO caminho que
// encerra pelo robô (bloco "Fim" e ação "encerrar conversa"), com os botões configurados.
async function sendSurveyIfEnabled(institutionId: string, remoteJid: string): Promise<void> {
  const { data: flowCfg } = await supabase
    .from('whatsapp_flows')
    .select('satisfaction_survey_enabled, satisfaction_message, survey_config')
    .eq('institution_id', institutionId)
    .maybeSingle()
  if (!flowCfg?.satisfaction_survey_enabled) return
  const surveyMsg = (flowCfg.satisfaction_message as string) || 'Como você avalia nosso atendimento hoje? Seu feedback é muito importante para nós! 😊'
  await sendSatisfactionSurvey(institutionId, remoteJid, surveyMsg, surveyCfg((flowCfg as any).survey_config).buttons)
}

// ── Send satisfaction survey buttons via Meta Cloud API ─────────────────────
async function sendSatisfactionSurvey(institutionId: string, remoteJid: string, message: string, buttons: [string, string, string] = SURVEY_DEFAULTS.buttons): Promise<void> {
  try {
    const { data: phone } = await supabase
      .from('whatsapp_phone_numbers').select('phone_number_id')
      .eq('institution_id', institutionId).eq('is_active', true).single()
    const waConfig = await getWAConfig()
    if (!phone?.phone_number_id || !waConfig.accessToken) return
    const resp = await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${waConfig.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual', to: remoteJid, type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: message.slice(0, 1024) },
          action: {
            buttons: [
              { type: 'reply', reply: { id: 'survey_1', title: buttons[0] } },
              { type: 'reply', reply: { id: 'survey_2', title: buttons[1] } },
              { type: 'reply', reply: { id: 'survey_3', title: buttons[2] } },
            ],
          },
        },
      }),
    })
    if (resp.ok) {
      const d = await resp.json()
      await supabase.from('whatsapp_messages').insert({
        institution_id: institutionId, remote_jid: remoteJid, message_id: d.messages?.[0]?.id,
        instance_name: 'cloud-api', content: message, message_type: 'interactive',
        from_me: true, contact_name: '_bot_', is_bot_message: true, automation: 'avaliacao', status: 'sent', direction: 'outbound',
        timestamp: new Date().toISOString(),
      })
      // Base do "Lembrete da avaliação" (serviço whatsapp-followups).
      await supabase.from('whatsapp_conversations').update({ survey_sent_at: new Date().toISOString() })
        .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
    }
  } catch (e) { console.error('❌ sendSatisfactionSurvey error:', e) }
}

// ── Fetch media from Meta, upload to Supabase Storage, return public URL ─────
// Falls back to the temporary Meta URL if download/upload fails.
async function resolveMediaUrl(
  mediaId:       string,
  institutionId: string,
  mimeType:      string
): Promise<string | null> {
  const waConfig = await getWAConfig()
  if (!waConfig.accessToken || !mediaId) return null

  try {
    // 1. Get media metadata (temporary download URL)
    const metaRes = await fetch(`${GRAPH_URL}/${mediaId}`, {
      headers: { 'Authorization': `Bearer ${waConfig.accessToken}` },
      signal:  AbortSignal.timeout(5_000),
    })
    if (!metaRes.ok) return null

    const meta    = await metaRes.json()
    const tempUrl = meta.url as string | undefined
    if (!tempUrl) return null

    // 2. Download binary (skip files > 10 MB to stay within function timeout)
    const dlRes = await fetch(tempUrl, {
      headers: { 'Authorization': `Bearer ${waConfig.accessToken}` },
      signal:  AbortSignal.timeout(20_000),
    })
    if (!dlRes.ok) return tempUrl

    const buffer = Buffer.from(await dlRes.arrayBuffer())
    if (buffer.length > 10 * 1024 * 1024) {
      // Too large for inline processing — return temporary URL as fallback
      return tempUrl
    }

    // 3. Upload to Supabase Storage (permanent URL)
    const ext         = mimeType.split('/')[1]?.split(';')[0]?.replace('jpeg', 'jpg') || 'bin'
    const storagePath = `${institutionId}/${Date.now()}_${mediaId}.${ext}`

    const { error: uploadErr } = await supabase.storage
      .from('whatsapp-media')
      .upload(storagePath, buffer, { contentType: mimeType, upsert: false })

    if (uploadErr) {
      console.error('❌ Storage upload error:', uploadErr.message)
      return tempUrl // fallback
    }

    const { data: { publicUrl } } = supabase.storage
      .from('whatsapp-media')
      .getPublicUrl(storagePath)

    return publicUrl
  } catch (e) {
    console.error('❌ resolveMediaUrl error:', e)
    return null
  }
}

// ── Auto-link lead by phone number ───────────────────────────────────────────
async function autoLinkLead(institutionId: string, remoteJid: string): Promise<void> {
  try {
    const rawPhone       = remoteJid.replace(/@.*/, '')    // strip @s.whatsapp.net
    const normalizedPhone = normalizePhone(rawPhone)        // 13-digit BR format
    const noCode         = rawPhone.startsWith('55') ? rawPhone.slice(2) : rawPhone
    console.log('[LINK] buscando lead por:', normalizedPhone)

    // Try phone variants: raw, with 55, with +55, without country code
    const { data: lead } = await supabase
      .from('leads')
      .select('id')
      .eq('institution_id', institutionId)
      .or(
        [
          `phone.eq.${rawPhone}`,
          `phone.eq.55${noCode}`,
          `phone.eq.+55${noCode}`,
          `phone.eq.${noCode}`,
        ].join(',')
      )
      .limit(1)
      .maybeSingle()
    console.log('[LINK] lead encontrado:', lead?.id)

    if (lead?.id) {
      await supabase
        .from('whatsapp_conversations')
        .update({ lead_id: lead.id })
        .eq('institution_id', institutionId)
        .eq('remote_jid', remoteJid)
        .is('lead_id', null) // only update if not yet linked
      // Use normalized phone to match what upsertContact stores
      await supabase
        .from('whatsapp_contacts')
        .update({ lead_id: lead.id, type: 'lead' })
        .eq('institution_id', institutionId)
        .eq('phone', normalizedPhone)
    }
  } catch (e) {
    console.error('❌ autoLinkLead error:', e)
  }
}

// Normalizes a Meta Cloud API wa_id (already E.164 without '+').
// Brazilian numbers from Meta always include country code 55; non-Brazilian numbers
// (US +1, Portugal +351, UK +44, etc.) arrive with their own country code and must
// NOT be modified — prepending 55 would corrupt them.
function normalizePhone(raw: string): string {
  let digits = raw.replace(/\D/g, '')

  // Brazilian number already has country code: 55 + DDD(2) + [9] + local(8) = 12-13 digits
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    // Old 8-digit local format: insert the 9th digit after DDD — ONLY for
    // mobiles (local starts with 6-9). Landlines (2-5) never got a 9: the
    // invented number doesn't exist and every send to it failed (Escola
    // Semear case). Same rule as src/lib/phone.ts and normalize_phone_br().
    if (digits.length === 12 && digits[4] >= '6' && digits[4] <= '9') {
      digits = digits.slice(0, 4) + '9' + digits.slice(4)
    }
    return digits
  }

  // Any other number: already international (Meta always sends full E.164).
  // Return unchanged — do NOT prepend 55.
  console.log('[NORMALIZE]', 'raw:', raw, 'result:', digits, 'length:', digits.length)
  return digits
}

// Normaliza telefone digitado livremente por um humano (ex: campo "Telefone"
// do nó de contato no FlowEditor) — pode ou não vir com o "55" na frente,
// pode ou não ter o 9º dígito. Diferente de normalizePhone() acima, que
// assume DDI já presente (payload vindo da própria Meta) e por isso nunca
// prefixa 55 sozinha. Mesma lógica de src/lib/phone.ts:normalizeBrazilianInput,
// duplicada aqui pelo mesmo motivo de normalizePhone já ser local a este
// arquivo — api/ não importa de src/lib neste projeto.
function normalizeBrazilianInput(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    return normalizePhone(digits)
  }
  if (digits.length === 10 || digits.length === 11) {
    return normalizePhone(`55${digits}`)
  }
  return digits
}

// ── Create / update contact record ───────────────────────────────────────────
async function upsertContact(
  institutionId: string,
  remoteJid:     string,
  name:          string,
  profilePicUrl?: string
): Promise<void> {
  console.log('[UPSERT] iniciando para:', remoteJid, institutionId)
  try {
    const rawPhone = remoteJid.replace(/@.*/, '')
    // normalizeBrazilianInput (não normalizePhone) — normalizePhone assume
    // que o DDI já está presente e devolve os dígitos crus sem prefixar 55
    // quando não está, o que geraria uma chave diferente da que
    // normalize_phone_br() (função Postgres usada pelo trigger
    // sync_contact_from_conversation) geraria pro mesmo número real, caso
    // o wa_id chegue sem DDI por algum motivo — mesma classe de bug que já
    // causou 425 grupos de contato duplicados (ver
    // 20260821020000_fix_sync_contact_phone_normalization.sql).
    const phone = normalizeBrazilianInput(rawPhone)
    console.log('[UPSERT] phone normalizado:', phone)

    // Upsert real (ON CONFLICT institution_id+phone — mesma constraint usada
    // pelo trigger SQL) em vez do SELECT-then-INSERT/UPDATE manual que havia
    // aqui antes: esse check-then-write tinha uma janela de corrida — duas
    // mensagens quase simultâneas do mesmo contato NOVO podiam ambas ler
    // "não existe" e tentar INSERT; a segunda batia na constraint única e
    // falhava silenciosamente (log apenas), perdendo nome/foto daquele
    // evento.
    //
    // `type` fica de fora do payload de propósito: em INSERT, a coluna usa o
    // DEFAULT 'unknown' (20260521000004_contact_types.sql); em UPDATE
    // (conflito), como `type` não está no payload ele não entra no SET,
    // então o type já setado manualmente por um agente nunca é sobrescrito —
    // mesmo comportamento seletivo que o UPDATE manual tinha, e o mesmo que
    // o ON CONFLICT DO UPDATE do trigger SQL já faz (também nunca toca type).
    const { error } = await supabase
      .from('whatsapp_contacts')
      .upsert(
        {
          institution_id: institutionId,
          phone,
          name,
          updated_at:     new Date().toISOString(),
          ...(profilePicUrl ? { profile_picture_url: profilePicUrl } : {}),
        },
        { onConflict: 'institution_id,phone' }
      )
    if (error) throw error
    console.log('[UPSERT DETAIL] operação concluída via upsert')
  } catch (e: any) {
    console.error('❌ upsertContact error:', {
      message: e?.message,
      code: e?.code,
      details: e?.details,
      hint: e?.hint,
      phone: normalizeBrazilianInput(remoteJid.replace(/@.*/, '')),
      institutionId
    })
    console.log('[UPSERT DETAIL] ERRO:', JSON.stringify(e))
  }
}

// ── Roteamento de atendimento (compartilhado) ────────────────────────────────
// Peças que qualquer origem de atendimento reutiliza — hoje a Captação
// Inteligente; próxima, a resposta a campanha de Transmissão. Cada origem
// continua dona do próprio match, das próprias tabelas (config, atendentes,
// histórico) e de onde guarda o ponteiro do round-robin; aqui fica só o que é
// igual: etiqueta, pular robô, escolha do atendente e registro de evento.

type RoutingAssignee = { id: string; full_name: string | null }

// Etiqueta no catálogo da escola (whatsapp_tags) + no contato. Sem a linha no
// catálogo a etiqueta aparece no contato mas não no dropdown/filtro de
// etiquetas. A conversa recebe a etiqueta no update que o chamador já monta
// (ver tagsWith), pra não gastar um UPDATE a mais.
async function applyRoutingTag(p: {
  institutionId: string
  tagName:       string
  tagInCatalog:  boolean
  contact:       { id: string; tags?: string[] | null } | null
  logPrefix:     string
}): Promise<void> {
  if (!p.tagInCatalog) {
    const { error: tagErr } = await supabase.from('whatsapp_tags')
      .insert({ institution_id: p.institutionId, name: p.tagName, color: '#6366f1' })
    if (tagErr) console.error(`❌ ${p.logPrefix} erro ao criar whatsapp_tags:`, tagErr.message)
  }
  if (p.contact) {
    const contactTags: string[] = p.contact.tags || []
    if (!contactTags.includes(p.tagName)) {
      await supabase.from('whatsapp_contacts')
        .update({ tags: [...contactTags, p.tagName] })
        .eq('id', p.contact.id)
    }
  }
}

// Fragmento de update da conversa com a etiqueta — vazio se já tem.
function tagsWith(tags: string[] | null | undefined, tagName: string): { tags?: string[] } {
  const current = tags || []
  return current.includes(tagName) ? {} : { tags: [...current, tagName] }
}

// Campos da conversa quando o robô é pulado. Sem ninguém disponível:
// 'waiting' sem dono (fila geral), nunca 'open' sem dono — mesmo limbo já
// corrigido no fluxo.
function skipBotConversationFields(assignee: RoutingAssignee | null): Record<string, any> {
  return {
    bot_active:         false,
    bot_current_node:   null,
    bot_variables:      {},
    assigned_user_id:   assignee?.id ?? null,
    assigned_user_name: assignee?.full_name ?? null,
    status:             assignee ? 'open' : 'waiting',
  }
}

// Pool = atendentes diretos + membros dos grupos (whatsapp_groups), sem
// repetição, na ordem recebida. Round-robin a partir de rrIndex, pulando quem
// não está disponível NESTA escola: vínculo ativo + is_available em
// user_institutions (não o cache users.is_available, que só reflete a
// instituição ativa do usuário) e fora do horário de almoço (mesmo critério do
// nó de transferência do fluxo). saveRrIndex grava o novo ponteiro onde a
// origem guarda o dela (ex: capture_triggers.rr_index).
async function pickRoundRobinAssignee(p: {
  institutionId: string
  assignees:     { user_id: string | null; group_id: string | null }[]
  rrIndex:       number | null
  saveRrIndex:   (idx: number) => Promise<void>
}): Promise<RoutingAssignee | null> {
  const rows = p.assignees
  if (!rows?.length) return null

  const groupIds = rows.map((r: any) => r.group_id).filter(Boolean)
  let groups: any[] = []
  if (groupIds.length) {
    const { data } = await supabase
      .from('whatsapp_groups')
      .select('id, member_ids')
      .in('id', groupIds)
      .eq('institution_id', p.institutionId)
    groups = data || []
  }

  const pool: string[] = []
  const add = (id: string | null | undefined) => { if (id && !pool.includes(id)) pool.push(id) }
  for (const r of rows as any[]) {
    if (r.user_id) add(r.user_id)
    else for (const m of groups.find(g => g.id === r.group_id)?.member_ids || []) add(m)
  }
  if (!pool.length) return null

  const [{ data: links }, { data: members }, { data: flowCfg }] = await Promise.all([
    supabase.from('user_institutions').select('user_id')
      .eq('institution_id', p.institutionId).eq('active', true).eq('is_available', true).in('user_id', pool),
    supabase.from('users').select('id, full_name, active, lunch_start, lunch_end').in('id', pool),
    supabase.from('whatsapp_flows').select('timezone').eq('institution_id', p.institutionId).maybeSingle(),
  ])
  const eligible = new Set((links || []).map((l: any) => l.user_id))

  const tz      = (flowCfg as any)?.timezone || 'America/Sao_Paulo'
  const nowTz   = new Date(new Date().toLocaleString('en-US', { timeZone: tz }))
  const curMins = nowTz.getHours() * 60 + nowTz.getMinutes()
  const isOnLunch = (u: { lunch_start?: string | null; lunch_end?: string | null }) => {
    if (!u.lunch_start || !u.lunch_end) return false
    const [lsh, lsm] = u.lunch_start.split(':').map(Number)
    const [leh, lem] = u.lunch_end.split(':').map(Number)
    return curMins >= lsh * 60 + lsm && curMins <= leh * 60 + lem
  }

  for (let i = 1; i <= pool.length; i++) {
    const idx = ((p.rrIndex ?? -1) + i) % pool.length
    const u   = (members || []).find((m: any) => m.id === pool[idx]) as any
    if (u && u.active !== false && eligible.has(u.id) && !isOnLunch(u)) {
      await p.saveRrIndex(idx)
      return { id: u.id, full_name: u.full_name ?? null }
    }
  }
  return null
}

// Linha no histórico da conversa (whatsapp_conversation_events).
async function logConversationEvent(
  institutionId: string,
  remoteJid:     string,
  eventType:     string,
  description:   string,
  metadata:      Record<string, unknown>
): Promise<void> {
  await supabase.from('whatsapp_conversation_events').insert({
    institution_id: institutionId,
    remote_jid:     remoteJid,
    event_type:     eventType,
    description,
    metadata,
  })
}

// ── Captação Inteligente ─────────────────────────────────────────────────────
// Gatilhos de captação (capture_triggers, ver
// 20260925000000_capture_triggers.sql): identifica de qual anúncio/publicação
// veio a mensagem e enriquece a conversa — nunca substitui o inbox (a mensagem
// já foi gravada normalmente antes de chegar aqui).
//
// Match: referral.source_id de anúncio Meta "Clique para WhatsApp" (quando
// bate com meta_ad_ids de algum gatilho) tem prioridade; senão "contém" sobre
// o texto normalizado. Vários gatilhos batendo por texto → vence o texto mais
// longo (mais específico).
//
// Sempre (inclusive conversa já em andamento): log em capture_trigger_hits,
// etiqueta no contato + conversa, origem na conversa, primeiro toque no
// contato. Só quando applyActions (atendimento novo e última saída não era
// template): resposta automática, pular robô e distribuição round-robin —
// nunca tira uma conversa de um atendente no meio do atendimento.

// Minúsculas, sem acento, SEM PONTUAÇÃO, espaços colapsados — usada dos dois
// lados do match. Pontuação (\p{P}: . , ! ? ; : … aspas, parênteses, hífen)
// vira espaço: texto humano digitado/copiado não tem pontuação confiável, e o
// ponto final do texto pré-preenchido chega a ser cortado por quem transforma
// o link wa.me em link clicável (1º teste ponta a ponta: "…Ágape." chegou
// como "…Ágape" e não bateu). Emojis são \p{So}, não \p{P} — continuam.
function normalizeCaptureText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\p{P}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

type CaptureResult = { matched: boolean; skipBot: boolean }

// Canal do gatilho → leads.source do lead criado automaticamente. Valores
// precisam existir em sourceOptions (src/components/leads/leadFormShared.ts)
// pra aparecerem certo no Kanban e em "leads por origem" do GestorHome.
const CAPTURE_CHANNEL_LEAD_SOURCE: Record<string, string> = {
  meta_ads:   'Instagram',
  instagram:  'Instagram',
  facebook:   'Facebook',
  google_ads: 'Google',
  site:       'Site',
  tiktok:     'Outros',
  outro:      'Outros',
  vitrine:    'Vitrine',
}

// Atendentes/grupos do gatilho, na ordem de cadastro; ponteiro do
// round-robin em capture_triggers.rr_index. Escolha em pickRoundRobinAssignee.
async function pickCaptureAssignee(
  institutionId: string,
  trigger:       { id: string; rr_index: number | null }
): Promise<RoutingAssignee | null> {
  const { data: rows } = await supabase
    .from('capture_trigger_assignees')
    .select('user_id, group_id')
    .eq('trigger_id', trigger.id)
    .order('created_at', { ascending: true })
  return pickRoundRobinAssignee({
    institutionId,
    assignees:   rows || [],
    rrIndex:     trigger.rr_index,
    saveRrIndex: async (idx) => {
      await supabase.from('capture_triggers').update({ rr_index: idx }).eq('id', trigger.id)
    },
  })
}

async function applyCaptureTrigger(p: {
  institutionId: string
  remoteJid:     string
  msg:           any
  text:          string
  applyActions:  boolean
}): Promise<CaptureResult> {
  const none: CaptureResult = { matched: false, skipBot: false }
  const referral = p.msg?.referral && typeof p.msg.referral === 'object' ? p.msg.referral : null
  const normalizedText = normalizeCaptureText(p.text || '')
  if (!referral && !normalizedText) return none

  const { data: triggers, error: trgErr } = await supabase
    .from('capture_triggers')
    .select('id, name, channel, trigger_text, meta_ad_ids, auto_reply, skip_bot_flow, tag_name, rr_index')
    .eq('institution_id', p.institutionId)
    .eq('is_active', true)
    .is('archived_at', null)
  if (trgErr) console.error('❌ [capture] erro ao buscar capture_triggers:', trgErr.message)

  let trigger: any = null
  let matchType: 'referral' | 'text' = 'text'
  const sourceId = referral?.source_id ? String(referral.source_id) : ''
  if (sourceId) {
    trigger = (triggers || []).find((t: any) => (t.meta_ad_ids || []).includes(sourceId)) || null
    if (trigger) matchType = 'referral'
  }
  if (!trigger && normalizedText) {
    trigger = (triggers || [])
      .map((t: any) => ({ t, norm: normalizeCaptureText(t.trigger_text || '') }))
      .filter(x => x.norm && normalizedText.includes(x.norm))
      .sort((a, b) => b.norm.length - a.norm.length)[0]?.t || null
  }

  if (!trigger) {
    // Diagnóstico: só quando a escola TEM gatilho ativo (escola sem gatilho
    // não polui o log). Início do texto normalizado — é o que o match compara.
    if (triggers?.length) {
      console.log('[capture] sem match — gatilhos ativos:', triggers.length,
        '| texto normalizado:', JSON.stringify(normalizedText.slice(0, 80)),
        '| referral source_id:', sourceId || '-')
    }
    // Anúncio Meta ainda não cadastrado: guarda o referral na conversa mesmo
    // assim — é assim que a escola descobre o source_id pra cadastrar.
    if (referral) {
      await supabase.from('whatsapp_conversations')
        .update({ capture_referral: referral })
        .eq('institution_id', p.institutionId)
        .eq('remote_jid', p.remoteJid)
    }
    return none
  }

  console.log('[capture] match:', trigger.name, '| tipo:', matchType, '| applyActions:', p.applyActions)
  const now     = new Date().toISOString()
  const tagName = (trigger.tag_name || '').trim() || trigger.name

  // Mesmo formato de telefone gravado por upsertContact.
  const contactPhone = normalizeBrazilianInput(p.remoteJid)
  const [{ data: conv }, { data: contact }, { data: existingTag }] = await Promise.all([
    supabase.from('whatsapp_conversations').select('id, tags, lead_id, contact_name')
      .eq('institution_id', p.institutionId).eq('remote_jid', p.remoteJid).maybeSingle(),
    supabase.from('whatsapp_contacts').select('id, tags, lead_id, type, name')
      .eq('institution_id', p.institutionId).eq('phone', contactPhone).maybeSingle(),
    supabase.from('whatsapp_tags').select('id')
      .eq('institution_id', p.institutionId).eq('name', tagName).maybeSingle(),
  ])

  // Etiqueta no catálogo + no contato (leads não tem coluna tags, então a
  // etiqueta fica em contato + conversa).
  await applyRoutingTag({
    institutionId: p.institutionId,
    tagName,
    tagInCatalog:  !!existingTag,
    contact:       (contact as any) ?? null,
    logPrefix:     '[capture]',
  })

  // Contato: primeiro toque (nunca sobrescrito — .is(null) no WHERE, mesmo
  // padrão de source_keyword_id).
  if (contact) {
    await supabase.from('whatsapp_contacts')
      .update({ origin_capture_trigger_id: trigger.id, origin_captured_at: now })
      .eq('id', (contact as any).id)
      .is('origin_capture_trigger_id', null)
  }

  const convUpdate: Record<string, any> = {
    capture_trigger_id: trigger.id,
    capture_matched_at: now,
    capture_referral:   referral,
    ...tagsWith((conv as any)?.tags, tagName),
  }

  let botSkipped = false
  let assignee: RoutingAssignee | null = null
  let createdLeadId: string | null = null
  if (p.applyActions) {
    if (trigger.skip_bot_flow) {
      botSkipped = true
      assignee   = await pickCaptureAssignee(p.institutionId, trigger)
      Object.assign(convUpdate, {
        capture_bot_skipped: true,
        ...skipBotConversationFields(assignee),
      })
    } else {
      convUpdate.capture_bot_skipped = false
    }

    // Lead automático em todo match de início de atendimento (com ou sem
    // "pular robô" — comparação justa entre campanhas no dashboard). Sem
    // isso a conversa só vira lead se o atendente lembrar de criar na mão,
    // e a métrica de conversão nunca conta. autoLinkLead já rodou antes:
    // lead_id nulo aqui = não existe lead com esse telefone. Contato
    // marcado como cliente (família de aluno atual) não vira lead novo.
    const existingLeadId = (conv as any)?.lead_id || (contact as any)?.lead_id || null
    if (existingLeadId) {
      if (!(conv as any)?.lead_id) convUpdate.lead_id = existingLeadId
    } else if ((contact as any)?.type !== 'client') {
      const responsibleName =
        ((contact as any)?.name && (contact as any).name !== contactPhone ? (contact as any).name : null) ||
        (conv as any)?.contact_name || contactPhone
      const { data: newLead, error: leadErr } = await supabase.from('leads')
        .insert({
          institution_id:   p.institutionId,
          phone:            contactPhone,
          responsible_name: responsibleName,
          student_name:     '',
          grade_interest:   '',
          source:           CAPTURE_CHANNEL_LEAD_SOURCE[trigger.channel] || 'Outros',
          status:           'new',
          assigned_to:      assignee?.id ?? null,
          notes:            `Veio da campanha: ${trigger.name} (Captação Inteligente)`,
        })
        .select('id')
        .single()
      if (leadErr) {
        console.error('❌ [capture] erro ao criar lead:', leadErr.message)
      } else if (newLead?.id) {
        createdLeadId      = newLead.id
        convUpdate.lead_id = newLead.id
        if (contact) {
          const { error: ctLeadErr } = await supabase.from('whatsapp_contacts')
            .update({ lead_id: newLead.id, type: 'lead' })
            .eq('id', (contact as any).id)
          if (ctLeadErr) console.error('❌ [capture] erro ao vincular lead ao contato:', ctLeadErr.message)
        }
        console.log('[capture] lead criado:', newLead.id, '| origem:', trigger.name)
      }
    }
  }

  const { error: convErr } = await supabase.from('whatsapp_conversations')
    .update(convUpdate)
    .eq('institution_id', p.institutionId)
    .eq('remote_jid', p.remoteJid)
  if (convErr) console.error('❌ [capture] erro ao atualizar conversa:', convErr.message)

  if (p.applyActions && trigger.auto_reply?.trim()) {
    await sendAutoMessage(p.institutionId, p.remoteJid, trigger.auto_reply, 'captacao')
  }

  await logConversationEvent(
    p.institutionId,
    p.remoteJid,
    'capture_trigger',
    (botSkipped
      ? `Captação Inteligente: veio de "${trigger.name}" — robô não ativado, ${assignee ? `atribuído para ${assignee.full_name || 'atendente'}` : 'enviado para a fila geral'}`
      : `Captação Inteligente: veio de "${trigger.name}"`) + (createdLeadId ? ' — lead criado automaticamente' : ''),
    { trigger_id: trigger.id, match_type: matchType, bot_skipped: botSkipped, source_id: sourceId || null, created_lead_id: createdLeadId },
  )

  const { error: hitErr } = await supabase.from('capture_trigger_hits').insert({
    institution_id:      p.institutionId,
    trigger_id:          trigger.id,
    conversation_id:     (conv as any)?.id ?? null,
    contact_id:          (contact as any)?.id ?? null,
    remote_jid:          p.remoteJid,
    message_id:          p.msg?.id ?? null,
    match_type:          matchType,
    referral,
    is_new_conversation: p.applyActions,
    bot_skipped:         botSkipped,
    assigned_user_id:    assignee?.id ?? null,
    matched_at:          now,
  })
  if (hitErr) console.error('❌ [capture] erro ao gravar capture_trigger_hits:', hitErr.message)

  return { matched: true, skipBot: botSkipped }
}

// ── Transmissões: resposta de campanha ───────────────────────────────────────
// Prioridade no webhook: resposta de campanha → Captação → regra de resposta
// a template → robô. Casamento, nesta ordem (sempre na mesma escola):
//   1. clique em botão de resposta rápida: payload bc:<recipient_id>:<índice>
//      (colocado no envio por school-broadcast-send);
//   2. resposta citando a mensagem: context.id = wamid do destinatário;
//   3. janela: a última mensagem enviada a esse número é o wamid de um
//      destinatário, dentro de reply_window_hours da campanha (a maioria
//      responde sem citar).
// Sempre: etiqueta da ação, resposta registrada no destinatário, colunas
// broadcast_* na conversa, histórico. Só em atendimento novo: pular robô +
// distribuição, OU robô normal (zerando o estado deixado pela regra de
// resposta a template — sem isso a conversa ficava aberta sem dono).
// Não cria lead (decisão 4): só liga ao lead que já existir.

type BroadcastReplyResult = {
  matched:              boolean
  applyActions:         boolean   // atendimento novo — ações de roteamento aplicadas
  skipBot:              boolean
  botSkippedAttendance: boolean   // conversa em andamento cujo atendimento pulou o robô
}

// Igual a broadcast_phone_key() (20260926010000): celular BR sem o 9º dígito.
function broadcastPhoneKey(raw: string): string {
  const d = (raw || '').replace(/\D/g, '')
  return /^55\d{2}9\d{8}$/.test(d) ? d.slice(0, 4) + d.slice(5) : d
}

const BROADCAST_RECIPIENT_FIELDS = 'id, campaign_id, institution_id, phone_key, sent_at, first_reply_at, clicked_button_index, lead_id'

async function findBroadcastRecipient(p: {
  institutionId:    string
  remoteJid:        string
  msg:              any
  msgType:          string
  quotedMsgId:      string | null
  lastOutMessageId: string | null
}): Promise<{ recipient: any; matchType: 'button_payload' | 'context' | 'window_fallback'; buttonIndex: number | null } | null> {
  if (p.msgType === 'button') {
    const m = String(p.msg?.button?.payload || '').match(/^bc:([0-9a-f-]{36}):(\d+)$/i)
    if (m) {
      const { data } = await supabase.from('broadcast_recipients').select(BROADCAST_RECIPIENT_FIELDS)
        .eq('id', m[1]).eq('institution_id', p.institutionId).maybeSingle()
      if (data) return { recipient: data, matchType: 'button_payload', buttonIndex: Number(m[2]) }
    }
  }

  if (p.quotedMsgId) {
    const { data } = await supabase.from('broadcast_recipients').select(BROADCAST_RECIPIENT_FIELDS)
      .eq('wamid', p.quotedMsgId).eq('institution_id', p.institutionId).maybeSingle()
    if (data) return { recipient: data, matchType: 'context', buttonIndex: null }
  }

  if (p.lastOutMessageId) {
    const { data } = await supabase.from('broadcast_recipients').select(BROADCAST_RECIPIENT_FIELDS)
      .eq('wamid', p.lastOutMessageId).eq('institution_id', p.institutionId)
      .eq('phone_key', broadcastPhoneKey(p.remoteJid)).maybeSingle()
    if (data?.sent_at) {
      const { data: camp } = await supabase.from('broadcast_campaigns')
        .select('reply_window_hours').eq('id', (data as any).campaign_id).maybeSingle()
      const windowMs = ((camp as any)?.reply_window_hours ?? 72) * 3600_000
      if (Date.now() - new Date((data as any).sent_at).getTime() <= windowMs) {
        return { recipient: data, matchType: 'window_fallback', buttonIndex: null }
      }
    }
  }
  return null
}

async function applyBroadcastReply(p: {
  institutionId:     string
  remoteJid:         string
  msg:               any
  msgType:           string
  quotedMsgId:       string | null
  lastOutMessageId:  string | null
  isNewConversation: boolean
}): Promise<BroadcastReplyResult> {
  const none: BroadcastReplyResult = { matched: false, applyActions: false, skipBot: false, botSkippedAttendance: false }
  const found = await findBroadcastRecipient(p)
  if (!found) return none
  const { recipient, matchType, buttonIndex } = found

  const contactPhone = normalizeBrazilianInput(p.remoteJid)
  const [{ data: campaign }, { data: actions }, { data: conv }, { data: contact }] = await Promise.all([
    supabase.from('broadcast_campaigns').select('id, name').eq('id', recipient.campaign_id).maybeSingle(),
    supabase.from('broadcast_reply_actions').select('id, match_kind, button_index, button_text, tag_name, skip_bot, rr_index')
      .eq('campaign_id', recipient.campaign_id),
    supabase.from('whatsapp_conversations').select('id, tags, lead_id, broadcast_bot_skipped')
      .eq('institution_id', p.institutionId).eq('remote_jid', p.remoteJid).maybeSingle(),
    supabase.from('whatsapp_contacts').select('id, tags, lead_id')
      .eq('institution_id', p.institutionId).eq('phone', contactPhone).maybeSingle(),
  ])
  const actionList = (actions || []) as any[]
  const action = (buttonIndex !== null
      ? actionList.find(a => a.match_kind === 'button' && a.button_index === buttonIndex)
      : null)
    ?? actionList.find(a => a.match_kind === 'any_reply')
    ?? null
  const campaignName = (campaign as any)?.name || 'campanha'
  console.log('[broadcast] resposta de campanha:', campaignName, '| tipo:', matchType, '| botão:', buttonIndex, '| novo atendimento:', p.isNewConversation)

  const now = new Date().toISOString()
  const convUpdate: Record<string, any> = {
    broadcast_campaign_id:  recipient.campaign_id,
    broadcast_recipient_id: recipient.id,
    broadcast_matched_at:   now,
  }

  const tagName = ((action?.tag_name as string) || '').trim()
  if (tagName) {
    const { data: existingTag } = await supabase.from('whatsapp_tags').select('id')
      .eq('institution_id', p.institutionId).eq('name', tagName).maybeSingle()
    await applyRoutingTag({
      institutionId: p.institutionId, tagName, tagInCatalog: !!existingTag,
      contact: (contact as any) ?? null, logPrefix: '[broadcast]',
    })
    Object.assign(convUpdate, tagsWith((conv as any)?.tags, tagName))
  }

  const applyActions = p.isNewConversation
  let botSkipped = false
  let assignee: RoutingAssignee | null = null
  if (applyActions) {
    if (action?.skip_bot) {
      botSkipped = true
      const { data: rows } = await supabase.from('broadcast_reply_action_assignees')
        .select('user_id, group_id').eq('action_id', action.id).order('created_at', { ascending: true })
      assignee = await pickRoundRobinAssignee({
        institutionId: p.institutionId,
        assignees:     rows || [],
        rrIndex:       action.rr_index,
        saveRrIndex:   async (idx) => {
          await supabase.from('broadcast_reply_actions').update({ rr_index: idx }).eq('id', action.id)
        },
      })
      Object.assign(convUpdate, { broadcast_bot_skipped: true, ...skipBotConversationFields(assignee) })
    } else {
      // Atendimento novo com robô. O bloco de reabertura (última saída =
      // template) deixou bot_active=false com o atendente antigo — e o guard
      // do processFlow não roda robô assim. Zera pra ele tratar como novo.
      Object.assign(convUpdate, {
        broadcast_bot_skipped: false,
        bot_active:            false,
        bot_current_node:      null,
        bot_variables:         {},
        assigned_user_id:      null,
        assigned_user_name:    null,
        status:                'waiting',
      })
    }
  }

  const { error: convErr } = await supabase.from('whatsapp_conversations')
    .update(convUpdate).eq('institution_id', p.institutionId).eq('remote_jid', p.remoteJid)
  if (convErr) console.error('❌ [broadcast] erro ao atualizar conversa:', convErr.message)

  const leadId = (conv as any)?.lead_id || (contact as any)?.lead_id || null
  const { error: recErr } = await supabase.from('broadcast_recipients')
    .update({
      first_reply_at:  recipient.first_reply_at ?? now,
      conversation_id: (conv as any)?.id ?? null,
      lead_id:         recipient.lead_id ?? leadId,
      ...(buttonIndex !== null && recipient.clicked_button_index === null ? { clicked_button_index: buttonIndex } : {}),
    })
    .eq('id', recipient.id)
  if (recErr) console.error('❌ [broadcast] erro ao registrar resposta:', recErr.message)

  const { error: evErr } = await supabase.from('broadcast_reply_events').insert({
    institution_id:      p.institutionId,
    campaign_id:         recipient.campaign_id,
    recipient_id:        recipient.id,
    action_id:           action?.id ?? null,
    conversation_id:     (conv as any)?.id ?? null,
    message_id:          p.msg?.id ?? null,
    match_type:          matchType,
    button_index:        buttonIndex,
    is_new_conversation: applyActions,
    bot_skipped:         botSkipped,
    assigned_user_id:    assignee?.id ?? null,
  })
  if (evErr) console.error('❌ [broadcast] erro ao gravar broadcast_reply_events:', evErr.message)

  const clicked = buttonIndex !== null ? ` — clicou em "${action?.button_text || `botão ${buttonIndex + 1}`}"` : ''
  await logConversationEvent(
    p.institutionId,
    p.remoteJid,
    'broadcast_reply',
    (botSkipped
      ? `Transmissões: respondeu a "${campaignName}"${clicked} — robô não ativado, ${assignee ? `atribuído para ${assignee.full_name || 'atendente'}` : 'enviado para a fila geral'}`
      : `Transmissões: respondeu a "${campaignName}"${clicked}`),
    { campaign_id: recipient.campaign_id, recipient_id: recipient.id, action_id: action?.id ?? null, match_type: matchType, button_index: buttonIndex, bot_skipped: botSkipped },
  )

  return {
    matched:              true,
    applyActions,
    skipBot:              botSkipped,
    botSkippedAttendance: !applyActions && (conv as any)?.broadcast_bot_skipped === true,
  }
}

// ── Transmissões: opt-out por palavra-chave ──────────────────────────────────
// Mensagem INTEIRA igual a uma das palavras (sem acento/pontuação/caixa) —
// "quero sair mais cedo" não dispara. Só em escola com o módulo ligado.
// Suprime só MARKETING (utilidade, ex. lembrete de visita, continua). A
// mensagem segue pro atendimento normal depois.
const BROADCAST_OPT_OUT_WORDS = new Set(['parar', 'sair', 'stop', 'cancelar'])

async function applyBroadcastOptOut(institutionId: string, remoteJid: string, rawText: string): Promise<boolean> {
  const word = normalizeCaptureText(rawText || '')
  if (!BROADCAST_OPT_OUT_WORDS.has(word)) return false

  const { data: settings } = await supabase.from('broadcast_settings')
    .select('enabled').eq('institution_id', institutionId).maybeSingle()
  if (!(settings as any)?.enabled) return false

  const { error } = await supabase.from('broadcast_suppressions').insert({
    institution_id: institutionId,
    phone:          remoteJid.replace(/\D/g, ''),
    scope:          'marketing',
    reason:         'opt_out_keyword',
  })
  if (error) {
    if (error.code === '23505') return true   // já estava suprimido — não repete a confirmação
    console.error('❌ [broadcast] erro ao registrar opt-out:', error.message)
    return false
  }
  console.log('[broadcast] opt-out registrado:', remoteJid, '| palavra:', word)
  await sendAutoMessage(institutionId, remoteJid,
    'Pronto! Você não vai mais receber nossas mensagens de campanha por aqui. Se precisar falar com a gente, é só mandar mensagem. 💙', 'descadastro')
  await logConversationEvent(institutionId, remoteJid, 'broadcast_opt_out',
    'Transmissões: contato pediu pra não receber mais campanhas', { keyword: word })
  return true
}

// ── Eventos de template (message_template_status_update / template_category_update) ──
// Sincroniza aprovação/categoria vinda da Meta sem depender de alguém clicar
// em "verificar status" (template-definitions.ts check-status) nem abrir a
// aba Templates da escola (InstitutionDetails.tsx, único ponto que
// atualizava o cache whatsapp_templates — era por isso que agendamentos de
// lembrete_visita falhavam com "Template não encontrado" em escolas cujo
// cache nunca tinha sido sincronizado). O evento chega por WABA (entry.id),
// e um WABA pode atender mais de uma escola.
const TEMPLATE_EVENT_FIELDS = ['message_template_status_update', 'template_category_update']

function mapTemplateEventStatus(event?: string): 'pending' | 'approved' | 'rejected' | 'paused' | 'disabled' | null {
  const e = (event || '').toUpperCase()
  if (e === 'APPROVED' || e === 'REINSTATED' || e === 'FLAGGED') return 'approved' // FLAGGED: qualidade baixa, ainda enviável
  if (e === 'REJECTED') return 'rejected'
  if (e === 'PAUSED') return 'paused'
  if (e === 'DISABLED' || e === 'PENDING_DELETION' || e === 'DELETED' || e === 'ARCHIVED') return 'disabled'
  if (e === 'PENDING' || e === 'IN_APPEAL') return 'pending'
  return null
}

async function handleTemplateEvent(field: string, wabaId: string, value: any, accessToken: string): Promise<void> {
  const metaTemplateId = value?.message_template_id != null ? String(value.message_template_id) : ''
  const templateName   = (value?.message_template_name as string) || ''
  const language       = (value?.message_template_language as string) || 'pt_BR'
  console.log('[template-event]', field, '| waba:', wabaId, '| template:', templateName, metaTemplateId, '| payload:', JSON.stringify(value))
  if (!wabaId || (!metaTemplateId && !templateName)) return

  const { data: phoneRows, error: phoneErr } = await supabase
    .from('whatsapp_phone_numbers')
    .select('institution_id')
    .eq('waba_id', wabaId)
    .not('institution_id', 'is', null)
  if (phoneErr) console.error('❌ [template-event] erro ao buscar escolas do WABA:', phoneErr.message)
  const institutionIds = [...new Set((phoneRows || []).map((r: any) => r.institution_id as string))]
  if (!institutionIds.length) {
    console.log('[template-event] nenhuma escola com esse WABA — ignorado')
    return
  }

  // Definições do catálogo com esse nome (Áion ou da própria escola) — pra
  // achar a linha de status mesmo quando meta_template_id ficou nulo
  // (templates registrados via register_existing a partir do cache).
  const { data: defs } = await supabase
    .from('template_definitions')
    .select('id, institution_id')
    .eq('name', templateName)
    .eq('language', language)
  const defIds = (defs || []).map((d: any) => d.id as string)

  const now = new Date().toISOString()
  const statusUpdate: Record<string, unknown> = { last_synced_at: now }
  if (metaTemplateId) statusUpdate.meta_template_id = metaTemplateId

  let cacheStatus: string | null = null
  let newCategory: string | null = null

  if (field === 'message_template_status_update') {
    const status = mapTemplateEventStatus(value?.event)
    if (!status) {
      console.log('[template-event] evento sem mapeamento, ignorado:', value?.event)
      return
    }
    statusUpdate.status = status
    const reason = value?.reason && value.reason !== 'NONE' ? String(value.reason) : null
    statusUpdate.error_message = status === 'rejected' ? (reason || 'Motivo não informado pela Meta') : null
    cacheStatus = status
  } else {
    newCategory = ((value?.new_category || value?.correct_category || '') as string).toUpperCase() || null
    if (newCategory) statusUpdate.approved_category = newCategory
  }

  if (defIds.length) {
    const { error: updErr } = await supabase
      .from('template_institution_status')
      .update(statusUpdate)
      .in('template_definition_id', defIds)
      .in('institution_id', institutionIds)
    if (updErr) console.error('❌ [template-event] erro ao atualizar template_institution_status:', updErr.message)
  }

  // Aviso no sininho da escola (só para modelo criado por ela): aprovado, recusado ou pausado.
  if (field === 'message_template_status_update' && ['approved', 'rejected', 'paused'].includes(String(statusUpdate.status))) {
    for (const d of (defs || []) as any[]) {
      if (!d.institution_id || !institutionIds.includes(d.institution_id)) continue
      try {
        await supabase.rpc('whatsapp_template_alert', {
          p_institution: d.institution_id, p_template_def: d.id,
          p_status: statusUpdate.status, p_reason: (statusUpdate.error_message as string) || null,
        })
      } catch (e) { console.error('[template-event] aviso do modelo falhou:', e instanceof Error ? e.message : String(e)) }
    }
  }

  // Cache por escola (whatsapp_templates) — é dele que envio manual,
  // agendamento (whatsapp-scheduled-send) e pickers leem o template aprovado.
  // Na aprovação, busca a definição completa na Meta (components/categoria)
  // e faz upsert; nos demais casos só atualiza status/categoria do que existe.
  if (cacheStatus === 'approved' && metaTemplateId && accessToken) {
    try {
      const res  = await fetch(`${GRAPH_URL}/${metaTemplateId}?fields=name,language,category,components,status`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      const tpl: any = await res.json()
      if (!res.ok) throw new Error(tpl?.error?.message || `HTTP ${res.status}`)
      const category = ((tpl.category as string) || '').toUpperCase() || null
      const { error: cacheErr } = await supabase
        .from('whatsapp_templates')
        .upsert(institutionIds.map(institution_id => ({
          institution_id,
          name:        tpl.name || templateName,
          language:    tpl.language || language,
          category:    category || 'UTILITY',
          components:  tpl.components || [],
          template_id: metaTemplateId,
          status:      'approved',
        })), { onConflict: 'institution_id,name' })
      if (cacheErr) console.error('❌ [template-event] erro ao gravar cache whatsapp_templates:', cacheErr.message)

      if (category && defIds.length) {
        await supabase.from('template_institution_status')
          .update({ approved_category: category })
          .in('template_definition_id', defIds)
          .in('institution_id', institutionIds)
      }
    } catch (e) {
      console.error('❌ [template-event] erro ao buscar template aprovado na Meta:', e instanceof Error ? e.message : String(e))
    }
  } else if (cacheStatus || newCategory) {
    const cacheUpdate: Record<string, unknown> = {}
    if (cacheStatus) cacheUpdate.status = cacheStatus
    if (newCategory) cacheUpdate.category = newCategory
    const { error: cacheErr } = await supabase
      .from('whatsapp_templates')
      .update(cacheUpdate)
      .in('institution_id', institutionIds)
      .eq('name', templateName)
    if (cacheErr) console.error('❌ [template-event] erro ao atualizar cache whatsapp_templates:', cacheErr.message)
  }
}

// ── Transmissões: status de entrega do destinatário ──────────────────────────
// O envio (supabase/functions/school-broadcast-send) marca 'sent' com o
// wamid; daqui pra frente é a Meta que avisa entregue/lido/falhou. Status só
// avança (sent → delivered → read) — o WHERE por status atual garante isso
// sem ler antes. Falha tardia: mesma classificação do envio, sem nova
// tentativa (não reenviamos a partir do webhook).

// MESMO mapa de supabase/functions/school-broadcast-send:classifyMetaError —
// mudar os dois juntos.
function classifyBroadcastError(code: number | null): { kind: 'suppress'; scope: 'marketing' | 'all' } | { kind: 'retry' } | { kind: 'pause'; reason: string } | { kind: 'fail' } {
  if (code === 131050) return { kind: 'suppress', scope: 'marketing' }
  if (code === 131026) return { kind: 'suppress', scope: 'all' }
  if (code === 131049 || code === 130429) return { kind: 'retry' }
  if (code === 131042 || code === 131048) return { kind: 'pause', reason: `meta_${code}` }
  if (code !== null && code >= 132000 && code < 133000) return { kind: 'pause', reason: 'template_error' }
  return { kind: 'fail' }
}

async function syncBroadcastRecipientStatus(institutionId: string, status: any): Promise<void> {
  const wamid = status?.id as string | undefined
  if (!wamid) return
  const at = status?.timestamp ? new Date(parseInt(status.timestamp) * 1000).toISOString() : new Date().toISOString()

  if (status.status === 'delivered') {
    await supabase.from('broadcast_recipients')
      .update({ status: 'delivered', delivered_at: at })
      .eq('wamid', wamid).eq('institution_id', institutionId).eq('status', 'sent')
    return
  }
  if (status.status === 'read') {
    await supabase.from('broadcast_recipients')
      .update({ status: 'read', read_at: at })
      .eq('wamid', wamid).eq('institution_id', institutionId).in('status', ['sent', 'delivered'])
    return
  }
  if (status.status !== 'failed') return

  const err  = status.errors?.[0]
  const code = err?.code != null ? Number(err.code) : null
  const action = classifyBroadcastError(code)
  const { data: rows, error: updErr } = await supabase.from('broadcast_recipients')
    .update({
      status:        'failed',
      // Retentável que falhou depois de aceito não é reenviado — conta como
      // tentativa esgotada (vira crédito como qualquer falha).
      failure_kind:  action.kind === 'suppress' || action.kind === 'fail' ? 'permanent' : 'temporary_exhausted',
      error_code:    code,
      error_message: String(err?.error_data?.details || err?.title || err?.message || 'Falha reportada pela Meta').slice(0, 500),
      failed_at:     at,
    })
    .eq('wamid', wamid).eq('institution_id', institutionId).in('status', ['sending', 'sent', 'delivered'])
    .select('id, campaign_id, phone')
  if (updErr) { console.error('❌ [broadcast-status] erro ao marcar falha:', updErr.message); return }
  const row = (rows as any[] | null)?.[0]
  if (!row) return   // não é mensagem de campanha

  const { data: campaign } = await supabase.from('broadcast_campaigns')
    .select('id, status, priced_category').eq('id', row.campaign_id).maybeSingle()

  if (action.kind === 'suppress' && (action.scope === 'all' || (campaign as any)?.priced_category === 'MARKETING')) {
    const { error: supErr } = await supabase.from('broadcast_suppressions').insert({
      institution_id: institutionId, phone: row.phone, scope: action.scope,
      reason: 'meta_permanent_error', meta_error_code: code, source_campaign_id: row.campaign_id,
    })
    if (supErr && supErr.code !== '23505') console.error('❌ [broadcast-status] supressão:', supErr.message)
  }
  if (action.kind === 'pause') {
    await supabase.from('broadcast_campaigns')
      .update({ status: 'paused', paused_reason: action.reason })
      .eq('id', row.campaign_id).eq('status', 'sending')
  }
  // Campanha já concluída: o crédito da recontagem já rodou — credita a
  // falha tardia agora (idempotente).
  if ((campaign as any)?.status === 'completed') {
    const { error: crErr } = await supabase.rpc('broadcast_credit_failures', { p_campaign_id: row.campaign_id })
    if (crErr) console.error('❌ [broadcast-status] crédito:', crErr.message)
  }
}

// ── Eventos de coexistência (Cadastro Incorporado com QR code) ──────────────
// Tratamento isolado do fluxo messages/statuses acima — nunca chama
// upsertContact/increment_conversation_unread/processFlow/processCustomFlow,
// pra nunca disparar bot, fila de atendimento ou contagem de não lida por
// causa de um evento de sincronização, só de tráfego real de conversa.

// Texto legível para mensagens que não são texto/mídia (contato compartilhado, localização, pedido...).
// Antes elas ficavam gravadas como o nome do tipo ("[contacts]"), sem dizer nada ao atendente.
function describeNonText(msg: any): string {
  const t = msg?.type as string
  if (t === 'contacts') {
    const list = (Array.isArray(msg.contacts) ? msg.contacts : []).map((c: any) => {
      const name = c?.name?.formatted_name || [c?.name?.first_name, c?.name?.last_name].filter(Boolean).join(' ') || 'Contato'
      const phones = (Array.isArray(c?.phones) ? c.phones : []).map((x: any) => x?.phone || x?.wa_id).filter(Boolean).join(', ')
      return phones ? `${name} — ${phones}` : name
    })
    return list.length ? `👤 Contato compartilhado: ${list.join(' | ')}` : '👤 Contato compartilhado'
  }
  if (t === 'location') {
    const l = msg.location || {}
    const where = [l.name, l.address].filter(Boolean).join(' — ')
    const link = l.latitude != null && l.longitude != null ? ` https://www.google.com/maps?q=${l.latitude},${l.longitude}` : ''
    return `📍 Localização${where ? ': ' + where : ''}${link}`
  }
  if (t === 'order') return '🛒 O cliente enviou um pedido do catálogo'
  if (t === 'system') return 'ℹ️ Aviso do WhatsApp (ex.: o cliente trocou de número)'
  if (t === 'edit') return '✏️ O cliente editou uma mensagem'
  if (t === 'revoke') return '🗑️ O cliente apagou uma mensagem'
  return ''
}

// Extração de conteúdo por tipo de mensagem, versão independente da usada
// no fluxo messages (linha ~2806) — deliberadamente não compartilhada, pra
// não correr nenhum risco de alterar o caminho ao vivo ao generalizá-la.
// Cobre só os tipos mais comuns; menu/bot-flow não se aplicam aqui.
function extractMessageContent(msg: any): string {
  return (
    msg.text?.body ||
    msg.image?.caption ||
    msg.video?.caption ||
    msg.document?.caption ||
    msg.button?.text ||
    msg.interactive?.button_reply?.title ||
    msg.interactive?.list_reply?.title ||
    describeNonText(msg) ||
    `[${msg.type || 'mensagem'}]`
  )
}

// Garante que existe uma conversa pra remoteJid, sem nunca atualizar uma já
// existente — histórico antigo não pode sobrescrever o preview "última
// mensagem" de uma conversa com atividade real mais recente, e nenhuma
// conversa deve voltar a 'waiting' por causa de um evento de sincronização.
// Só cria (com o status que o chamador decidir) quando ainda não existe.
//
// Nome: usa o já salvo em whatsapp_contacts. O trigger
// sync_contact_from_conversation copia contact_name da conversa pro contato
// (ON CONFLICT ... name = EXCLUDED.name) — criar a conversa com o telefone
// apagava o nome real do contato. Horário: `at` (horário original da
// mensagem mais antiga/mais nova) em vez de agora, pra conversa de histórico
// não contar como "nova hoje" nos números do Início.
async function ensureConversation(
  institutionId: string, remoteJid: string, defaultStatus: string,
  at?: { createdAt: string; lastMessageAt: string }
): Promise<string | null> {
  const { data: existing } = await supabase
    .from('whatsapp_conversations')
    .select('id')
    .eq('institution_id', institutionId)
    .eq('remote_jid', remoteJid)
    .maybeSingle()
  if (existing) return existing.id

  const { data: contact } = await supabase
    .from('whatsapp_contacts')
    .select('name')
    .eq('institution_id', institutionId)
    .eq('phone', normalizeBrazilianInput(remoteJid))
    .maybeSingle()
  const contactName = contact?.name && !looksLikePhone(contact.name) ? contact.name : remoteJid

  const { data: created, error } = await supabase
    .from('whatsapp_conversations')
    .insert({
      institution_id: institutionId, remote_jid: remoteJid, contact_name: contactName, status: defaultStatus,
      ...(at ? { created_at: at.createdAt, last_message_at: at.lastMessageAt } : {}),
    })
    .select('id')
    .single()
  if (error) {
    console.error('❌ ensureConversation error:', error.message)
    return null
  }
  return created?.id ?? null
}

// Nome que na verdade é só o telefone (vazio, ou sem letras e com 8+ dígitos:
// "558433121699", "+55 84 3312-1699"). Nome assim pode ser substituído.
// Nome do perfil do WhatsApp sem espaços nas pontas. Perfil só com espaços
// (" ") vira '' e cai no telefone, como perfil sem nome — gravado como " "
// ele derrubava o Hub (tela branca no STJ, 21/10).
function profileName(name: unknown): string {
  return typeof name === 'string' ? name.trim() : ''
}

function looksLikePhone(name: string | null | undefined): boolean {
  const s = String(name ?? '').trim()
  if (!s) return true
  return !/\p{L}/u.test(s) && s.replace(/\D/g, '').length >= 8
}

// Horário original de uma mensagem da Meta (timestamp em segundos).
function metaTimestampIso(ts: unknown): string {
  const n = parseInt(String(ts ?? ''), 10)
  return Number.isFinite(n) ? new Date(n * 1000).toISOString() : new Date().toISOString()
}

// Direção de uma mensagem do histórico, sem depender do número formatado da
// escola (metadata.display_phone_number vem como "+55 84 3312-1699" e o
// `from` como "558433121699" — a comparação direta dava sempre "cliente").
// Cada thread é a conversa com UM cliente e thread.id é o número dele: quem
// mandou e não é o cliente é a escola. A Meta só põe `to` quando quem mandou
// foi a escola — usado primeiro.
function isHistoryMessageFromBusiness(message: any, threadId: unknown): boolean {
  if (message?.to) return true
  const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '')
  const from = digits(message?.from)
  const customer = digits(threadId)
  if (!from || !customer) return false
  return normalizePhone(from) !== normalizePhone(customer)
}

// history_context.status (READ, DELIVERED, PLAYED, ERROR, PENDING…) → os
// mesmos valores que o Hub já usa pras mensagens enviadas.
function historyStatus(raw: unknown): string {
  switch (String(raw ?? '').toUpperCase()) {
    case 'READ':
    case 'PLAYED':    return 'read'
    case 'DELIVERED': return 'delivered'
    case 'ERROR':     return 'failed'
    default:          return 'sent'
  }
}

// field: 'history' — backfill de mensagens antigas que a escola aceitou
// compartilhar ao ativar a coexistência (até 180 dias). Conversas novas
// nascem 'closed' — nunca aparecem na fila "Aguardando" (reservada pra
// status 'waiting') só por causa de histórico.
async function handleHistorySync(institutionId: string, value: any): Promise<void> {
  for (const item of value.history || []) {
    if (item.errors) {
      // Ex: código 2593109 = cliente recusou compartilhar histórico — não é
      // erro real, só não há nada pra sincronizar.
      console.log('[HISTORY] sem histórico (recusado ou indisponível):', JSON.stringify(item.errors))
      continue
    }

    for (const thread of item.threads || []) {
      const remoteJid = normalizePhone(String(thread.id || ''))
      if (!remoteJid) continue

      // Conversa nova nasce com o horário da mensagem mais antiga e "última
      // mensagem" na mais nova da thread — nunca com o horário de agora.
      const messages = thread.messages || []
      const times = messages.map((m: any) => metaTimestampIso(m.timestamp)).sort()
      const at = times.length ? { createdAt: times[0], lastMessageAt: times[times.length - 1] } : undefined
      const conversationId = await ensureConversation(institutionId, remoteJid, 'closed', at)

      for (const message of messages) {
        const fromMe = isHistoryMessageFromBusiness(message, thread.id)
        const sentAt = metaTimestampIso(message.timestamp)
        const { error } = await supabase.from('whatsapp_messages').upsert(
          {
            institution_id:  institutionId,
            conversation_id: conversationId,
            remote_jid:      remoteJid,
            message_id:      message.id,
            instance_name:   'cloud-api',
            from_me:         fromMe,
            message_type:    message.type || 'text',
            content:         extractMessageContent(message),
            timestamp:       sentAt,
            // created_at = horário original: Início, tela do atendente,
            // "última interação" do lead e o timeout do robô contam por
            // created_at — com "agora", histórico antigo parecia atividade
            // de hoje.
            created_at:      sentAt,
            status:          fromMe ? historyStatus(message.history_context?.status) : 'received',
            is_history_sync: true,
            raw_data:        message,
          },
          { onConflict: 'message_id' }
        )
        if (error) console.error('❌ handleHistorySync upsert error:', error.message)
      }
    }
  }
}

// Nome vindo da agenda do app: só entra se o contato não existe ou ainda está
// com o telefone como nome. Nome editado pela equipe nunca é sobrescrito.
async function applyAgendaContactName(institutionId: string, remoteJid: string, agendaName: string): Promise<void> {
  const phone = normalizeBrazilianInput(remoteJid)
  const { data: existing, error } = await supabase
    .from('whatsapp_contacts')
    .select('id, name')
    .eq('institution_id', institutionId)
    .eq('phone', phone)
    .maybeSingle()
  if (error) {
    console.error('❌ [SMB_STATE_SYNC] leitura do contato falhou:', error.message)
    return
  }
  if (!existing) {
    await upsertContact(institutionId, remoteJid, agendaName)
    return
  }
  if (!looksLikePhone(existing.name) || looksLikePhone(agendaName)) return
  const { error: updErr } = await supabase
    .from('whatsapp_contacts')
    .update({ name: agendaName, updated_at: new Date().toISOString() })
    .eq('id', existing.id)
  if (updErr) console.error('❌ [SMB_STATE_SYNC] nome não gravado:', updErr.message)
}

// field: 'smb_app_state_sync' — contatos da agenda do WhatsApp Business App.
// 'remove' só loga por ora.
async function handleSmbAppStateSync(institutionId: string, value: any): Promise<void> {
  for (const entry of value.state_sync || []) {
    if (entry.type !== 'contact') {
      console.log('[SMB_STATE_SYNC] tipo não tratado:', entry.type)
      continue
    }
    if (entry.action === 'remove') {
      console.log('[SMB_STATE_SYNC] remove (não implementado ainda):', entry.contact?.phone_number)
      continue
    }

    const rawPhone = entry.contact?.phone_number
    if (!rawPhone) continue
    const remoteJid = normalizePhone(String(rawPhone))
    const name = entry.contact?.full_name || entry.contact?.first_name || remoteJid
    await applyAgendaContactName(institutionId, remoteJid, name)
  }
}

// field: 'smb_message_echoes' — mensagens mandadas pelo dono direto no app
// WhatsApp Business (fora da Áion Edu), depois de conectado via coexistência.
async function handleSmbMessageEchoes(institutionId: string, value: any): Promise<void> {
  for (const echo of value.message_echoes || []) {
    if (echo.type === 'revoke' || echo.type === 'edit') {
      // Nome exato do campo que referencia a mensagem original ainda não
      // confirmado contra um payload real — logado cru aqui de propósito
      // pra confirmar antes de finalizar esse mapeamento (combinado).
      console.log('[SMB_MESSAGE_ECHOES] evento de edição/revogação, payload cru:', JSON.stringify(echo))
      continue
    }

    const remoteJid = normalizePhone(String(echo.to || ''))
    if (!remoteJid) continue

    const conversationId = await ensureConversation(institutionId, remoteJid, 'open')

    const { error } = await supabase.from('whatsapp_messages').upsert(
      {
        institution_id:  institutionId,
        conversation_id: conversationId,
        remote_jid:      remoteJid,
        message_id:      echo.id,
        instance_name:   'cloud-api',
        from_me:         true,
        message_type:    echo.type || 'text',
        content:         extractMessageContent(echo),
        timestamp:       new Date(parseInt(echo.timestamp, 10) * 1000).toISOString(),
        status:          'sent',
        raw_data:        echo,
      },
      { onConflict: 'message_id' }
    )
    if (error) console.error('❌ handleSmbMessageEchoes upsert error:', error.message)
  }
}

// Texto sem acento, minúsculo e sem espaços nas pontas — para comparar palavras digitadas.
const normText = (s: string) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
// A palavra (ou frase) aparece inteira no texto? Aceita plural simples (-s/-es). "prova" não casa com "comprovante".
const hasWord = (text: string, word: string): boolean => {
  const clean = (x: string) => ' ' + normText(x).replace(/[^a-z0-9]+/g, ' ').trim() + ' '
  const w = clean(word).trim()
  if (!w) return false
  const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^| )${esc}(s|es)?( |$)`).test(clean(text).trim())
}

// ── Custom flow state-machine processor ─────────────────────────────────────
async function processCustomFlow(
  institutionId:      string,
  remoteJid:          string,
  text:               string,
  flow:               any,
  isNewConversation:  boolean,
  interactiveChoiceId = '',  // raw Meta reply ID, e.g. 'opt_0', 'opt_1'
  isFile = false             // a mensagem do cliente é foto/PDF/áudio/vídeo
): Promise<void> {
  const bf0 = flow.bot_flow as { nodes: any[]; edges: any[] } | null
  if (!bf0?.nodes?.length) return
  // cópia rasa: o robô pode acrescentar passos temporários (ex.: chamar a equipe) sem mexer no fluxo salvo
  const bf = { nodes: [...bf0.nodes], edges: [...(bf0.edges || [])] }

  // 1. Fetch conversation state
  const { data: conv } = await supabase
    .from('whatsapp_conversations')
    .select('bot_current_node, bot_variables')
    .eq('institution_id', institutionId)
    .eq('remote_jid', remoteJid)
    .maybeSingle()

  let currentNodeId: string = isNewConversation ? 'start' : (conv?.bot_current_node || 'start')
  let variables: Record<string, string> = isNewConversation ? {} : (conv?.bot_variables || {})

  const findNode = (id: string) => bf.nodes.find((n: any) => n.id === id)

  // Support both old format (from/fromPort/to) and new format (fromNodeId/fromPortId/toNodeId)
  const PORT_ALIASES: Record<string, string> = {
    output: 'out', input: 'in', true: 'yes', false: 'no',
  }
  const normalizePort = (p: string) => PORT_ALIASES[p] ?? p

  const edgesFrom = (fromId: string, port?: string): any[] => {
    const normPort = port ? normalizePort(port) : undefined
    return bf.edges.filter((e: any) => {
      const eFrom = e.fromNodeId ?? e.from
      const ePort = normalizePort(e.fromPortId ?? e.fromPort ?? '')
      return eFrom === fromId && (!normPort || ePort === normPort)
    })
  }
  const nextId = (e: any): string => e.toNodeId ?? e.to

  function interp(str: string): string {
    const withVars = str.replace(/\{\{(\w+)\}\}/g, (_: string, k: string) => variables[k] ?? `{{${k}}}`)
    return fillHorario(withVars, flow as any)
  }

  let current = findNode(currentNodeId)
  // Fall back to first start node if stored id not found
  if (!current) {
    current = bf.nodes.find((n: any) => n.type === 'start')
    currentNodeId = current?.id ?? 'start'
  }

  // 2. Handle user input for the CURRENT node (before advancing)
  if (current?.type === 'question' && current.data?.variable && (text.trim() || (isFile && current.data?.acceptFile))) {
    variables[current.data.variable] = text.trim() || '[arquivo]'
    const nexts = edgesFrom(currentNodeId, 'out')
    if (nexts.length) { currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId) }
  } else if (current?.type === 'menu' && variables[`__menu_sent_${currentNodeId}`]) {
    // Menu was already displayed — process user's choice
    console.log('[MENU S2] resposta do menu, interactiveChoiceId:', interactiveChoiceId, '| texto:', text, '| options:', JSON.stringify(current.data?.options))
    const options    = current.data?.options || []
    const menuHeader = interp(current.data?.menuText || current.data?.text || 'Escolha uma opção:')

    // Priority 1: use raw interactive reply ID (opt_0, opt_1…) — direct index, no roundtrip
    let optIdx = -1
    if (/^opt_\d+$/.test(interactiveChoiceId)) {
      const parsed = parseInt(interactiveChoiceId.replace('opt_', ''), 10)
      if (parsed >= 0 && parsed < options.length) optIdx = parsed
    }
    // Fallback: parse 1-based number typed by user
    if (optIdx < 0) {
      const choice = parseInt(text.trim(), 10)
      if (!isNaN(choice)) {
        optIdx = options.findIndex((o: any, i: number) => (o.number ?? i + 1) === choice)
      }
    }

    // Palavras digitadas: se o texto bate com as palavras de UMA só opção (ou com o nome dela), vale como escolha.
    if (optIdx < 0 && text.trim()) {
      const t = normText(text)
      const hits = options.map((o: any, i: number) => {
        const kws = String(o.keywords || '').split(/[,\n;]/).map((x: string) => x.trim()).filter(Boolean)
        return (normText(o.text) === t || kws.some((k: string) => hasWord(text, k))) ? i : -1
      }).filter((i: number) => i >= 0)
      if (hits.length === 1) optIdx = hits[0]
    }

    // Resposta que o menu não entendeu: arquivo vira aviso simpático (não conta como erro);
    // texto inválido repete o menu e, na N-ésima vez, chama a equipe (configurável por escola e por menu).
    const invalidAnswer = async (): Promise<boolean> => {
      const key = `__invalid_${currentNodeId}`
      const tries = (parseInt(variables[key] || '0', 10) || 0) + 1
      const esc = current.data?.escalate || {}
      const maxTries = Number.isFinite(Number(esc.after)) && esc.after !== undefined ? Number(esc.after) : ((flow as any).invalid_max_tries ?? 2)
      const sendAgain = async (msg: string) => {
        await sendAutoMessage(institutionId, remoteJid, msg)
        await sendInteractiveMenu(institutionId, remoteJid, menuHeader, menuHeader, options)
        await supabase.from('whatsapp_conversations')
          .update({ bot_current_node: currentNodeId, bot_variables: variables })
          .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
      }
      if (isFile && !interactiveChoiceId) {
        await sendAgain('Recebi seu arquivo! 💚 Sobre qual assunto é?')
        return true
      }
      if (maxTries > 0 && tries >= maxTries) {
        const msg = esc.message || (flow as any).invalid_escalate_message || 'Vou chamar alguém da equipe para te ajudar. É só aguardar um instante. 💚'
        const tNode: any = { id: '__esc_t', type: 'transfer', data: { transferType: esc.assignee_id ? 'attendant' : 'general', assignee_id: esc.assignee_id, assignee_name: esc.assignee_name, message: msg, reason: `Robô não entendeu a resposta após ${tries} tentativa(s) no menu "${String(current.data?.menuText || current.data?.text || '').split('\n')[0].slice(0, 60)}"` } }
        bf.nodes.push(tNode)
        let first: any = tNode
        if (esc.tag) {
          const aNode: any = { id: '__esc_a', type: 'action', data: { actions: [{ actionType: 'add_conversation_tag', tag: esc.tag }] } }
          bf.nodes.push(aNode)
          bf.edges.push({ fromNodeId: '__esc_a', fromPortId: 'out', toNodeId: '__esc_t', toPortId: 'in' })
          first = aNode
        }
        delete variables[`__menu_sent_${currentNodeId}`]
        delete variables[key]
        currentNodeId = first.id; current = first
        return false   // segue para o loop, que executa a etiqueta e a transferência
      }
      variables[key] = String(tries)
      await sendAgain(current.data?.invalidText || (flow as any).invalid_text || 'Não entendi sua resposta 😊 Por favor escolha uma das opções abaixo:')
      return true
    }

    if (optIdx >= 0) {
      const opt = options[optIdx]
      // Edge fromPortId uses hyphen format (opt-0); Meta reply IDs use underscore (opt_0)
      let nexts = edgesFrom(currentNodeId, `opt-${optIdx}`)
      if (!nexts.length && opt.id) nexts = edgesFrom(currentNodeId, opt.id)
      if (nexts.length) {
        delete variables[`__menu_sent_${currentNodeId}`]
        delete variables[`__invalid_${currentNodeId}`]
        currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId)
      } else {
        // Valid index but no edge configured — re-prompt with interactive menu
        if (await invalidAnswer()) return
      }
    } else {
      // Unrecognised choice
      if (await invalidAnswer()) return
    }
  }

  // 3. Execute nodes until user input required or end reached
  let guard = 25
  while (current && guard-- > 0) {
    if (guard === 0) console.warn('[flow] guard limit reached — possible infinite loop in bot flow')
    const node = current
    console.log('[flow] nó:', node.id, 'tipo:', node.type, 'texto:', text)

    if (node.type === 'start') {
      const nexts = edgesFrom(node.id)
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'message') {
      const mediaType = node.data?.mediaType
      if (!mediaType || mediaType === 'text') {
        const msg = interp(node.data?.text || '')
        if (msg) await sendAutoMessage(institutionId, remoteJid, msg)
      } else if (['image', 'video', 'document', 'audio'].includes(mediaType)) {
        const mediaUrl = node.data?.mediaUrl
        if (mediaUrl) {
          try {
            const { data: phone } = await supabase
              .from('whatsapp_phone_numbers').select('phone_number_id')
              .eq('institution_id', institutionId).eq('is_active', true).single()
            const waConfig = await getWAConfig()
            if (phone?.phone_number_id && waConfig.accessToken) {
              const mediaBody: Record<string, any> = { link: mediaUrl }
              if (node.data?.caption) mediaBody.caption = interp(node.data.caption)
              if (mediaType === 'document' && node.data?.filename) mediaBody.filename = node.data.filename
              const resp = await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${waConfig.accessToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: remoteJid, type: mediaType, [mediaType]: mediaBody }),
              })
              if (resp.ok) {
                const d = await resp.json()
                await supabase.from('whatsapp_messages').insert({
                  institution_id: institutionId, remote_jid: remoteJid, message_id: d.messages?.[0]?.id,
                  instance_name: 'cloud-api', content: node.data?.caption || `[${mediaType}]`,
                  message_type: mediaType, media_url: mediaUrl, from_me: true, contact_name: '_bot_',
                  is_bot_message: true, automation: 'robo', status: 'sent', direction: 'outbound', timestamp: new Date().toISOString(),
                })
              } else { console.error('[flow] message media send failed:', await resp.text()) }
            }
          } catch (e) { console.error('[flow] message media node error:', e) }
        }
      } else if (mediaType === 'contact') {
        try {
          const { data: phone } = await supabase
            .from('whatsapp_phone_numbers').select('phone_number_id')
            .eq('institution_id', institutionId).eq('is_active', true).single()
          const waConfig = await getWAConfig()
          if (phone?.phone_number_id && waConfig.accessToken) {
            // wa_id precisa ser o número completo em E.164 sem formatação
            // (só dígitos, com DDI) — é o que a Cloud API usa pra reconhecer
            // o contato como "já no WhatsApp" e mostrar botão de conversa em
            // vez de "Convidar para o WhatsApp". Sem wa_id (ou com ele igual
            // a um "phone" formatado/incompleto), o destinatário sempre vê o
            // convite, mesmo com o número certo.
            const contactPhoneDigits = normalizeBrazilianInput(node.data?.contactPhone || '')
            const payload: Record<string, any> = {
              messaging_product: 'whatsapp', to: remoteJid, type: 'contacts',
              contacts: [{
                name: { formatted_name: node.data?.contactName || '', first_name: node.data?.contactName || '' },
                phones: contactPhoneDigits
                  ? [{ phone: `+${contactPhoneDigits}`, wa_id: contactPhoneDigits, type: 'CELL' }]
                  : [],
                ...(node.data?.contactCompany ? { org: { company: node.data.contactCompany } } : {}),
              }],
            }
            const resp = await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${waConfig.accessToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
            if (resp.ok) {
              const d = await resp.json()
              await supabase.from('whatsapp_messages').insert({
                institution_id: institutionId, remote_jid: remoteJid, message_id: d.messages?.[0]?.id,
                instance_name: 'cloud-api', content: `[Contato: ${node.data?.contactName}]`,
                message_type: 'contacts', from_me: true, contact_name: '_bot_',
                is_bot_message: true, automation: 'robo', status: 'sent', direction: 'outbound', timestamp: new Date().toISOString(),
              })
            }
          }
        } catch (e) { console.error('[flow] message contact send error:', e) }
      }
      const nexts = edgesFrom(node.id, 'out')
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'question') {
      const q = interp(node.data?.text || '')
      if (q) await sendAutoMessage(institutionId, remoteJid, q)
      break  // Wait for answer
    }

    if (node.type === 'menu') {
      const menuHeader  = interp(node.data?.menuText || node.data?.text || '')
      const options     = node.data?.options || []
      const optionsText = options.map((o: any, i: number) => `${i + 1}. ${o.text}`).join('\n')
      const fullText    = [menuHeader, optionsText].filter(Boolean).join('\n\n')
      console.log('[MENU] options:', JSON.stringify(options))
      console.log('[MENU] menuText:', menuHeader)
      console.log('[MENU] fullText:', fullText)
      console.log('[MENU] __menu_sent flag:', variables[`__menu_sent_${node.id}`])
      if (options.length > 0) {
        await sendInteractiveMenu(institutionId, remoteJid, menuHeader, menuHeader, options)
      } else if (fullText.trim()) {
        await sendAutoMessage(institutionId, remoteJid, fullText)
      }
      variables[`__menu_sent_${node.id}`] = 'true'
      break  // Section 4 saves currentNodeId and variables
    }

    if (node.type === 'transfer') {
      const transferMsg  = node.data?.message || node.data?.transferMessage
      const transferType = node.data?.transferType || 'attendant'
      const groupId      = node.data?.group_id

      // Schedule check: are we within business hours?
      const tz       = (flow as any).timezone || 'America/Sao_Paulo'
      const nowTz    = new Date(new Date().toLocaleString('en-US', { timeZone: tz }))
      const dayKeys  = ['SUN','MON','TUE','WED','THU','FRI','SAT']
      const curDay   = dayKeys[nowTz.getDay()]
      const curMins  = nowTz.getHours() * 60 + nowTz.getMinutes()
      const individualMode = (flow as any).schedule_mode === 'individual'
      const withinHours = await scheduleOpen(flow, institutionId, 'America/Sao_Paulo')

      const outsideMsg = fillHorario((flow as any).outside_hours_message || (flow as any).off_hours_message || '', flow as any)
      const lunchMsgText = autoOn(flow, 'almoco') ? fillHorario((flow as any).lunch_message || '', flow as any) : ''

      // Almoço da escola (Configurações > Horário): vale para todos, quando ligado.
      const schoolLunchNow = (() => {
        if (individualMode) return false   // no modo individual o almoço é de cada atendente
        const ls = (flow as any).lunch_start as string | null, le = (flow as any).lunch_end as string | null
        if (!ls || !le || !autoOn(flow, 'almoco')) return false
        const [a, b] = ls.split(':').map(Number), [c, d] = le.split(':').map(Number)
        return curMins >= a * 60 + b && curMins <= c * 60 + d
      })()
      const isOnLunch = (att: { lunch_start?: string | null; lunch_end?: string | null } | null) => {
        if (schoolLunchNow) return true
        if (!att?.lunch_start || !att?.lunch_end) return false
        const [lsh, lsm] = att.lunch_start.split(':').map(Number)
        const [leh, lem] = att.lunch_end.split(':').map(Number)
        return curMins >= lsh * 60 + lsm && curMins <= leh * 60 + lem
      }

      // Nota interna opcional: aparece só para os atendentes, nunca vai ao cliente.
      const transferReason = String(node.data?.reason || '').trim()
      if (transferReason) {
        await supabase.from('whatsapp_conversation_events').insert({
          institution_id: institutionId,
          remote_jid:     remoteJid,
          event_type:     'transfer',
          description:    `Motivo da transferência: ${interp(transferReason)}`,
        })
      }

      if (!withinHours && !node.data?.keepDestinationOffHours) {
        console.log('[flow] transfer bloqueado — fora do horário:', curDay, `${nowTz.getHours()}:${String(nowTz.getMinutes()).padStart(2,'0')}`)
        // Resolve um responsável de fallback: grupo (round-robin, mesmo critério
        // de timeout-check.ts) tem prioridade, depois o atendente fixo do flow.
        // Sem nenhum dos dois configurados, NÃO inventa um assigned_user_id — cai
        // em 'waiting' (sem dono), que é a única combinação que a fila "Aguardando
        // atendimento" e a RLS de atendente restrito enxergam. Atribuir a um
        // assigneeId inexistente e marcar status='open' deixava a conversa presa:
        // invisível pra quem não tem "ver todas as conversas" e o bot nunca mais
        // reagia a mensagens seguintes do cliente.
        let assigneeId:   string | null = null
        let assigneeName: string | null = null
        if ((flow as any).timeout_group_id) {
          const { data: group } = await supabase
            .from('whatsapp_groups').select('*').eq('id', (flow as any).timeout_group_id).maybeSingle()
          if (group?.member_ids?.length) {
            const availableSet = await getAvailableMemberIds(group.member_ids)
            const availableIds = group.member_ids.filter((id: string) => availableSet.has(id))
            if (availableIds.length) {
              const nextIndex = ((group.last_assigned_index ?? -1) + 1) % availableIds.length
              assigneeId = availableIds[nextIndex]
              const { data: u } = await supabase.from('users').select('full_name').eq('id', assigneeId).maybeSingle()
              assigneeName = (u as any)?.full_name || null
              await supabase.from('whatsapp_groups').update({ last_assigned_index: nextIndex }).eq('id', (flow as any).timeout_group_id)
            }
            // Grupo inteiro ausente: assigneeId fica null, cai no fallback pra
            // timeout_assignee_id (abaixo) ou, sem nenhum dos dois, 'waiting'.
          }
        }
        if (!assigneeId && (flow as any).timeout_assignee_id) {
          assigneeId = (flow as any).timeout_assignee_id
          const { data: assigneeUser } = await supabase
            .from('users').select('full_name').eq('id', assigneeId as string).single()
          assigneeName = (assigneeUser as any)?.full_name || (flow as any).timeout_assignee_name || null
        }

        await supabase.from('whatsapp_conversations')
          .update({
            // 'open' só quando realmente há um dono; sem assigneeId resolvido,
            // 'waiting' (assigned_user_id NULL) é a rede de segurança mínima.
            status:             assigneeId ? 'open' : 'waiting',
            bot_active:         false,
            assigned_user_id:   assigneeId,
            assigned_user_name: assigneeName,
            last_message_at:    new Date().toISOString(),
          })
          .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
        const spNow = await activeSpecialDate(flow, institutionId, tz)
        if (spNow && specialClosedNow(spNow, tz)) {
          // Data especial: o aviso do robô (before/only) já saiu na entrada; em 'after_robot' sai aqui, no lugar do "fora do horário".
          if (spNow.mode === 'after_robot' && !(await sentSpecialRecently(institutionId, remoteJid)))
            await sendAutoMessage(institutionId, remoteJid, fillHorario(spNow.message, flow as any), 'data_especial')
        } else if (outsideMsg && autoOn(flow, 'fora_horario')) await sendAutoMessage(institutionId, remoteJid, outsideMsg, 'fora_horario')
        await supabase.from('whatsapp_conversation_events').insert({
          institution_id: institutionId,
          remote_jid:     remoteJid,
          event_type:     'assignment',
          description:    `Atribuído automaticamente fora do horário para ${assigneeName || 'fila geral (sem responsável configurado)'}`,
        })
        currentNodeId = 'end'; break
      }

      let destLabel = ''   // destino real, para o histórico da conversa
      if (transferType === 'group' && groupId) {
        // Round-robin distribution across group members, skipping those on
        // lunch or marcados "Ausente" (users.is_available=false, toggle no
        // TopBar — não afeta conversas já atribuídas, só a escolha do próximo).
        const { data: group } = await supabase
          .from('whatsapp_groups').select('*').eq('id', groupId).maybeSingle()

        if (group && group.member_ids?.length > 0) {
          const { data: members } = await supabase
            .from('users').select('id,full_name,lunch_start,lunch_end,is_available,working_days,working_hours_start,working_hours_end')
            .in('id', group.member_ids)

          // Modo individual só restringe pelo horário de cada um quando alguém do grupo tem horário cadastrado.
          const ownHoursOn = individualMode && (members || []).some((m: any) => m.working_hours_start && m.working_hours_end && (m.working_days || []).length)
          // Find next available member (not on lunch, not ausente) starting after last assigned index
          const totalMembers = group.member_ids.length
          let assignee: any = null
          let newIndex = group.last_assigned_index
          for (let i = 1; i <= totalMembers; i++) {
            const idx      = ((group.last_assigned_index ?? -1) + i) % totalMembers
            const memberId = group.member_ids[idx]
            const member   = (members || []).find((m: any) => m.id === memberId)
            if (member && member.is_available !== false && !isOnLunch(member as any)
                && (!ownHoursOn || attendantInOwnHours(member, curDay, curMins))) {
              assignee = member; newIndex = idx; break
            }
          }

          if (!assignee) {
            // Ninguém disponível (todos em almoço e/ou ausentes): nunca deixa
            // status='open' sem dono — mesmo limbo já corrigido pro gate de
            // horário (invisível pra atendente sem "ver todas", bot para de
            // reagir). 'waiting' garante que apareça na fila geral.
            destLabel = 'fila geral (ninguém disponível no grupo)'
            console.log('[flow] nenhum membro disponível no grupo (almoço ou ausente):', group.name)
            // No modo individual, só avisa de almoço se alguém que está em horário está almoçando.
            const someoneOnLunch = !ownHoursOn || (members || []).some((m: any) => attendantInOwnHours(m, curDay, curMins) && isOnLunch(m))
            if (lunchMsgText && someoneOnLunch) await sendAutoMessage(institutionId, remoteJid, lunchMsgText, 'almoco')
            await supabase.from('whatsapp_conversations')
              .update({ bot_active: false, status: 'waiting' })
              .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
          } else {
            if (transferMsg) await sendAutoMessage(institutionId, remoteJid, interp(transferMsg))
            await supabase.from('whatsapp_conversations').update({
              assigned_user_id: assignee.id, assigned_user_name: assignee.full_name,
              bot_active: false, status: 'open',
            }).eq('institution_id', institutionId).eq('remote_jid', remoteJid)
            await supabase.from('whatsapp_groups')
              .update({ last_assigned_index: newIndex }).eq('id', groupId)
            destLabel = assignee.full_name
            console.log('[flow] grupo round-robin:', group.name, '→', assignee.full_name, `(índice ${newIndex})`)
          }
        } else {
          console.warn('[flow] grupo sem membros:', groupId)
          await supabase.from('whatsapp_conversations')
            .update({ bot_active: false })
            .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
        }
      } else if (transferType === 'general') {
        // Fila geral: nenhuma tentativa de atribuição — mesmo estado seguro já
        // usado quando ninguém está disponível (bot desligado, sem dono, visível
        // na fila "Aguardando atendimento" pra qualquer atendente da escola).
        destLabel = 'fila geral'
        if (transferMsg) await sendAutoMessage(institutionId, remoteJid, interp(transferMsg))
        await supabase.from('whatsapp_conversations').update({
          assigned_user_id: null, assigned_user_name: null,
          bot_active: false, status: 'waiting',
        }).eq('institution_id', institutionId).eq('remote_jid', remoteJid)
      } else {
        // Specific attendant
        const assigneeId = node.data?.assignee_id || node.data?.assigneeId
        if (assigneeId) {
          const { data: u } = await supabase
            .from('users').select('full_name,lunch_start,lunch_end').eq('id', assigneeId).maybeSingle()
          const assigneeName = (u as any)?.full_name || node.data.assignee_name || node.data.assigneeName || null

          if (isOnLunch(u as any)) {
            console.log('[flow] atendente em almoço, encaminhando mesmo assim:', assigneeName)
            if (lunchMsgText) await sendAutoMessage(institutionId, remoteJid, lunchMsgText, 'almoco')
          } else {
            if (transferMsg) await sendAutoMessage(institutionId, remoteJid, interp(transferMsg))
          }
          destLabel = assigneeName || 'atendente'
          await supabase.from('whatsapp_conversations').update({
            assigned_user_id: assigneeId, assigned_user_name: assigneeName,
            bot_active: false, status: 'open',
          }).eq('institution_id', institutionId).eq('remote_jid', remoteJid)
        } else {
          console.warn('[flow] transfer node has no assigneeId — deactivating bot without assigning')
          await supabase.from('whatsapp_conversations')
            .update({ bot_active: false })
            .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
        }
      }
      if (destLabel) {
        await supabase.from('whatsapp_conversation_events').insert({
          institution_id: institutionId,
          remote_jid:     remoteJid,
          event_type:     'transfer',
          description:    `Robô transferiu para ${destLabel}`,
        })
      }
      currentNodeId = 'end'; break
    }

    if (node.type === 'condition') {
      // Support legacy single-condition and new multi-condition array format
      const conditions: Array<Record<string, any>> = node.data?.conditions?.length
        ? node.data.conditions
        : node.data?.conditionType
          ? [{ conditionType: node.data.conditionType, operator: 'AND', ...node.data }]
          : []

      const results: boolean[] = []
      for (const cond of conditions) {
        let r = false
        if (cond.conditionType === 'business_hours') {
          r = await scheduleOpen(flow, institutionId, 'America/Fortaleza')
        } else if (cond.conditionType === 'lunch_break') {
          const tz  = flow.timezone || 'America/Fortaleza'
          const now = new Date(new Date().toLocaleString('en-US', { timeZone: tz }))
          // Respeita o interruptor de almoço e só vale com horários preenchidos (sem 12h–13h escondido).
          if (autoOn(flow, 'almoco') && flow.lunch_start && flow.lunch_end) {
            const [lsh, lsm] = String(flow.lunch_start).split(':').map(Number)
            const [leh, lem] = String(flow.lunch_end).split(':').map(Number)
            const cur = now.getHours() * 60 + now.getMinutes()
            r = cur >= lsh * 60 + lsm && cur <= leh * 60 + lem
          }
        } else if (cond.conditionType === 'keyword') {
          r = !!normText(cond.keyword) && normText(text).includes(normText(cond.keyword))
        } else if (cond.conditionType === 'first_message') {
          r = isNewConversation
        } else if (cond.conditionType === 'has_tag') {
          // [FIX P4] Case-insensitive + trimmed comparison (was .includes which is exact-match)
          const tag   = (cond.tag || '').trim().toLowerCase()
          const scope = cond.tagScope || 'conversation'
          const tagMatch = (arr: string[]) =>
            arr.some(t => t.trim().toLowerCase() === tag)
          console.log('[FLOW CONDITION] has_tag', { tag, scope })
          if (tag) {
            if (scope === 'conversation' || scope === 'both') {
              const { data: convTagData } = await supabase
                .from('whatsapp_conversations')
                .select('tags')
                .eq('institution_id', institutionId)
                .eq('remote_jid', remoteJid)
                .maybeSingle()
              r = tagMatch((convTagData?.tags as string[]) || [])
              console.log('[FLOW CONDITION] conv tags:', convTagData?.tags, '→', r)
            }
            if (!r && (scope === 'lead' || scope === 'both')) {
              const { data: convLead } = await supabase
                .from('whatsapp_conversations')
                .select('lead_id')
                .eq('institution_id', institutionId)
                .eq('remote_jid', remoteJid)
                .maybeSingle()
              if (convLead?.lead_id) {
                const { data: leadTagData } = await supabase
                  .from('leads')
                  .select('tags')
                  .eq('id', convLead.lead_id)
                  .maybeSingle()
                r = tagMatch(((leadTagData as any)?.tags as string[]) || [])
                console.log('[FLOW CONDITION] lead tags:', (leadTagData as any)?.tags, '→', r)
              }
            }
          }
        }
        results.push(r)
      }

      // Combine left-to-right: each condition's operator applies between it and the next
      let result = results[0] ?? false
      for (let i = 0; i < conditions.length - 1; i++) {
        const op = conditions[i].operator || 'AND'
        result = op === 'OR' ? result || results[i + 1] : result && results[i + 1]
      }

      // 'yes'/'no' (new) and 'true'/'false' (old) both resolved by normalizePort
      const nexts = edgesFrom(node.id, result ? 'yes' : 'no')
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'action' || node.type === 'lead') {
      // Support legacy single-action format and new multi-action array format
      const actions: Array<Record<string, any>> = node.data?.actions?.length
        ? node.data.actions
        : node.data?.actionType
          ? [{ actionType: node.data.actionType, ...node.data }]
          : []

      // Ações create_lead/upsert_lead: o insert antigo mandava status 'novo'
      // (leads_status_check só aceita new/contact/scheduled/visit/proposal/
      // enrolled/lost) e não mandava responsible_name/grade_interest/source
      // (NOT NULL sem default) — o banco rejeitava TODA criação e o erro não
      // era checado, então nenhum lead jamais foi criado pelo robô.
      // Status em português (valores antigos do FlowEditor) são traduzidos.
      const LEAD_STATUS_FROM_FLOW: Record<string, string> = { novo: 'new', contato: 'contact', matriculado: 'enrolled' }
      const toLeadStatus = (s?: string) => (s && (LEAD_STATUS_FROM_FLOW[s] || s)) || 'new'
      const botLeadResponsible = () => variables.nome_responsavel || variables.nome || remoteJid.replace(/@.*/, '')
      // Vincula o lead à conversa (se ainda sem lead) e ao contato — antes
      // create_lead não vinculava nada, e o vínculo só acontecia na próxima
      // mensagem via autoLinkLead.
      const linkBotLead = async (leadId: string, phone: string) => {
        await supabase.from('whatsapp_conversations')
          .update({ lead_id: leadId })
          .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
          .is('lead_id', null)
        await supabase.from('whatsapp_contacts')
          .update({ lead_id: leadId, type: 'lead' })
          .eq('institution_id', institutionId).eq('phone', phone)
      }

      for (const action of actions) {
        if (action.actionType === 'create_lead') {
          const phone  = remoteJid.replace(/@.*/, '')
          const noCode = phone.startsWith('55') ? phone.slice(2) : phone
          // Compara os 8 últimos dígitos: telefones salvos com espaço/traço
          // ("85 98562-3971") não eram reconhecidos e geravam lead duplicado.
          const digits = phone.replace(/\D/g, '')
          const last8 = digits.slice(-8)
          const { data: cands } = await supabase.from('leads').select('id, phone')
            .eq('institution_id', institutionId).is('deleted_at', null)
            .like('phone', `%${digits.slice(-4)}`).limit(50)
          const existing = (cands || []).find((l: any) => String(l.phone || '').replace(/\D/g, '').slice(-8) === last8)
          if (!existing) {
            const { data: created, error: createErr } = await supabase.from('leads').insert({
              institution_id:   institutionId,
              phone:            phone,
              responsible_name: botLeadResponsible(),
              student_name:     variables.nome_aluno || variables.nome || '',
              grade_interest:   '',
              source:           'WhatsApp',
              status:           'new',
              // Responsável opcional configurado na ação (assignee_id): o
              // lead já nasce com dono, sem depender de alguém criar à mão.
              assigned_to:      action.assignee_id || null,
            }).select('id').single()
            if (createErr) console.error('❌ [flow] create_lead insert error:', createErr.message)
            else if (created?.id) await linkBotLead(created.id, phone)
          }
        } else if (action.actionType === 'add_tag') {
          const tag = action.tag?.trim()
          if (tag) {
            const { data: conv } = await supabase.from('whatsapp_conversations')
              .select('tags').eq('institution_id', institutionId).eq('remote_jid', remoteJid).maybeSingle()
            const tags: string[] = conv?.tags || []
            if (!tags.includes(tag)) {
              await supabase.from('whatsapp_conversations')
                .update({ tags: [...tags, tag] })
                .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
            }
          }
        } else if (action.actionType === 'close_conversation') {
          await supabase.from('whatsapp_conversations')
            .update({ status: 'closed', bot_active: false, closed_at: new Date().toISOString() })
            .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
          await sendSurveyIfEnabled(institutionId, remoteJid)
        } else if (action.actionType === 'upsert_lead') {
          const phone  = remoteJid.replace(/@.*/, '')
          const noCode = phone.startsWith('55') ? phone.slice(2) : phone
          const { data: existingLead } = await supabase.from('leads').select('id')
            .eq('institution_id', institutionId)
            .or(`phone.eq.${phone},phone.eq.55${noCode},phone.eq.+55${noCode}`)
            .limit(1)
            .maybeSingle()
          const leadFields: Record<string, any> = {}
          if (action.student_name) leadFields.student_name = interp(action.student_name)
          if (action.email)        leadFields.email        = interp(action.email)
          if (action.status)       leadFields.status       = toLeadStatus(action.status)
          let upsertedLeadId: string | null = existingLead?.id ?? null
          if (existingLead) {
            if (Object.keys(leadFields).length) {
              const { error: updErr } = await supabase.from('leads').update(leadFields).eq('id', existingLead.id)
              if (updErr) console.error('❌ [flow] upsert_lead update error:', updErr.message)
            }
          } else {
            const { data: created, error: createErr } = await supabase.from('leads').insert({
              institution_id:   institutionId,
              phone:            phone,
              responsible_name: botLeadResponsible(),
              student_name:     leadFields.student_name || variables.nome_aluno || variables.nome || '',
              grade_interest:   '',
              source:           'WhatsApp',
              status:           toLeadStatus(action.status),
              ...(leadFields.email ? { email: leadFields.email } : {}),
            }).select('id').single()
            if (createErr) console.error('❌ [flow] upsert_lead insert error:', createErr.message)
            upsertedLeadId = created?.id ?? null
          }
          if (upsertedLeadId) await linkBotLead(upsertedLeadId, phone)
        } else if (action.actionType === 'add_conversation_tag') {
          const tag = (action.tag || '').trim()
          if (tag) {
            const { data: convTagData } = await supabase.from('whatsapp_conversations')
              .select('tags').eq('institution_id', institutionId).eq('remote_jid', remoteJid).maybeSingle()
            const tags: string[] = (convTagData?.tags as string[]) || []
            if (!tags.includes(tag)) {
              await supabase.from('whatsapp_conversations')
                .update({ tags: [...tags, tag] })
                .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
              await supabase.from('whatsapp_conversation_events').insert({
                institution_id: institutionId, remote_jid: remoteJid, event_type: 'tag',
                description: `Robô adicionou a etiqueta "${tag}"`,
              })
            }
          }
        } else if (action.actionType === 'remove_conversation_tag') {
          const tag = (action.tag || '').trim()
          if (tag) {
            const { data: convTagData } = await supabase.from('whatsapp_conversations')
              .select('tags').eq('institution_id', institutionId).eq('remote_jid', remoteJid).maybeSingle()
            const tags: string[] = (convTagData?.tags as string[]) || []
            if (tags.includes(tag)) {
              await supabase.from('whatsapp_conversations')
                .update({ tags: tags.filter((t: string) => t !== tag) })
                .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
              await supabase.from('whatsapp_conversation_events').insert({
                institution_id: institutionId, remote_jid: remoteJid, event_type: 'tag',
                description: `Robô removeu a etiqueta "${tag}"`,
              })
            }
          }
        }
      }
      const nexts = edgesFrom(node.id, 'out')
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'wait') {
      // Serverless: can't truly sleep — advance immediately
      const nexts = edgesFrom(node.id, 'out')
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'media') {
      const mediaUrl = node.data?.url || node.data?.mediaUrl
      if (mediaUrl) {
        const rawType = (node.data?.mediaType || 'image') as string
        const metaType = rawType === 'audio' ? 'audio'
          : rawType === 'video' ? 'video'
          : rawType === 'document' ? 'document'
          : 'image'
        try {
          const { data: phone } = await supabase
            .from('whatsapp_phone_numbers')
            .select('phone_number_id')
            .eq('institution_id', institutionId)
            .eq('is_active', true)
            .single()
          const waConfig = await getWAConfig()
          if (phone?.phone_number_id && waConfig.accessToken) {
            const mediaBody: Record<string, any> = { link: mediaUrl }
            if (node.data?.caption) mediaBody.caption = interp(node.data.caption)
            if (metaType === 'document' && node.data?.filename) mediaBody.filename = node.data.filename
            const payload: Record<string, any> = {
              messaging_product: 'whatsapp', recipient_type: 'individual',
              to: remoteJid, type: metaType, [metaType]: mediaBody,
            }
            const resp = await fetch(`${GRAPH_URL}/${phone.phone_number_id}/messages`, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${waConfig.accessToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
            if (resp.ok) {
              const d = await resp.json()
              await supabase.from('whatsapp_messages').insert({
                institution_id: institutionId, remote_jid: remoteJid,
                message_id: d.messages?.[0]?.id, instance_name: 'cloud-api',
                content: node.data?.caption || `[${metaType}]`,
                message_type: metaType, media_url: mediaUrl,
                from_me: true, contact_name: '_bot_', is_bot_message: true, automation: 'robo', status: 'sent',
                direction: 'outbound', timestamp: new Date().toISOString(),
              })
            } else {
              console.error('[flow] media send failed:', await resp.text())
            }
          }
        } catch (e) {
          console.error('[flow] media node send error:', e)
        }
      }
      const nexts = edgesFrom(node.id, 'out')
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'distribute') {
      const nexts = edgesFrom(node.id, 'out')
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'end') {
      if (node.data?.message) {
        await sendAutoMessage(institutionId, remoteJid, interp(node.data.message))
      }
      // "Somente concluir": fecha sem pesquisa e a próxima mensagem já recomeça o robô.
      const onlyConclude = node.data?.onlyConclude === true
      await supabase.from('whatsapp_conversations')
        .update({ status: 'closed', bot_active: false, assigned_user_id: null, assigned_user_name: null, closed_at: new Date().toISOString(), ...(onlyConclude ? { close_restart_bot: true } : {}) })
        .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
      if (!onlyConclude) await sendSurveyIfEnabled(institutionId, remoteJid)
      currentNodeId = 'end'; break
    }
    break
  }

  // 4. Persist conversation state
  await supabase.from('whatsapp_conversations').update({
    bot_current_node: currentNodeId,
    bot_variables:    variables,
  }).eq('institution_id', institutionId).eq('remote_jid', remoteJid)
}

// ── Full automated flow processor ───────────────────────────────────────────
async function processFlow(
  institutionId:      string,
  remoteJid:          string,
  text:               string,
  isNewConversation:  boolean,
  interactiveChoiceId = '',
  isFile = false
): Promise<void> {
  try {
    // a) Blacklist check
    const { data: blocked } = await supabase
      .from('whatsapp_blacklist')
      .select('id')
      .eq('institution_id', institutionId)
      .in('phone_number', Array.from(new Set([remoteJid.replace(/@.*/, ''), normalizePhone(remoteJid.replace(/@.*/, '')), remoteJid])))
      .limit(1)
      .maybeSingle()

    if (blocked) {
      console.log('[flow] número em blacklist, ignorando:', remoteJid)
      return
    }

    // b) Fetch flow configuration
    const { data: flow, error: flowErr } = await supabase
      .from('whatsapp_flows')
      .select('*')
      .eq('institution_id', institutionId)
      .maybeSingle()

    console.log('[FLOW] iniciando processFlow', {
      institutionId,
      remoteJid,
      isNewConversation,
      flowFound:      !!flow,
      flowErr:        flowErr?.message,
      is_active:      flow?.is_active,
      bot_enabled:    flow?.bot_enabled,
      botFlowNodes:   flow?.bot_flow?.nodes?.length ?? 0,
    })

    if (!flow || !flow.is_active) {
      console.log('[FLOW] sem fluxo ativo — is_active:', flow?.is_active, '| flow null?', !flow)
      return
    }

    // Humano já atendendo (bot desativado quando o atendente respondeu) —
    // nunca deixa o robô processar essa conversa, nem no fluxo customizado
    // nem no fluxo padrão (menu_enabled). Sem isso, a seção "Menu choice"
    // do fluxo padrão respondia e podia até reatribuir a conversa mesmo com
    // um atendente humano já conversando (race condition cliente↔atendente↔bot).
    const { data: guardConvState } = await supabase
      .from('whatsapp_conversations')
      .select('bot_active, assigned_user_id, bot_variables, status, capture_bot_skipped, broadcast_bot_skipped')
      .eq('institution_id', institutionId)
      .eq('remote_jid', remoteJid)
      .maybeSingle()

    if (guardConvState?.bot_active === false && guardConvState?.assigned_user_id) {
      console.log('[flow] humano atendendo, robô pausado (guard global)')
      return
    }

    // Gatilho de Captação Inteligente pulou o robô neste atendimento — nas
    // mensagens seguintes (conversa sem dono em 'waiting') o fluxo também não
    // roda; senão a seção "Menu choice" do fluxo padrão podia responder e
    // reatribuir. A flag é limpa pelo webhook no próximo atendimento novo.
    if ((guardConvState as any)?.capture_bot_skipped === true) {
      console.log('[flow] robô pulado pela Captação Inteligente neste atendimento')
      return
    }
    // Mesma regra pra campanha de Transmissão com "pular robô".
    if ((guardConvState as any)?.broadcast_bot_skipped === true) {
      console.log('[flow] robô pulado pela campanha de Transmissão neste atendimento')
      return
    }

    // c) Custom bot_flow — highest priority, bypasses working-hours gate entirely.
    //    The flow itself can handle off-hours via condition nodes.
    if (flow.bot_enabled && flow.bot_flow?.nodes?.length) {
      // Reaproveita a leitura do guard acima — mesma linha, sem round-trip extra.
      const convState = guardConvState

      // Data especial (feriado, recesso...): avisa antes do robô ou no lugar dele.
      const spTz = (flow as any).timezone || 'America/Sao_Paulo'
      const spEntry = await activeSpecialDate(flow, institutionId, spTz)
      if (spEntry && specialClosedNow(spEntry, spTz) && (spEntry.mode === 'only_message' || spEntry.mode === 'before_robot')) {
        if (!(await sentSpecialRecently(institutionId, remoteJid)))
          await sendAutoMessage(institutionId, remoteJid, fillHorario(spEntry.message, flow as any), 'data_especial')
        if (spEntry.mode === 'only_message') {
          if (convState?.bot_active !== false) await assignOffHoursFallback(flow, institutionId, remoteJid, `Data especial (${spEntry.name})`)
          return
        }
      }

      console.log('[FLOW] convState:', { bot_active: convState?.bot_active, assigned_user_id: convState?.assigned_user_id })

      // ── button/list reply mid-flow: honour __menu_sent_* regardless of isNewConversation ──
      const botVars = (convState?.bot_variables as Record<string, string>) || {}
      const hasMenuPending = !!interactiveChoiceId && Object.keys(botVars).some(k => k.startsWith('__menu_sent_'))
      if (hasMenuPending) {
        await processCustomFlow(institutionId, remoteJid, text, flow, false, interactiveChoiceId, isFile)
        return
      }

      // Bot already running — continue flow from current node
      if (convState?.bot_active === true) {
        await processCustomFlow(institutionId, remoteJid, text, flow, false, interactiveChoiceId, isFile)
        return
      }

      // Human agent attending — skip bot entirely
      if (convState?.bot_active === false && convState?.assigned_user_id) {
        console.log('[flow] humano atendendo, robô pausado')
        return
      }

      // bot_active=false + no assignee: only activate for truly first messages
      if (isNewConversation) {
        // Mensagens do bot não contam como "histórico": a resposta automática
        // de um gatilho de Captação Inteligente (sem "pular robô") é gravada
        // antes deste ponto e, contada, impediria o robô de começar. Sem
        // gatilho não muda nada — mensagem de bot sempre vem depois de uma
        // mensagem do cliente, que já conta.
        const { count } = await supabase
          .from('whatsapp_messages')
          .select('id', { count: 'exact', head: true })
          .eq('remote_jid', remoteJid)
          .eq('institution_id', institutionId)
          .or('is_bot_message.is.null,is_bot_message.eq.false')

        if ((count ?? 0) <= 1) {
          const { error: botErr } = await supabase.from('whatsapp_conversations').update({
            bot_active: true, bot_current_node: null, bot_variables: {},
          }).eq('institution_id', institutionId).eq('remote_jid', remoteJid)
          if (botErr) console.error('❌ bot activation error:', botErr.message)
          await processCustomFlow(institutionId, remoteJid, text, flow, true, interactiveChoiceId, isFile)
        } else {
          console.log('[flow] conversa reaberta com histórico, robô não ativado')
        }
        return
      }

      // Not new + bot_active=false + no assignee: bot terminou e ninguém foi
      // atribuído (herança do limbo status='open'+assigned_user_id NULL do gate
      // de horário antigo, ou qualquer outra origem — dado antigo já existente).
      // Nunca ignora silenciosamente uma mensagem nova do cliente: se a conversa
      // ainda estiver marcada 'open' (não deveria mais acontecer via o gate de
      // horário, que agora só usa 'open' com dono real), devolve pra 'waiting'
      // pra aparecer na fila "Aguardando atendimento" de quem tem permissão de
      // ver todas. Já 'waiting'/'closed' não mexe — não é essa mensagem que
      // decide reabrir uma conversa encerrada.
      if (convState?.status === 'open') {
        await supabase.from('whatsapp_conversations')
          .update({ status: 'waiting', last_message_at: new Date().toISOString() })
          .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
        console.log('[flow] robô inativo e sem atendente — conversa em limbo (open+sem dono), devolvida pra waiting')
      } else {
        console.log('[flow] robô inativo e sem atendente, ignorando')
      }
      return
    }

    // Bot desligado (toggle "Bot Habilitado" na UI, campo bot_enabled) — até
    // aqui só flow.is_active era checado (linha acima, no topo da função), e
    // nenhuma tela nunca seta is_active=false; bot_enabled é o campo real que
    // o toggle mexe. Sem essa checagem, desligar o bot só parava o fluxo
    // customizado (bloco `if (flow.bot_enabled && flow.bot_flow?...)` acima)
    // — o fluxo padrão legado (boas-vindas + menu + transferência automática,
    // abaixo) continuava rodando de qualquer jeito.
    if (!flow.bot_enabled) {
      console.log('[flow] bot_enabled=false — fluxo padrão legado não roda, conversa segue pra fila humana')
      return
    }

    // d) Standard flow: working hours check (only reached when no custom bot_flow)
    const tz             = flow.timezone || 'America/Fortaleza'
    const now            = new Date(new Date().toLocaleString('en-US', { timeZone: tz }))
    const dayKeys        = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
    const currentDay     = dayKeys[now.getDay()]
    const isWorkingDay   = ((flow.working_days as string[]) ?? []).includes(currentDay)
    const [startH, startM] = (flow.working_start || '08:00').split(':').map(Number)
    const [endH,   endM  ] = (flow.working_end   || '18:00').split(':').map(Number)
    const currentMin     = now.getHours() * 60 + now.getMinutes()
    const isWorkingHours = currentMin >= startH * 60 + startM && currentMin <= endH * 60 + endM
    // scheduleOpen também considera feriado/data especial em qualquer modo (antes o modo geral ignorava)
    const isOpen         = await scheduleOpen(flow, institutionId, 'America/Fortaleza')

    console.log('[HORARIO]', {
      timezone:       flow.timezone,
      currentDay,
      isWorkingDay,
      working_days:   flow.working_days,
      currentTime:    `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`,
      working_start:  flow.working_start,
      working_end:    flow.working_end,
      isWorkingHours,
      isOpen,
    })

    // Off-hours: only notify on new conversations
    if (!isOpen) {
      const spStd = await activeSpecialDate(flow, institutionId, flow.timezone || 'America/Fortaleza')
      const spStdClosed = !!spStd && specialClosedNow(spStd, flow.timezone || 'America/Fortaleza')
      if (isNewConversation && (spStdClosed || flow.off_hours_message)) {
        // Mesma resolução de fallback do nó 'transfer' (grupo round-robin →
        // atendente fixo → 'waiting' sem dono) — ver comentário lá pra detalhe
        // do porquê nunca deixar status='open' com assigned_user_id NULL.
        let assigneeId:   string | null = null
        let assigneeName: string | null = null
        if ((flow as any).timeout_group_id) {
          const { data: group } = await supabase
            .from('whatsapp_groups').select('*').eq('id', (flow as any).timeout_group_id).maybeSingle()
          if (group?.member_ids?.length) {
            const availableSet = await getAvailableMemberIds(group.member_ids)
            const availableIds = group.member_ids.filter((id: string) => availableSet.has(id))
            if (availableIds.length) {
              const nextIndex = ((group.last_assigned_index ?? -1) + 1) % availableIds.length
              assigneeId = availableIds[nextIndex]
              const { data: u } = await supabase.from('users').select('full_name').eq('id', assigneeId).maybeSingle()
              assigneeName = (u as any)?.full_name || null
              await supabase.from('whatsapp_groups').update({ last_assigned_index: nextIndex }).eq('id', (flow as any).timeout_group_id)
            }
            // Grupo inteiro ausente: assigneeId fica null, cai no fallback pra
            // timeout_assignee_id (abaixo) ou, sem nenhum dos dois, 'waiting'.
          }
        }
        if (!assigneeId && (flow as any).timeout_assignee_id) {
          assigneeId = (flow as any).timeout_assignee_id
          const { data: assigneeUser } = await supabase
            .from('users').select('full_name').eq('id', assigneeId as string).single()
          assigneeName = (assigneeUser as any)?.full_name || (flow as any).timeout_assignee_name || null
        }

        await supabase.from('whatsapp_conversations')
          .update({
            status:             assigneeId ? 'open' : 'waiting',
            bot_active:         false,
            assigned_user_id:   assigneeId,
            assigned_user_name: assigneeName,
            last_message_at:    new Date().toISOString(),
          })
          .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
        if (spStdClosed) await sendAutoMessage(institutionId, remoteJid, fillHorario(spStd!.message, flow), 'data_especial')
        else if (autoOn(flow, 'fora_horario')) await sendAutoMessage(institutionId, remoteJid, fillHorario(flow.off_hours_message, flow), 'fora_horario')
        await supabase.from('whatsapp_conversation_events').insert({
          institution_id: institutionId,
          remote_jid:     remoteJid,
          event_type:     'assignment',
          description:    `Atribuído automaticamente fora do horário para ${assigneeName || 'fila geral (sem responsável configurado)'}`,
        })
      }
      return
    }

    // e) Standard flow: new conversation → welcome + menu
    if (isNewConversation) {
      const { data: recentAuto } = await supabase
        .from('whatsapp_messages')
        .select('id')
        .eq('institution_id', institutionId)
        .eq('remote_jid', remoteJid)
        .eq('from_me', true)
        .gte('timestamp', new Date(Date.now() - 5 * 60_000).toISOString())
        .maybeSingle()

      if (!recentAuto) {
        if (flow.welcome_message) {
          await sendAutoMessage(institutionId, remoteJid, fillHorario(flow.welcome_message, flow))
        }
        if (flow.menu_enabled && flow.menu_message) {
          await sendAutoMessage(institutionId, remoteJid, fillHorario(flow.menu_message, flow))
        }
      } else {
        console.log('[flow] boas-vindas suprimidas (mensagem automática recente)')
      }
      return
    }

    // e) Menu choice: user typed a number or keyword
    if (flow.menu_enabled) {
      const menuOptions: any[] = flow.menu_options || []
      const trimmed = text.trim()
      const num = parseInt(trimmed, 10)
      const menuChoice = menuOptions.find((o: any) =>
        (!isNaN(num) && o.number === num) || o.keyword === trimmed
      )

      if (menuChoice) {
        const responseMsg = menuChoice.response || menuChoice.response_message
        if (responseMsg) await sendAutoMessage(institutionId, remoteJid, responseMsg)

        const convUpdates: any = { bot_active: false }
        if (menuChoice.assignee_id) {
          let assigneeName: string | null = menuChoice.assignee_name || null
          if (!assigneeName) {
            const { data: u } = await supabase
              .from('users').select('name').eq('id', menuChoice.assignee_id).maybeSingle()
            assigneeName = (u as any)?.name || null
          }
          convUpdates.assigned_user_id   = menuChoice.assignee_id
          convUpdates.assigned_user_name = assigneeName
        }
        await supabase.from('whatsapp_conversations').update(convUpdates)
          .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
        const { error: evtErr } = await supabase.from('whatsapp_conversation_events').insert({
          institution_id: institutionId,
          remote_jid:     remoteJid,
          event_type:     'transfer',
          description:    `Robô transferiu para ${convUpdates.assigned_user_name || 'atendente'} via opção ${trimmed}`,
        })
        if (evtErr) console.error('❌ event insert error:', evtErr.message)
        console.log('[flow] menu option:', trimmed, '→ assignee:', convUpdates.assigned_user_name)
        return
      }

      // Invalid number typed — resend menu
      if (!isNaN(num) && menuOptions.length > 0 && flow.menu_message) {
        await sendAutoMessage(institutionId, remoteJid, fillHorario(flow.menu_message, flow))
        return
      }
    }

    // f) "Bot message count → transfer to default assignee after threshold"
    // removido: dependia de flow.default_assignee_id, coluna que não existe em
    // whatsapp_flows — a condição `&& flow.default_assignee_id` era sempre
    // false (undefined), então este bloco nunca executava.

  } catch (e) {
    console.error('❌ processFlow error:', e)
  }
}

// ── Send text message via Áion platform_whatsapp ────────────────────────────
async function sendAionMessage(to: string, text: string): Promise<void> {
  try {
    const { data: platformWA } = await supabase
      .from('platform_whatsapp')
      .select('phone_number_id, access_token')
      .eq('connected', true)
      .maybeSingle()

    if (!platformWA?.phone_number_id || !platformWA.access_token) return

    const resp = await fetch(`${GRAPH_URL}/${platformWA.phone_number_id}/messages`, {
      method:  'POST',
      headers: {
        'Authorization': `Bearer ${platformWA.access_token}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text },
      }),
    })

    if (resp.ok) {
      const d = await resp.json()
      await supabase.from('whatsapp_messages').insert({
        institution_id: null,
        remote_jid:     to,
        message_id:     d.messages?.[0]?.id,
        instance_name:  'cloud-api',
        content:        text,
        message_type:   'text',
        from_me:        true,
        contact_name:   '_bot_',
        is_bot_message: true,
        status:         'sent',
        direction:      'outbound',
        is_aion_inbox:  true,
        timestamp:      new Date().toISOString(),
      })
    }
  } catch (e) {
    console.error('❌ sendAionMessage error:', e)
  }
}

// ── Send interactive menu via Áion platform_whatsapp ─────────────────────────
async function sendAionInteractiveMenu(
  to:         string,
  headerText: string,
  bodyText:   string,
  options:    Array<{ text: string }>
): Promise<void> {
  const fallbackText = [headerText, options.map((o, i) => `${i + 1}. ${o.text}`).join('\n')]
    .filter(Boolean).join('\n\n')

  try {
    const { data: platformWA } = await supabase
      .from('platform_whatsapp')
      .select('phone_number_id, access_token')
      .eq('connected', true)
      .maybeSingle()

    if (!platformWA?.phone_number_id || !platformWA.access_token) {
      if (fallbackText.trim()) await sendAionMessage(to, fallbackText)
      return
    }

    const count = Math.min(options.length, 10)
    let interactive: any

    if (count <= 3) {
      interactive = {
        type: 'button',
        body: { text: (bodyText || headerText).slice(0, 1024) },
        action: {
          buttons: options.slice(0, 3).map((o, i) => ({
            type:  'reply',
            reply: { id: `opt_${i}`, title: o.text.slice(0, 20) },
          })),
        },
      }
      if (headerText && bodyText && headerText !== bodyText) {
        interactive.header = { type: 'text', text: headerText.slice(0, 60) }
      }
    } else {
      interactive = {
        type: 'list',
        body: { text: (bodyText || headerText).slice(0, 1024) },
        action: {
          button: 'Ver opções',
          sections: [{
            title: 'Opções',
            rows: options.slice(0, 10).map((o, i) => ({
              id:    `opt_${i}`,
              title: o.text.slice(0, 24),
            })),
          }],
        },
      }
      if (headerText && bodyText && headerText !== bodyText) {
        interactive.header = { type: 'text', text: headerText.slice(0, 60) }
      }
    }

    const resp = await fetch(`${GRAPH_URL}/${platformWA.phone_number_id}/messages`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${platformWA.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type:    'individual',
        to,
        type:              'interactive',
        interactive,
      }),
    })

    if (resp.ok) {
      const d = await resp.json()
      await supabase.from('whatsapp_messages').insert({
        institution_id: null,
        remote_jid:     to,
        message_id:     d.messages?.[0]?.id,
        instance_name:  'cloud-api',
        content:        fallbackText,
        message_type:   'interactive',
        from_me:        true,
        contact_name:   '_bot_',
        is_bot_message: true,
        status:         'sent',
        direction:      'outbound',
        is_aion_inbox:  true,
        timestamp:      new Date().toISOString(),
      })
    } else {
      if (fallbackText.trim()) await sendAionMessage(to, fallbackText)
    }
  } catch (e) {
    console.error('❌ sendAionInteractiveMenu error:', e)
    try { if (fallbackText.trim()) await sendAionMessage(to, fallbackText) } catch {}
  }
}

// ── Send a CTA URL button via Áion platform_whatsapp ──────────────────────────
// Usado pela resposta automática de aion_keywords quando cta_button_text e
// cta_button_url estão preenchidos (ver CampaignsTab). Cai pra texto puro
// (sendAionMessage) se platformWA não estiver conectado ou se o envio falhar.
async function sendAionCtaButton(
  to:         string,
  bodyText:   string,
  buttonText: string,
  buttonUrl:  string
): Promise<void> {
  try {
    const { data: platformWA } = await supabase
      .from('platform_whatsapp')
      .select('phone_number_id, access_token')
      .eq('connected', true)
      .maybeSingle()

    if (!platformWA?.phone_number_id || !platformWA.access_token) {
      await sendAionMessage(to, bodyText)
      return
    }

    const resp = await fetch(`${GRAPH_URL}/${platformWA.phone_number_id}/messages`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${platformWA.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type:    'individual',
        to,
        type:              'interactive',
        interactive: {
          type: 'cta_url',
          body: { text: bodyText.slice(0, 1024) },
          action: {
            name: 'cta_url',
            parameters: {
              display_text: buttonText.slice(0, 20),
              url:          buttonUrl,
            },
          },
        },
      }),
    })

    if (resp.ok) {
      const d = await resp.json()
      await supabase.from('whatsapp_messages').insert({
        institution_id: null,
        remote_jid:     to,
        message_id:     d.messages?.[0]?.id,
        instance_name:  'cloud-api',
        content:        bodyText,
        message_type:   'interactive',
        from_me:        true,
        contact_name:   '_bot_',
        is_bot_message: true,
        status:         'sent',
        direction:      'outbound',
        is_aion_inbox:  true,
        timestamp:      new Date().toISOString(),
      })
    } else {
      await sendAionMessage(to, bodyText)
    }
  } catch (e) {
    console.error('❌ sendAionCtaButton error:', e)
    try { await sendAionMessage(to, bodyText) } catch {}
  }
}

// ── Simplified flow processor for the Áion inbox ─────────────────────────────
// Handles node types: start, message, menu, transfer, end
async function processAionFlow(
  flow:               any,
  remoteJid:          string,
  text:               string,
  interactiveChoiceId: string,
  isNewConversation:  boolean
): Promise<void> {
  const bf = flow.bot_flow as { nodes: any[]; edges: any[] } | null
  if (!bf?.nodes?.length) return

  // Fetch current conversation state
  const { data: conv } = await supabase
    .from('whatsapp_conversations')
    .select('bot_current_node, bot_variables')
    .eq('is_aion_inbox', true)
    .eq('remote_jid', remoteJid)
    .maybeSingle()

  let currentNodeId: string = isNewConversation ? 'start' : (conv?.bot_current_node || 'start')
  let variables: Record<string, string> = isNewConversation ? {} : ((conv?.bot_variables as Record<string, string>) || {})

  const findNode = (id: string) => bf.nodes.find((n: any) => n.id === id)

  const PORT_ALIASES: Record<string, string> = { output: 'out', input: 'in', true: 'yes', false: 'no' }
  const normalizePort = (p: string) => PORT_ALIASES[p] ?? p

  const edgesFrom = (fromId: string, port?: string): any[] => {
    const normPort = port ? normalizePort(port) : undefined
    return bf.edges.filter((e: any) => {
      const eFrom = e.fromNodeId ?? e.from
      const ePort = normalizePort(e.fromPortId ?? e.fromPort ?? '')
      return eFrom === fromId && (!normPort || ePort === normPort)
    })
  }
  const nextId = (e: any): string => e.toNodeId ?? e.to

  let current = findNode(currentNodeId)
  if (!current) {
    current = bf.nodes.find((n: any) => n.type === 'start')
    currentNodeId = current?.id ?? 'start'
  }

  // Handle user reply to a pending menu
  if (current?.type === 'menu' && variables[`__menu_sent_${currentNodeId}`]) {
    const options    = current.data?.options || []
    const menuHeader = current.data?.menuText || current.data?.text || 'Escolha uma opção:'

    let optIdx = -1
    if (/^opt_\d+$/.test(interactiveChoiceId)) {
      const parsed = parseInt(interactiveChoiceId.replace('opt_', ''), 10)
      if (parsed >= 0 && parsed < options.length) optIdx = parsed
    }
    if (optIdx < 0) {
      const choice = parseInt(text.trim(), 10)
      if (!isNaN(choice)) {
        optIdx = options.findIndex((_: any, i: number) => i + 1 === choice)
      }
    }

    if (optIdx >= 0) {
      let nexts = edgesFrom(currentNodeId, `opt-${optIdx}`)
      if (!nexts.length && options[optIdx]?.id) nexts = edgesFrom(currentNodeId, options[optIdx].id)
      if (nexts.length) {
        delete variables[`__menu_sent_${currentNodeId}`]
        currentNodeId = nextId(nexts[0])
        current       = findNode(currentNodeId)
      } else {
        await sendAionMessage(remoteJid, 'Não entendi sua resposta 😊 Por favor escolha uma das opções abaixo:')
        await sendAionInteractiveMenu(remoteJid, menuHeader, menuHeader, options)
        await supabase.from('whatsapp_conversations')
          .update({ bot_current_node: currentNodeId, bot_variables: variables })
          .eq('is_aion_inbox', true).eq('remote_jid', remoteJid)
        return
      }
    } else {
      await sendAionMessage(remoteJid, 'Não entendi sua resposta 😊 Por favor escolha uma das opções abaixo:')
      await sendAionInteractiveMenu(remoteJid, menuHeader, menuHeader, options)
      await supabase.from('whatsapp_conversations')
        .update({ bot_current_node: currentNodeId, bot_variables: variables })
        .eq('is_aion_inbox', true).eq('remote_jid', remoteJid)
      return
    }
  }

  // Execute nodes until user input required or end reached
  let guard = 20
  while (current && guard-- > 0) {
    const node = current

    if (node.type === 'start') {
      const nexts = edgesFrom(node.id)
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'message') {
      const msg = node.data?.text || ''
      if (msg) await sendAionMessage(remoteJid, msg)
      const nexts = edgesFrom(node.id, 'out')
      if (!nexts.length) break
      currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
    }

    if (node.type === 'menu') {
      const menuHeader = node.data?.menuText || node.data?.text || ''
      const options    = node.data?.options || []
      if (options.length > 0) {
        await sendAionInteractiveMenu(remoteJid, menuHeader, menuHeader, options)
      } else if (menuHeader.trim()) {
        await sendAionMessage(remoteJid, menuHeader)
      }
      variables[`__menu_sent_${node.id}`] = 'true'
      break
    }

    if (node.type === 'transfer') {
      const transferMsg = node.data?.message || node.data?.transferMessage
      if (transferMsg) await sendAionMessage(remoteJid, transferMsg)
      await supabase.from('whatsapp_conversations')
        .update({ bot_active: false, status: 'open' })
        .eq('is_aion_inbox', true).eq('remote_jid', remoteJid)
      currentNodeId = 'end'
      break
    }

    if (node.type === 'end') {
      if (node.data?.message) await sendAionMessage(remoteJid, node.data.message)
      await supabase.from('whatsapp_conversations')
        .update({ bot_active: false, status: 'open' })
        .eq('is_aion_inbox', true).eq('remote_jid', remoteJid)
      currentNodeId = 'end'
      break
    }

    // Skip unknown node types — advance via 'out' port
    const nexts = edgesFrom(node.id, 'out')
    if (!nexts.length) break
    currentNodeId = nextId(nexts[0]); current = findNode(currentNodeId); continue
  }

  // Persist flow state
  await supabase.from('whatsapp_conversations')
    .update({ bot_current_node: currentNodeId, bot_variables: variables })
    .eq('is_aion_inbox', true).eq('remote_jid', remoteJid)
}

// ── Áion corporate inbox processor ──────────────────────────────────────────
async function detectAionQueue(rawPhone: string, supabase: ReturnType<typeof createClient>): Promise<string> {
  const phone = rawPhone.replace(/\D/g, '').replace(/^55/, '')

  const { data: lead } = await supabase
    .from('crm_leads')
    .select('id, stage')
    .or(`phone.ilike.%${phone}%`)
    .maybeSingle()
  if (lead && lead.stage !== 'cliente') return 'leads'

  const { data: inst } = await supabase
    .from('institutions')
    .select('id')
    .or(`phone.ilike.%${phone}%`)
    .eq('plan_status', 'active')
    .maybeSingle()
  if (inst) return 'schools'

  return 'general'
}

// Lead e WhatsApp são a mesma coisa no Inbox Áion: acha o lead do CRM pelo telefone (ou cria, em
// "interesse"/origem WhatsApp, se for número novo) e amarra na conversa (aion_lead_id).
async function linkAionLead(supabase: any, rawPhone: string, remoteJid: string, name: string, createIfMissing: boolean) {
  try {
    const clean = rawPhone.replace(/^55/, '')
    const { data: found } = await supabase.from('crm_leads').select('id').ilike('phone', `%${clean}%`).limit(1)
    let leadId: string | null = found?.[0]?.id ?? null
    if (!leadId && createIfMissing) {
      const now = new Date().toISOString()
      const { data: ins, error } = await supabase.from('crm_leads')
        .insert({ name, phone: rawPhone, origin: 'whatsapp', stage: 'interesse', created_at: now, updated_at: now })
        .select('id').maybeSingle()
      if (error) console.error('❌ [aion] erro ao criar lead automático:', error)
      leadId = ins?.id ?? null
    }
    if (!leadId) return
    const { error: linkErr } = await supabase.from('whatsapp_conversations')
      .update({ aion_lead_id: leadId })
      .eq('is_aion_inbox', true).eq('remote_jid', remoteJid).is('aion_lead_id', null)
    if (linkErr) console.error('❌ [aion] erro ao ligar lead à conversa:', linkErr)
  } catch (e) { console.error('❌ [aion] linkAionLead:', e) }
}

async function processAionMessage({
  msg,
  value,
  supabase,
  platformWAId = '',
}: {
  msg: any
  value: any
  supabase: ReturnType<typeof createClient>
  platformWAId?: string
}): Promise<void> {
  try {
    // Normalizado (fonte de verdade — ver comentário de normalizePhone acima)
    // em vez de usar msg.from cru: números BR chegam da Meta às vezes sem o
    // 9º dígito, então o remote_jid cru divergia do que raio-x-followup e
    // outras origens "outbound-first" já gravam, causando conversas
    // duplicadas para o mesmo contato.
    const remoteJid   = normalizePhone((msg.from as string).replace(/@.*/, ''))
    const rawPhone    = remoteJid
    const contactName = profileName(value.contacts?.[0]?.profile?.name) || remoteJid
    const msgType     = (msg.type as string) || 'text'
    const timestamp   = new Date(parseInt(msg.timestamp) * 1000).toISOString()

    // ── Reaction — mesmo padrão do lado escola (linha ~2159): atualiza a
    // mensagem original, não cria linha nova, e não mexe em conversa/unread
    // (não é uma mensagem nova pedindo resposta do atendente). Antes disso,
    // processAionMessage não tinha esse caso e a reação virava uma linha
    // órfã com message_type='reaction', nunca aparecendo anexada à mensagem
    // reagida no frontend (que só lê a coluna `reaction` da msg original).
    if (msgType === 'reaction') {
      const { message_id: reactionTargetId, emoji } = (msg as any).reaction || {}
      if (reactionTargetId) {
        const emojiValue = emoji || null // null = reação removida
        const { error: reactionErr } = await supabase
          .from('whatsapp_messages')
          .update({ reaction: emojiValue })
          .eq('message_id', reactionTargetId)
          .eq('is_aion_inbox', true)
        if (reactionErr) console.error('❌ [aion] erro ao gravar reaction:', reactionErr)
        console.log('[aion] reaction', emojiValue, 'em', reactionTargetId)
      }
      return
    }

    const text =
      msg.text?.body        ||
      msg.image?.caption    ||
      msg.video?.caption    ||
      msg.document?.caption ||
      ''

    // Extract interactive reply ID (roteamento de bot) + título legível (o
    // que o usuário efetivamente clicou) — mesmo padrão do lado escola
    // (linha ~2189-2204). Antes só capturava o ID (opt_0, opt_1...), então
    // o content gravado abaixo caía sempre no placeholder genérico
    // `[interactive]`, nunca no texto real do botão.
    let interactiveChoiceId = ''
    let interactiveTitle    = ''
    if (msgType === 'interactive') {
      const ia = msg.interactive
      if (ia?.type === 'button_reply') {
        interactiveChoiceId = (ia.button_reply?.id as string) || ''
        interactiveTitle    = ia.button_reply?.title || ''
      } else if (ia?.type === 'list_reply') {
        interactiveChoiceId = (ia.list_reply?.id as string) || ''
        interactiveTitle    = ia.list_reply?.title || ''
      }
    }
    // type:'unsupported' — confirmado via raw_data de mensagens reais (3
    // ocorrências, 17-25/08/2026): a Meta manda `errors:[{code:131051,
    // message:"Message type unknown"}]` e `unsupported:{raw_type:"unknown"}`,
    // SEM nenhum campo de conteúdo (sem text/image/video/document/caption) —
    // não é bug de parsing nosso, a Cloud API genuinamente não repassa o
    // conteúdo pra esses casos (visualização única, enquete, alguns
    // stickers/encaminhamentos restritos). Sem este caso especial, `text`
    // fica vazio e o fallback `[${msgType}]` gravava o literal "[unsupported]"
    // como content, sem explicar nada pro atendente.
    const contentText =
      msgType === 'unsupported'
        ? '📎 Este tipo de conteúdo não pode ser recebido pelo WhatsApp Business (ex: visualização única, enquete, sticker restrito) — peça para reenviarem como texto, imagem ou documento comum.'
        : (interactiveTitle || text || describeNonText(msg))

    const queue = await detectAionQueue(rawPhone, supabase)

    // Select or create conversation
    const { data: existingConv, error: existingConvErr } = await supabase
      .from('whatsapp_conversations')
      .select('id')
      .eq('remote_jid', remoteJid)
      .is('institution_id', null)
      .maybeSingle()
    if (existingConvErr) console.error('❌ [aion] erro ao buscar conversa existente:', existingConvErr)

    let conv: { id: string } | null = null

    if (existingConv) {
      const { data: updated, error: updateConvErr } = await supabase
        .from('whatsapp_conversations')
        .update({
          contact_name:    contactName,
          queue,
          status:          'waiting',
          last_message:    contentText || `[${msgType}]`,
          last_message_at: timestamp,
          last_customer_message_at: timestamp,
          is_aion_inbox:   true,
        })
        .eq('id', existingConv.id)
        .select('id')
        .maybeSingle()
      if (updateConvErr) console.error('❌ [aion] erro ao atualizar whatsapp_conversations:', updateConvErr)
      conv = updated
    } else {
      const { data: created, error: insertConvErr } = await supabase
        .from('whatsapp_conversations')
        .insert({
          remote_jid:      remoteJid,
          institution_id:  null,
          is_aion_inbox:   true,
          queue,
          contact_name:    contactName,
          status:          'waiting',
          last_message:    contentText || `[${msgType}]`,
          last_message_at: timestamp,
          last_customer_message_at: timestamp,
        })
        .select('id')
        .maybeSingle()
      if (insertConvErr) console.error('❌ [aion] erro ao criar whatsapp_conversations:', insertConvErr)
      conv = created
    }

    // Increment unread
    const { error: rpcErr1 } = await supabase
      .rpc('increment_conversation_unread', {
        p_institution_id: null,
        p_remote_jid:     remoteJid,
      })
    if (rpcErr1) console.error('❌ rpc error:', rpcErr1.message)

    // ── Resolve media URL (download + re-upload to Storage) — mesmo padrão
    // do fluxo de escola acima; institutionId aqui é só um prefixo de path no
    // Storage (bucket whatsapp-media), não precisa ser um institutions.id real.
    let mediaUrl: string | null = null
    if (MEDIA_TYPES.includes(msgType as MediaType)) {
      const mediaObj = msg[msgType as keyof typeof msg] as any
      if (mediaObj?.id) {
        const mimeType = (mediaObj.mime_type as string) || 'application/octet-stream'
        // TEMP LOG — investigação do achado não confirmado de que figurinha
        // não aparece no Inbox: confirma se o upload pro Storage funciona ou
        // se resolveMediaUrl está caindo no fallback de URL temporária da
        // Meta (que expira e não bate no filtro de getMediaUrl no frontend).
        // Remover depois de confirmar.
        if (msgType === 'sticker') {
          console.log('[STICKER DEBUG] mediaId:', mediaObj.id, '| mimeType:', mimeType)
        }
        mediaUrl = await resolveMediaUrl(mediaObj.id, 'aion', mimeType)
        if (msgType === 'sticker') {
          const isStorageUrl = !!mediaUrl && mediaUrl.includes('.supabase.co/storage/')
          console.log('[STICKER DEBUG] resolved url:', mediaUrl, '| isSupabaseStorage:', isStorageUrl,
            isStorageUrl ? '' : '⚠️ fallback pra URL temporária da Meta ou upload falhou')
        }
      }
    }

    // Insert message
    const { error: insertMsgErr } = await supabase.from('whatsapp_messages').insert({
      institution_id:  null,
      conversation_id: conv?.id || null,
      remote_jid:      remoteJid,
      message_id:      msg.id,
      instance_name:   'cloud-api',
      content:         contentText || `[${msgType}]`,
      message_type:    msgType,
      from_me:         false,
      contact_name:    contactName,
      timestamp,
      status:          'received',
      direction:       'inbound',
      is_aion_inbox:   true,
      media_url:       mediaUrl,
      raw_data:        msg,
    })
    if (insertMsgErr) console.error('❌ [aion] erro ao inserir whatsapp_messages:', insertMsgErr)

    console.log('[aion] mensagem recebida de', rawPhone, '→ fila:', queue)

    // ── Bot processing ────────────────────────────────────────────────────────
    // Fonte de verdade: whatsapp_flows (editado pelo FlowEditor visual, "🤖
    // Robô ativo/inativo"), sempre que existir uma linha explícita pra esse
    // platformWAId — inclusive quando ela diz "desabilitado" (bot_enabled=
    // false). aion_flows é uma tabela LEGADA: um único registro global, sem
    // institution_id nem qualquer outro escopo de plataforma, editado à
    // parte na aba "Configurações" (SettingsTab) sem relação nenhuma com o
    // FlowEditor. Ela só deve ser consultada quando NÃO existir nenhuma
    // configuração em whatsapp_flows pra essa instância — nunca como
    // substituto silencioso de um "desligado" explícito. Antes desta
    // correção, "existe mas desabilitado" e "não existe nenhuma linha"
    // caíam no mesmo `if (!aionFlow)`, então desligar o bot no editor visual
    // não impedia o fluxo legado (sempre ativo desde a migration que o
    // seedou) de responder no lugar, com uma mensagem completamente
    // diferente da configurada.
    let aionFlow: any = null
    if (platformWAId) {
      const { data: wflow, error: wflowErr } = await supabase
        .from('whatsapp_flows')
        .select('*')
        .eq('platform_whatsapp_id', platformWAId)
        .maybeSingle()
      if (wflowErr) console.error('❌ [aion] erro ao buscar whatsapp_flows:', wflowErr)
      if (wflow) {
        if (wflow.is_active && wflow.bot_enabled && wflow.bot_flow?.nodes?.length) {
          aionFlow = wflow
        }
      }
    }
    // A tabela legada aion_flows NÃO é mais usada como reserva: sem fluxo ativo em
    // whatsapp_flows o robô fica quieto e a conversa segue para a fila da equipe
    // (antes, apagar o fluxo novo fazia o robô responder com o texto antigo de maio).

    if (!aionFlow?.bot_flow?.nodes?.length) {
      await linkAionLead(supabase, rawPhone, remoteJid, contactName, true)
      return
    }

    // Keyword / QR Code detection
    const trimmedText = text.trim().toUpperCase()
    if (trimmedText) {
      const { data: keyword, error: keywordErr } = await supabase
        .from('aion_keywords')
        .select('*')
        .eq('keyword', trimmedText)
        .eq('is_active', true)
        .maybeSingle()
      if (keywordErr) console.error('❌ [aion] erro ao buscar aion_keywords:', keywordErr)

      if (keyword) {
        // Log de todo match — inclusive repetido, inclusive quando não vira
        // lead — pra medir "quantas vezes essa keyword foi mandada", separado
        // da atribuição de primeiro toque abaixo (que é 1 valor por conversa).
        const { error: hitErr } = await supabase.from('aion_keyword_hits').insert({
          keyword_id:      keyword.id,
          remote_jid:      remoteJid,
          conversation_id: conv?.id ?? null,
          matched_at:      new Date().toISOString(),
        })
        if (hitErr) console.error('❌ [aion] erro ao gravar aion_keyword_hits:', hitErr)

        // Atribuição de primeiro toque — só grava se a conversa ainda não tem
        // uma keyword de origem (o .is('source_keyword_id', null) no WHERE
        // faz isso atomicamente: se já tiver valor, o update casa 0 linhas e
        // não sobrescreve, sem precisar ler o valor atual antes).
        if (conv?.id) {
          const { error: srcKwErr } = await supabase
            .from('whatsapp_conversations')
            .update({
              source_keyword_id:         keyword.id,
              source_keyword_matched_at: new Date().toISOString(),
            })
            .eq('id', conv.id)
            .is('source_keyword_id', null)
          if (srcKwErr) console.error('❌ [aion] erro ao gravar source_keyword_id:', srcKwErr)
        }

        if (keyword.create_lead) {
          const cleanPhone = rawPhone.replace(/^55/, '')
          const { data: existingLead, error: existingLeadErr } = await supabase
            .from('crm_leads')
            .select('id')
            .or(`phone.ilike.%${cleanPhone}%`)
            .maybeSingle()
          if (existingLeadErr) console.error('❌ [aion] erro ao buscar crm_leads existente (keyword):', existingLeadErr)
          if (!existingLead) {
            const { error: insertLeadErr } = await supabase.from('crm_leads').insert({
              name:       contactName,
              phone:      rawPhone,
              origin:     keyword.source || 'whatsapp',
              stage:      'interesse',
              notes:      `Veio via QR Code: ${keyword.label}`,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            if (insertLeadErr) console.error('❌ [aion] erro ao criar crm_leads (keyword):', insertLeadErr)
          }
        }
        await linkAionLead(supabase, rawPhone, remoteJid, contactName, false)
        if (keyword.tag) {
          const { data: convTagData, error: convTagErr } = await supabase
            .from('whatsapp_conversations')
            .select('tags')
            .eq('is_aion_inbox', true)
            .eq('remote_jid', remoteJid)
            .maybeSingle()
          if (convTagErr) console.error('❌ [aion] erro ao buscar tags da conversa:', convTagErr)
          const tags: string[] = (convTagData?.tags as string[]) || []
          if (!tags.includes(keyword.tag)) {
            const { error: updateTagErr } = await supabase.from('whatsapp_conversations')
              .update({ tags: [...tags, keyword.tag] })
              .eq('is_aion_inbox', true).eq('remote_jid', remoteJid)
            if (updateTagErr) console.error('❌ [aion] erro ao atualizar tags da conversa:', updateTagErr)
          }
        }
        if (keyword.auto_response) {
          if (keyword.cta_button_text && keyword.cta_button_url) {
            await sendAionCtaButton(remoteJid, keyword.auto_response, keyword.cta_button_text, keyword.cta_button_url)
          } else {
            await sendAionMessage(remoteJid, keyword.auto_response)
          }
        }
        return
      }
    }

    // Auto-create lead for new general-queue contacts
    if (queue === 'general') {
      const cleanPhone = rawPhone.replace(/^55/, '')
      const { data: existingLead, error: existingLeadErr2 } = await supabase
        .from('crm_leads')
        .select('id')
        .or(`phone.ilike.%${cleanPhone}%`)
        .maybeSingle()
      if (existingLeadErr2) console.error('❌ [aion] erro ao buscar crm_leads existente (general):', existingLeadErr2)
      if (!existingLead) {
        const { error: insertLeadErr2 } = await supabase.from('crm_leads').insert({
          name:       contactName,
          phone:      rawPhone,
          origin:     'whatsapp',
          stage:      'interesse',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        if (insertLeadErr2) console.error('❌ [aion] erro ao criar crm_leads (general):', insertLeadErr2)
      }
    }

    await linkAionLead(supabase, rawPhone, remoteJid, contactName, true)

    // Fetch conversation bot state
    const { data: convState, error: convStateErr } = await supabase
      .from('whatsapp_conversations')
      .select('bot_active, bot_variables')
      .eq('is_aion_inbox', true)
      .eq('remote_jid', remoteJid)
      .maybeSingle()
    if (convStateErr) console.error('❌ [aion] erro ao buscar estado do bot:', convStateErr)

    const botVars = (convState?.bot_variables as Record<string, string>) || {}
    const hasMenuPending = !!interactiveChoiceId &&
      Object.keys(botVars).some(k => k.startsWith('__menu_sent_'))

    // Count messages to detect truly new conversations
    const { count: msgCount, error: msgCountErr } = await supabase
      .from('whatsapp_messages')
      .select('id', { count: 'exact', head: true })
      .eq('is_aion_inbox', true)
      .eq('remote_jid', remoteJid)
    if (msgCountErr) console.error('❌ [aion] erro ao contar whatsapp_messages:', msgCountErr)

    const isNewConv = (msgCount ?? 0) <= 1

    if (isNewConv) {
      const { error: resetBotErr } = await supabase.from('whatsapp_conversations')
        .update({ bot_active: true, bot_current_node: null, bot_variables: {} })
        .eq('is_aion_inbox', true).eq('remote_jid', remoteJid)
      if (resetBotErr) console.error('❌ [aion] erro ao resetar estado do bot:', resetBotErr)
      await processAionFlow(aionFlow, remoteJid, text, interactiveChoiceId, true)
    } else if (hasMenuPending || convState?.bot_active === true) {
      await processAionFlow(aionFlow, remoteJid, text, interactiveChoiceId, false)
    }

  } catch (e) {
    console.error('❌ [aion] processAionMessage error:', e)
  }
}

// ── Main handler ─────────────────────────────────────────────────────────────
export default async function handler(req: VercelRequest, res: VercelResponse) {

  const waConfig = await getWAConfig()

  // ── GET: Meta webhook verification ──
  if (req.method === 'GET') {
    const mode      = req.query['hub.mode']
    const token     = req.query['hub.verify_token']
    const challenge = req.query['hub.challenge']
    if (mode === 'subscribe' && token === waConfig.verifyToken) {
      console.log('✅ Webhook verificado')
      return res.status(200).send(challenge)
    }
    return res.status(403).json({ error: 'Token inválido' })
  }

  // ── POST: incoming messages + delivery status updates ──
  if (req.method === 'POST') {
    const rawBody = await readRawBody(req)

    // Diagnostic logs — always run before any validation or early return
    try {
      const _body = JSON.parse(rawBody.toString())
      console.log('[WEBHOOK RAW] body keys:', Object.keys(_body || {}))
      console.log('[WEBHOOK RAW] entry count:', _body?.entry?.length || 0)
      console.log('[WEBHOOK RAW] entry[0] keys:', Object.keys(_body?.entry?.[0] || {}))
      console.log('[WEBHOOK RAW] changes[0] field:', _body?.entry?.[0]?.changes?.[0]?.field)
      console.log('[WEBHOOK RAW] changes[0] value keys:', Object.keys(_body?.entry?.[0]?.changes?.[0]?.value || {}))
      console.log('[WEBHOOK RAW] messages:', _body?.entry?.[0]?.changes?.[0]?.value?.messages?.length || 0)
      console.log('[WEBHOOK RAW] statuses:', _body?.entry?.[0]?.changes?.[0]?.value?.statuses?.length || 0)
    } catch (parseErr) {
      console.log('[WEBHOOK RAW] parse error:', parseErr)
      console.log('[WEBHOOK RAW] rawBody length:', rawBody?.length || 0)
      console.log('[WEBHOOK RAW] rawBody preview:', rawBody?.toString()?.slice(0, 200) || 'empty')
    }

    // HMAC-SHA256 validation (timing-safe)
    const signature = req.headers['x-hub-signature-256'] as string | undefined
    if (waConfig.appSecret) {
      if (!signature) return res.status(401).json({ error: 'Missing x-hub-signature-256' })

      const expected = `sha256=${crypto
        .createHmac('sha256', waConfig.appSecret)
        .update(rawBody)
        .digest('hex')}`

      if (
        signature.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
      ) {
        console.warn('⚠️ Webhook signature inválida')
        return res.status(401).json({ error: 'Invalid signature' })
      }
    }

    try {
      const body  = JSON.parse(rawBody.toString())
      console.log('[WEBHOOK] changes[0]:',
        JSON.stringify(body?.entry?.[0]?.changes?.[0]))
      console.log('[WEBHOOK] field:',
        body?.entry?.[0]?.changes?.[0]?.field)
      const value = body?.entry?.[0]?.changes?.[0]?.value
      if (!value) {
        console.log('[WEBHOOK] value undefined - payload:',
          JSON.stringify(body?.entry?.[0]?.changes?.[0]))
        return res.status(200).end()
      }

      // account_update não carrega phone_number_id da mesma forma que os
      // demais campos — intercepta antes de qualquer resolução de
      // institutionId, só registra que chegou (reconexão automática fica
      // pra depois, fora de escopo por ora).
      const field = body?.entry?.[0]?.changes?.[0]?.field
      if (field === 'account_update') {
        console.log('[WEBHOOK] account_update recebido:', JSON.stringify(value))
        await logConnectionEvent(null, String(value?.waba_info?.waba_id || body?.entry?.[0]?.id || '') || null,
          'account_update', value?.event ? String(value.event) : null, pickConnectionDetails(value))
        return res.status(200).json({ status: 'ok' })
      }
      // Qualidade/limite do número (FLAGGED, UNFLAGGED, DOWNGRADE...): vem por
      // WABA, sem phone_number_id — só registra.
      if (field === 'phone_number_quality_update') {
        console.log('[WEBHOOK] phone_number_quality_update recebido:', JSON.stringify(value))
        await logConnectionEvent(null, String(body?.entry?.[0]?.id || '') || null,
          'phone_quality', value?.event ? String(value.event) : null, pickConnectionDetails(value))
        return res.status(200).json({ status: 'ok' })
      }

      // Eventos de template: vêm por WABA (entry.id), sem phone_number_id —
      // mesmo motivo de interceptar antes da resolução de institutionId.
      // Percorre todas as entradas/mudanças (a Meta pode agrupar eventos).
      if (TEMPLATE_EVENT_FIELDS.includes(field)) {
        for (const entry of body?.entry || []) {
          for (const change of entry?.changes || []) {
            if (!TEMPLATE_EVENT_FIELDS.includes(change?.field)) continue
            try {
              await handleTemplateEvent(change.field, String(entry?.id || ''), change?.value, waConfig.accessToken)
            } catch (e) {
              console.error('❌ [template-event] erro:', e)
            }
          }
        }
        return res.status(200).json({ status: 'ok' })
      }

      console.log('[WEBHOOK] value field:',
        body?.entry?.[0]?.changes?.[0]?.field)
      console.log('[WEBHOOK] messages count:',
        value?.messages?.length || 0)
      console.log('[WEBHOOK] statuses count:',
        value?.statuses?.length || 0)

      const phoneNumberId = value.metadata?.phone_number_id

      // Check if this is the Áion platform inbox number
      const { data: platformWA } = await supabase
        .from('platform_whatsapp')
        .select('id, phone_number_id')
        .eq('connected', true)
        .maybeSingle()
      if (platformWA?.phone_number_id && platformWA.phone_number_id === phoneNumberId) {
        // Process messages for the Áion corporate inbox
        for (const msg of value.messages || []) {
          await processAionMessage({ msg, value, supabase, platformWAId: platformWA.id ?? '' })
        }
        for (const status of value.statuses || []) {
          await supabase.from('whatsapp_messages')
            .update({ status: status.status, status_updated_at: new Date().toISOString() })
            .eq('message_id', status.id)
            .eq('is_aion_inbox', true)
        }
        return res.status(200).json({ status: 'ok' })
      }

      // Map phone_number_id → institution (school inbox)
      // Step A: look up in whatsapp_phone_numbers
      const { data: phoneRecord } = await supabase
        .from('whatsapp_phone_numbers')
        .select('institution_id, school_group_id')
        .eq('phone_number_id', phoneNumberId)
        .maybeSingle()

      let institutionId: string | null = phoneRecord?.institution_id ?? null
      const schoolGroupId: string | null = phoneRecord?.school_group_id ?? null

      // Step B: fallback to institutions.whatsapp_phone_id — só faz sentido
      // pro caso de telefone dedicado a UMA escola (schoolGroupId null).
      if (!institutionId && !schoolGroupId) {
        const { data: instRecord } = await supabase
          .from('institutions')
          .select('id')
          .eq('whatsapp_phone_id', phoneNumberId)
          .maybeSingle()
        institutionId = instRecord?.id ?? null
      }

      // Grupos Escolares — WhatsApp compartilhado entre unidades. Resolve pra
      // um institution_id real (conversa já existente no grupo, ou acabou de
      // responder o menu de unidade) e cai no MESMO caminho de baixo, sem
      // nenhuma outra mudança — ou ainda não dá pra resolver (a função já
      // mandou a mensagem/menu necessária) e simplesmente respondemos 200.
      if (!institutionId && schoolGroupId) {
        institutionId = await resolveOrRouteGroupSharedContact(schoolGroupId, value)
        if (!institutionId) {
          return res.status(200).json({ status: 'ok', reason: 'group_pre_routing' })
        }
      }

      if (!institutionId) {
        console.log('⚠️ Phone ID não cadastrado:', phoneNumberId)
        return res.status(200).json({ status: 'ignored', reason: 'phone_number_id not registered' })
      }

      // ── Eventos de coexistência (Cadastro Incorporado com QR code) ──────────
      // Formato de `value` totalmente diferente do fluxo messages/statuses
      // abaixo — cada um tratado numa função isolada, que nunca chama
      // upsertContact/increment_conversation_unread/processFlow, pra nunca
      // disparar bot, fila de atendimento ou contagem de não lida por causa
      // de um evento de sincronização. O bloco messages logo abaixo continua
      // 100% inalterado — só é alcançado quando field === 'messages'.
      if (field === 'history') {
        await handleHistorySync(institutionId, value)
        return res.status(200).json({ status: 'ok' })
      }
      if (field === 'smb_app_state_sync') {
        await handleSmbAppStateSync(institutionId, value)
        return res.status(200).json({ status: 'ok' })
      }
      if (field === 'smb_message_echoes') {
        await handleSmbMessageEchoes(institutionId, value)
        return res.status(200).json({ status: 'ok' })
      }

      console.log('[WEBHOOK] payload entries:', Object.keys(body?.entry?.[0] || {}))
      console.log('[WEBHOOK] changes:', JSON.stringify(body?.entry?.[0]?.changes?.[0]?.value ? Object.keys(body?.entry?.[0]?.changes?.[0]?.value) : 'sem value'))
      console.log('[WEBHOOK] messages count:', body?.entry?.[0]?.changes?.[0]?.value?.messages?.length || 0)
      console.log('[WEBHOOK] statuses count:', body?.entry?.[0]?.changes?.[0]?.value?.statuses?.length || 0)

      // Criar contatos para TODAS as mensagens do payload
      // antes de qualquer processamento
      const allMessages = value.messages || []
      const allStatuses = value.statuses || []

      console.log('[PRE-LOOP] msgs:', allMessages.length,
        'statuses:', allStatuses.length)

      for (const m of allMessages) {
        const rawJid = (m.from as string || '')
          .replace(/@s\.whatsapp\.net$/, '')
          .replace(/@g\.us$/, '')
        if (!rawJid || rawJid.includes('@')) continue

        const contactName =
          profileName(value.contacts?.find((c: any) =>
            c.wa_id === rawJid
          )?.profile?.name) || rawJid

        const picUrl = value.contacts?.find((c: any) =>
          c.wa_id === rawJid
        )?.profile?.picture_url

        // rawJid crua só serve pra casar com value.contacts[].wa_id acima
        // (vem do mesmo payload da Meta, no mesmo formato); o que vai pro
        // banco é sempre a versão normalizada, pro remote_jid do contato
        // ficar no mesmo formato canônico das conversas/mensagens.
        const normalizedJid = normalizePhone(rawJid)
        console.log('[PRE-LOOP] criando contato:', normalizedJid)

        await upsertContact(
          institutionId,
          normalizedJid,
          contactName,
          picUrl
        )
      }

      // ── Process incoming messages ──────────────────────────────────────────
      for (const msg of value.messages || []) {
        // Always store remote_jid without @-suffix to avoid duplicate rows.
        // Normalizado (não só o sufixo @jid): números BR às vezes chegam da
        // Meta sem o 9º dígito — sem normalizar aqui, essa mesma escola podia
        // acabar com duas conversas pro mesmo contato (uma com o 9, criada
        // por um envio outbound-first, outra sem, criada por esta mensagem
        // recebida). normalizePhone() é a mesma função usada em todo o
        // arquivo (ver definição acima) — agora é ela quem decide o formato
        // canônico do remote_jid, não o valor cru que a Meta manda.
        const remoteJid   = normalizePhone((msg.from as string).replace(/@s\.whatsapp\.net$/, '').replace(/@g\.us$/, ''))
        const rawPhone    = remoteJid
        console.log('[LOOP] msg recebida:', msg.type, remoteJid, institutionId)

        // Sempre criar/atualizar contato ao receber mensagem (antes de qualquer continue)
        console.log('[LOOP] chamando upsertContact:', remoteJid)
        await upsertContact(
          institutionId,
          remoteJid,
          profileName(value.contacts?.[0]?.profile?.name) || remoteJid,
          value.contacts?.[0]?.profile?.picture_url as string | undefined
        )

        // ── Early blacklist check ──
        const { data: isBlocked } = await supabase
          .from('whatsapp_blacklist')
          .select('id')
          .eq('institution_id', institutionId)
          // a lista guarda o número normalizado (55 + DDD + 9º dígito); a Meta às vezes manda sem o 9º dígito
          .in('phone_number', Array.from(new Set([rawPhone, normalizePhone(rawPhone)])))
          .limit(1)
          .maybeSingle()
        if (isBlocked) {
          console.log('[webhook] número em blacklist, ignorando:', rawPhone)
          continue
        }

        // ── Deleted message OR genuinely unsupported content (both arrive as
        // type:'unsupported' from Meta) ──
        if ((msg.type as string) === 'unsupported') {
          const originalId = msg.context?.id as string | undefined
          if (originalId) {
            // context.id presente → notificação de mensagem apagada.
            const { data: originalMsg } = await supabase
              .from('whatsapp_messages')
              .select('content')
              .eq('message_id', originalId)
              .eq('institution_id', institutionId)
              .maybeSingle()
            await supabase.from('whatsapp_messages')
              .update({
                content: originalMsg?.content
                  ? `~~${originalMsg.content}~~ 🚫 Apagada`
                  : '🚫 Mensagem apagada',
                message_type: 'deleted',
              })
              .eq('message_id', originalId)
              .eq('institution_id', institutionId)
            continue
          }

          // Sem context.id → não é notificação de apagada, é conteúdo
          // genuinamente não suportado pela Cloud API (visualização única,
          // enquete, sticker restrito etc.) — confirmado via raw_data de
          // mensagens reais (mesmo achado do Inbox Áion, ver
          // processAionMessage() acima: a Meta manda `errors:[{code:131051}]`
          // e nenhum campo de conteúdo, não é bug de parsing nosso). Antes,
          // caía direto no `continue` no fim deste bloco e a mensagem sumia
          // sem nenhum rastro pro atendente da escola. Insere normalmente
          // com texto explicativo, mesmo padrão do Inbox Áion.
          const unsupportedText =
            '📎 Este tipo de conteúdo não pode ser recebido pelo WhatsApp Business (ex: visualização única, enquete, sticker restrito) — peça para reenviarem como texto, imagem ou documento comum.'
          const unsupportedTimestamp   = new Date(parseInt(msg.timestamp) * 1000).toISOString()
          const unsupportedContactName = profileName(value.contacts?.[0]?.profile?.name) || remoteJid

          const { data: existingConvUnsup } = await supabase
            .from('whatsapp_conversations')
            .select('status')
            .eq('institution_id', institutionId)
            .eq('remote_jid', remoteJid)
            .maybeSingle()

          const { error: convUnsupErr } = await supabase
            .from('whatsapp_conversations')
            .upsert(
              {
                institution_id:  institutionId,
                remote_jid:      remoteJid,
                contact_name:    unsupportedContactName,
                last_message:    unsupportedText,
                last_message_at: unsupportedTimestamp,
                last_customer_message_at: unsupportedTimestamp,
                status: existingConvUnsup && existingConvUnsup.status !== 'closed' ? existingConvUnsup.status : 'waiting',
              },
              { onConflict: 'institution_id,remote_jid' }
            )
          if (convUnsupErr) console.error('❌ conv upsert error (unsupported):', convUnsupErr.message)

          const { error: rpcUnsupErr } = await supabase
            .rpc('increment_conversation_unread', {
              p_institution_id: institutionId,
              p_remote_jid:     remoteJid,
            })
          if (rpcUnsupErr) console.error('❌ unread increment error (unsupported):', rpcUnsupErr.message)

          const { error: msgUnsupErr } = await supabase.from('whatsapp_messages').insert({
            institution_id: institutionId,
            remote_jid:     remoteJid,
            message_id:     msg.id,
            instance_name:  'cloud-api',
            content:        unsupportedText,
            message_type:   'unsupported',
            from_me:        false,
            contact_name:   unsupportedContactName,
            timestamp:      unsupportedTimestamp,
            status:         'received',
            direction:      'inbound',
            raw_data:       msg,
          })
          if (msgUnsupErr) console.error('❌ msg insert error (unsupported):', msgUnsupErr.message)

          continue
        }

        // ── Reaction message — update the original message, do NOT insert a new row ──
        if ((msg.type as string) === 'reaction') {
          const { message_id: reactionTargetId, emoji } = (msg as any).reaction || {}
          if (reactionTargetId) {
            const emojiValue = emoji || null // null means the reaction was removed
            await supabase
              .from('whatsapp_messages')
              .update({ reaction: emojiValue })
              .eq('message_id', reactionTargetId)
              .eq('institution_id', institutionId)
            console.log('[WEBHOOK] reaction', emojiValue, 'on', reactionTargetId)
          }
          continue
        }

        // ── Cliente editou/apagou uma mensagem: atualiza a original, não cria linha nova ──
        if ((msg.type as string) === 'edit' || (msg.type as string) === 'revoke') {
          const m: any = msg
          const isEdit = m.type === 'edit'
          const origId = (isEdit ? m.edit?.original_message_id : m.revoke?.original_message_id) || m.context?.id
          if (origId) {
            const newText = isEdit
              ? (m.edit?.message?.text?.body || m.edit?.message?.image?.caption || m.edit?.message?.video?.caption || m.edit?.message?.document?.caption || '')
              : ''
            const content = isEdit
              ? (newText ? `${newText} (editada)` : '✏️ Mensagem editada pelo cliente')
              : '🗑️ Mensagem apagada pelo cliente'
            const { data: upd } = await supabase
              .from('whatsapp_messages')
              .update({ content })
              .eq('message_id', origId)
              .eq('institution_id', institutionId)
              .select('id')
            // Se a original não existe aqui (ex.: anterior ao sistema), cai no fluxo normal e vira aviso.
            if (upd && upd.length) {
              console.log('[WEBHOOK]', m.type, 'on', origId)
              continue
            }
          }
        }

        const timestamp   = new Date(parseInt(msg.timestamp) * 1000).toISOString()
        const contactName = profileName(value.contacts?.[0]?.profile?.name) || remoteJid
        console.log('[WEBHOOK] institutionId:', institutionId)
        console.log('[WEBHOOK] remoteJid:', remoteJid)
        console.log('[WEBHOOK] contactName:', contactName)
        const msgType     = (msg.type as string) || 'text'

        // Extract text body
        const text =
          msg.text?.body         ||
          msg.image?.caption     ||
          msg.video?.caption     ||
          msg.document?.caption  ||
          ''

        // Detect interactive button/list reply — capture raw ID for bot flow menu routing
        let interactiveReply  = ''
        let interactiveTitle  = ''
        let interactiveChoiceId = '' // raw Meta ID, e.g. 'opt_0', 'opt_1' — passed to processCustomFlow
        if (msgType === 'interactive') {
          const ia = msg.interactive
          if (ia?.type === 'button_reply') {
            interactiveChoiceId = (ia.button_reply?.id as string) || ''
            interactiveTitle    = ia.button_reply?.title || ''
            const idx = parseInt(interactiveChoiceId.replace('opt_', ''), 10)
            if (!isNaN(idx)) interactiveReply = String(idx + 1)
          } else if (ia?.type === 'list_reply') {
            interactiveChoiceId = (ia.list_reply?.id as string) || ''
            interactiveTitle    = ia.list_reply?.title || ''
            const idx = parseInt(interactiveChoiceId.replace('opt_', ''), 10)
            if (!isNaN(idx)) interactiveReply = String(idx + 1)
          }
        } else if (msgType === 'button') {
          // Clique em botão de resposta rápida de TEMPLATE (≠ 'interactive',
          // que é botão de mensagem interativa do robô). Antes ficava
          // "[button]" no histórico; o texto do botão é o que o contato viu.
          // Não entra em effectiveText — o robô continua recebendo o mesmo.
          interactiveTitle = (msg as any).button?.text || ''
        }
        const effectiveText = interactiveReply || text

        // ── Extract quoted/reply context ──
        const quotedMsgId: string | null = (msg.context as any)?.id || null
        let quotedContent: string | null = null
        let quotedFromMe: boolean | null = null

        if (quotedMsgId) {
          const { data: qMsg } = await supabase
            .from('whatsapp_messages')
            .select('content, from_me')
            .eq('message_id', quotedMsgId)
            .eq('institution_id', institutionId)
            .maybeSingle()
          if (qMsg) {
            quotedContent = qMsg.content
            quotedFromMe  = qMsg.from_me
          }
        }

        // ── Resolve media URL (download + re-upload to Storage) ──
        let mediaUrl: string | null = null

        if (MEDIA_TYPES.includes(msgType as MediaType)) {
          const mediaObj = msg[msgType as keyof typeof msg] as any
          if (mediaObj?.id) {
            const mimeType = (mediaObj.mime_type as string) || 'application/octet-stream'
            mediaUrl = await resolveMediaUrl(mediaObj.id, institutionId, mimeType)
          }
        }

        // ── Check existing conversation ──
        // assigned_user_id/assigned_user_name e closed_at entram aqui pro item
        // A (reabertura recente) — antes só vinham 3 campos e o bloco de
        // reopen mais abaixo lia (existingConv as any).assigned_user_id de um
        // objeto que nunca tinha essa coluna selecionada (sempre undefined).
        const { data: existingConv } = await supabase
          .from('whatsapp_conversations')
          .select('status, lead_id, contact_name, assigned_user_id, assigned_user_name, closed_at, close_restart_bot, survey_sent_at')
          .eq('institution_id', institutionId)
          .eq('remote_jid', remoteJid)
          .maybeSingle()

        // ── Avaliação do atendimento: nota (botão survey_1/2/3 ou texto 1-5), comentário
        // da nota ruim e "outra resposta", conforme survey_config. Só vale dentro do
        // prazo (valid_hours) desde o encerramento; depois disso a mensagem segue o
        // fluxo normal, como uma conversa nova.
        if (existingConv?.status === 'closed') {
          const { data: sf } = await supabase
            .from('whatsapp_flows')
            .select('satisfaction_survey_enabled, satisfaction_message, survey_config')
            .eq('institution_id', institutionId)
            .maybeSingle()

          // A avaliação só vale se a pesquisa foi mesmo enviada neste encerramento (tolerância de 2 min).
          // "Somente concluir" não envia nada: um "1" ou "2" do cliente não é nota.
          const surveyWasSent = !!existingConv.survey_sent_at && !!existingConv.closed_at &&
            new Date(existingConv.survey_sent_at as unknown as string).getTime() >= new Date(existingConv.closed_at as unknown as string).getTime() - 120_000
          if (sf?.satisfaction_survey_enabled && surveyWasSent) {
            const cfg = surveyCfg((sf as any).survey_config)
            const { data: sv } = await supabase.from('whatsapp_conversations')
              .select('satisfaction_score, satisfaction_comment, satisfaction_repeated')
              .eq('institution_id', institutionId).eq('remote_jid', remoteJid).maybeSingle()
            const closedAgoMs = existingConv.closed_at ? Date.now() - new Date(existingConv.closed_at as unknown as string).getTime() : 0
            const inWindow = closedAgoMs <= cfg.valid_hours * 3600_000
            const btnId = msgType === 'interactive' && msg.interactive?.type === 'button_reply' ? (msg.interactive.button_reply?.id || '') : ''
            const isButton = ['survey_1', 'survey_2', 'survey_3'].includes(btnId)
            const isDigit = msgType !== 'interactive' && /^[1-5]$/.test(text.trim())
            const saveInbound = async (label: string) => {
              await supabase.from('whatsapp_conversations')
                .update({ last_message: label, last_message_at: timestamp, last_customer_message_at: timestamp })
                .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
              await supabase.from('whatsapp_messages').insert({
                institution_id: institutionId, remote_jid: remoteJid, message_id: msg.id,
                instance_name: 'cloud-api', content: label, message_type: msgType,
                from_me: false, contact_name: contactName, timestamp,
                status: 'received', direction: 'inbound', raw_data: msg,
              })
            }

            if (inWindow && (isButton || isDigit)) {
              let score = 0
              if (isButton) score = Number(btnId.slice(-1))
              else {
                // Texto livre é 1-5; satisfaction_score usa a escala 1-3 dos botões.
                const rawScore = parseInt(text.trim(), 10)
                score = rawScore <= 1 ? 1 : rawScore <= 3 ? 2 : 3
              }
              const scoreLabel = interactiveTitle || text.trim() || `Avaliação: ${score}`
              await supabase.from('whatsapp_conversations')
                .update({ satisfaction_score: score })
                .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
              await saveInbound(scoreLabel)
              if (score === 1 && cfg.ask_comment) await sendAutoMessage(institutionId, remoteJid, cfg.comment_question, 'avaliacao')
              else await sendAutoMessage(institutionId, remoteJid, cfg.thanks, 'avaliacao')
              continue
            }

            // Comentário da nota ruim: o primeiro texto depois da pergunta.
            if (inWindow && cfg.ask_comment && msgType === 'text' && (sv as any)?.satisfaction_score === 1 && !(sv as any)?.satisfaction_comment) {
              await supabase.from('whatsapp_conversations')
                .update({ satisfaction_comment: text.trim().slice(0, 1000) })
                .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
              await saveInbound(text.trim() || '[comentário]')
              await sendAutoMessage(institutionId, remoteJid, cfg.comment_thanks, 'avaliacao')
              continue
            }

            // Cliente escreveu outra coisa em vez de avaliar: repete a pergunta uma vez
            // (se a escola escolheu assim); senão segue o fluxo e abre novo atendimento.
            if (inWindow && cfg.other_reply === 'repetir' && msgType === 'text' && (sv as any)?.satisfaction_score == null && !(sv as any)?.satisfaction_repeated) {
              await supabase.from('whatsapp_conversations')
                .update({ satisfaction_repeated: true })
                .eq('institution_id', institutionId).eq('remote_jid', remoteJid)
              await saveInbound(text.trim() || '[mensagem]')
              await sendSatisfactionSurvey(institutionId, remoteJid,
                (sf.satisfaction_message as string) || 'Como você avalia nosso atendimento hoje? Seu feedback é muito importante para nós! 😊', cfg.buttons)
              continue
            }
          }
        }

        const isNewConversation = !existingConv || existingConv.status === 'closed'
        const contentPreview    = interactiveTitle || effectiveText || describeNonText(msg) || `[${msgType}]`
        const upsertStatus      = isNewConversation ? 'waiting' : (existingConv?.status ?? 'waiting')

        // Item A — reabertura recente: a conversa foi fechada DE PROPÓSITO
        // (atendente encerrou / bot chegou no fim do fluxo) há menos de
        // REOPEN_RECENT_WINDOW_MS. Diferente do limbo "open + sem dono" (bug
        // de silêncio do bot corrigido antes) — aqui o fechamento foi
        // intencional, então uma mensagem nova do cliente não deve reiniciar
        // boas-vindas/menu do zero, só reabrir silenciosamente.
        // "Somente concluir" (close_restart_bot): o atendente encerrou de propósito sem pesquisa,
        // então a próxima mensagem do cliente já inicia o robô, sem a reabertura silenciosa.
        // Prazo configurável por escola (Configurações do WhatsApp). Sem valor = 2 horas; 0 = nunca reabre em silêncio.
        let reopenWindowMs = REOPEN_RECENT_WINDOW_MS
        if (isNewConversation && existingConv?.closed_at) {
          const { data: rwf } = await supabase.from('whatsapp_flows').select('reopen_window_hours').eq('institution_id', institutionId).maybeSingle()
          const rwh = (rwf as any)?.reopen_window_hours
          if (rwh !== null && rwh !== undefined && Number.isFinite(Number(rwh)) && Number(rwh) >= 0) reopenWindowMs = Number(rwh) * 60 * 60 * 1000
        }
        const isRecentReopen = isNewConversation && !!existingConv?.closed_at && existingConv?.close_restart_bot !== true &&
          (Date.now() - new Date(existingConv.closed_at as unknown as string).getTime()) < reopenWindowMs

        console.log('[WEBHOOK UPSERT]', {
          remoteJid,
          existingStatus: existingConv?.status ?? null,
          newStatus: upsertStatus,
          isNewConversation,
          isRecentReopen,
        })

        // Preserve agent-edited name: only use Meta profile name on first message
        const finalContactName = existingConv?.contact_name || contactName

        // ── Upsert conversation ──
        const { error: convErr } = await supabase
          .from('whatsapp_conversations')
          .upsert(
            {
              institution_id:  institutionId,
              remote_jid:      remoteJid,
              contact_name:    finalContactName,
              last_message:    contentPreview,
              last_message_at: timestamp,
              last_customer_message_at: timestamp,
              status:          upsertStatus,
            },
            { onConflict: 'institution_id,remote_jid' }
          )

        if (convErr) console.error('❌ conv upsert error:', convErr.message)

        // ── Check if last outbound was a template (used in re-open block AND flow decision) ──
        // [FIX P3 / P2] Query BEFORE re-open block so we can preserve assignee when needed.
        const { data: lastOut } = await supabase
          .from('whatsapp_messages')
          .select('message_type, message_id, timestamp')   // message_id: casamento de resposta de Transmissão pela janela
          .eq('institution_id', institutionId)
          .eq('remote_jid', remoteJid)
          .eq('from_me', true)
          .order('timestamp', { ascending: false })
          .limit(1)
          .maybeSingle()
        // A regra "resposta a template aguarda o atendente" só vale por 24h. Depois disso o
        // robô volta a atender; sem prazo, o cliente ficava sem resposta para sempre.
        const lastTemplateAgeMs = lastOut?.timestamp ? Date.now() - new Date(lastOut.timestamp as string).getTime() : 0
        const lastWasTemplate = lastOut?.message_type === 'template' && lastTemplateAgeMs < 24 * 60 * 60 * 1000
        console.log('[WEBHOOK] lastOut:', lastOut?.message_type, '| lastWasTemplate:', lastWasTemplate)

        // ── Re-open: reset bot and clear assignee — UNLESS last outbound was a template ──
        // When last msg was a template the attendant sent it intentionally to re-engage
        // the customer; preserve that assignment so the attendant stays on the conversation.
        if (isNewConversation && existingConv && isRecentReopen) {
          // Item A: valida se o atendente atribuído ainda existe/está ativo
          // antes de preservá-lo — senão cai pro comportamento padrão de fila
          // (sem dono), igual ao fallback "attendant não existe mais" do spec.
          let reopenAssigneeId: string | null = null
          let reopenAssigneeName: string | null = null
          const priorAssigneeId = (existingConv as any).assigned_user_id as string | null
          if (priorAssigneeId) {
            const { data: stillActiveUser } = await supabase
              .from('users')
              .select('id, full_name, active')
              .eq('id', priorAssigneeId)
              .maybeSingle()
            if (stillActiveUser?.active) {
              reopenAssigneeId   = stillActiveUser.id
              reopenAssigneeName = stillActiveUser.full_name
            }
          }

          await supabase.from('whatsapp_conversations')
            .update({
              assigned_user_id:   reopenAssigneeId,
              assigned_user_name: reopenAssigneeName,
              bot_active:         false,
              close_restart_bot:  false,
            })
            .eq('institution_id', institutionId)
            .eq('remote_jid', remoteJid)

          await supabase.from('whatsapp_conversation_events').insert({
            institution_id: institutionId,
            remote_jid:     remoteJid,
            event_type:     'reopened',
            description:    reopenAssigneeName
              ? `Cliente respondeu pouco depois do encerramento — conversa reaberta para ${reopenAssigneeName}`
              : 'Cliente respondeu pouco depois do encerramento — conversa reaberta e voltou para fila',
            metadata:       { previous_status: 'closed', recent_reopen: true },
          })
        } else if (isNewConversation && existingConv) {
          await supabase.from('whatsapp_conversations')
            .update({
              assigned_user_id:   lastWasTemplate ? (existingConv as any).assigned_user_id   : null,
              assigned_user_name: lastWasTemplate ? (existingConv as any).assigned_user_name : null,
              bot_active:         !lastWasTemplate,
              bot_current_node:   null,
              bot_variables:      {},
              close_restart_bot:  false,
            })
            .eq('institution_id', institutionId)
            .eq('remote_jid', remoteJid)

          // Só registra "reaberta" quando o dono foi de fato limpo (voltou pra
          // fila geral) — no caso lastWasTemplate o atendente é mantido, não
          // é uma reabertura para a fila.
          if (!lastWasTemplate) {
            await supabase.from('whatsapp_conversation_events').insert({
              institution_id: institutionId,
              remote_jid:     remoteJid,
              event_type:     'reopened',
              description:    'Cliente enviou mensagem — conversa reaberta e voltou para fila',
              metadata:       { previous_status: 'closed' },
            })
          }
        }

        // ── Increment unread count (notification badge) ──
        const { error: rpcErr } = await supabase
          .rpc('increment_conversation_unread', {
            p_institution_id: institutionId,
            p_remote_jid:     remoteJid,
          })
        if (rpcErr) console.error('❌ unread increment error:', rpcErr.message)

        // ── Insert message ──
        const { error: msgErr } = await supabase
          .from('whatsapp_messages')
          .insert({
            institution_id: institutionId,
            remote_jid:     remoteJid,
            message_id:     msg.id,
            instance_name:  'cloud-api',
            content:        interactiveTitle || text || contentPreview,
            message_type:   msgType,
            media_url:      mediaUrl,
            from_me:           false,
            contact_name:      contactName,
            timestamp,
            status:            'received',
            direction:         'inbound',
            raw_data:          msg,
            quoted_message_id: quotedMsgId,
            quoted_content:    quotedContent,
            quoted_from_me:    quotedFromMe,
          })

        if (msgErr) console.error('❌ msg insert error:', msgErr.message)

        // ── Upsert contact record ──
        console.log('[WEBHOOK] chamando upsertContact...')
        await upsertContact(institutionId, remoteJid, contactName, value.contacts?.[0]?.profile?.picture_url as string | undefined)

        // ── Track received conversations (client-initiated, does not count against limit) ──
        if (isNewConversation) {
          try {
            const monthYear = new Date().toISOString().slice(0, 7)
            const { data: usageRow } = await supabase
              .from('whatsapp_conversation_usage')
              .select('id, received_count')
              .eq('institution_id', institutionId)
              .eq('month_year', monthYear)
              .maybeSingle()
            if (usageRow) {
              await supabase.from('whatsapp_conversation_usage')
                .update({ received_count: usageRow.received_count + 1, updated_at: new Date().toISOString() })
                .eq('id', usageRow.id)
            } else {
              await supabase.from('whatsapp_conversation_usage')
                .insert({ institution_id: institutionId, month_year: monthYear, received_count: 1 })
            }
          } catch (e) {
            console.error('❌ usage tracking error:', e)
          }
        }

        // ── Auto-link lead by phone (skip if already linked) ──
        if (!existingConv?.lead_id) {
          await autoLinkLead(institutionId, remoteJid)
        }

        // ── Transmissões: opt-out por palavra-chave ──
        // Texto digitado ou texto do botão de template ("Parar").
        try {
          await applyBroadcastOptOut(institutionId, remoteJid, text || interactiveTitle)
        } catch (e) {
          console.error('❌ applyBroadcastOptOut error:', e)
        }

        // ── Transmissões: resposta de campanha ──
        // Prioridade sobre a Captação: resposta a campanha não é clique em
        // anúncio, e a ação configurada é da campanha.
        let broadcast: BroadcastReplyResult = { matched: false, applyActions: false, skipBot: false, botSkippedAttendance: false }
        try {
          broadcast = await applyBroadcastReply({
            institutionId, remoteJid, msg, msgType, quotedMsgId,
            lastOutMessageId:  (lastOut as any)?.message_id ?? null,
            isNewConversation,
          })
        } catch (e) {
          console.error('❌ applyBroadcastReply error:', e)
        }
        // Aviso "Robô não ativado" da campanha vale só pro atendimento em que
        // ela agiu — atendimento novo sem campanha limpa a flag.
        if (isNewConversation && !broadcast.matched) {
          await supabase.from('whatsapp_conversations')
            .update({ broadcast_bot_skipped: false })
            .eq('institution_id', institutionId)
            .eq('remote_jid', remoteJid)
            .eq('broadcast_bot_skipped', true)
        }

        // ── Captação Inteligente ──
        // Depois de gravar mensagem/contato/lead e ANTES do fluxo
        // automatizado — é o que permite pular o processFlow por completo
        // quando o gatilho manda (ramo capture.skipBot abaixo).
        let capture: CaptureResult = { matched: false, skipBot: false }
        if (!broadcast.matched) {
          try {
            capture = await applyCaptureTrigger({
              institutionId, remoteJid, msg, text,
              applyActions: isNewConversation && !lastWasTemplate,
            })
          } catch (e) {
            console.error('❌ applyCaptureTrigger error:', e)
          }
        }
        // Aviso "Robô não ativado" vale só pro atendimento em que o gatilho
        // agiu — atendimento novo sem gatilho limpa a flag.
        if (isNewConversation && !capture.matched) {
          await supabase.from('whatsapp_conversations')
            .update({ capture_bot_skipped: false })
            .eq('institution_id', institutionId)
            .eq('remote_jid', remoteJid)
            .eq('capture_bot_skipped', true)
        }

        // ── Automated flow ──
        // [FIX P2 / P3] lastWasTemplate computed before the re-open block above.
        // When the customer responds to a template, keep the conversation waiting for
        // the attendant who sent it — do NOT restart the bot.
        if (broadcast.matched && broadcast.applyActions) {
          // Resposta de campanha abrindo atendimento novo: a ação da campanha
          // manda. Pular robô → já distribuída em applyBroadcastReply; senão
          // robô normal (estado zerado lá mesmo), como atendimento novo.
          if (broadcast.skipBot) {
            console.log('[broadcast] robô pulado pela campanha')
          } else {
            await processFlow(institutionId, remoteJid, effectiveText, true, interactiveChoiceId)
          }
        } else if (broadcast.matched && broadcast.botSkippedAttendance) {
          // Nova mensagem num atendimento de campanha que pulou o robô, antes
          // de um atendente assumir: não cai na regra de resposta a template
          // (que marcaria 'open' sem dono) nem no robô.
          console.log('[broadcast] atendimento da campanha segue sem robô, aguardando atendente')
        } else if (lastWasTemplate) {
          console.log('[flow] última mensagem saída era template — aguardando atendente, robô não ativado')
          // status: 'open' — a conversa continua atribuída ao atendente que mandou o
          // template; 'waiting' é reservado para assigned_user_id IS NULL, senão essa
          // conversa vira elegível pra fila de resgate de outros atendentes.
          await supabase.from('whatsapp_conversations')
            .update({ bot_active: false, status: 'open' })
            .eq('institution_id', institutionId)
            .eq('remote_jid', remoteJid)
        } else if (capture.skipBot) {
          // Gatilho de captação com "pular robô": conversa já foi atribuída
          // (ou mandada pra fila geral) em applyCaptureTrigger. processFlow
          // NÃO pode rodar — pra conversa nova sem dono e bot_active=false
          // ele reativaria o bot.
          console.log('[capture] robô pulado pelo gatilho de captação')
        } else if (isRecentReopen) {
          // Item A: reabertura silenciosa — não roda processFlow (nem custom
          // bot_flow nem fluxo padrão de menu), só confirma o recebimento.
          // Texto fixo por enquanto, sem configuração por escola. Esse envio
          // roda fora de processFlow (que já checa is_active/bot_enabled),
          // então nunca tinha checagem nenhuma — desligar "Bot Habilitado"
          // não impedia essa mensagem automática de sair. A reabertura da
          // conversa em si (upsert/reassign acima) não muda — só a mensagem.
          const { data: reopenFlowCfg } = await supabase
            .from('whatsapp_flows')
            .select('bot_enabled')
            .eq('institution_id', institutionId)
            .maybeSingle()
          if (reopenFlowCfg?.bot_enabled) {
            console.log('[flow] reabertura recente pós-encerramento — pulando boas-vindas/menu, só confirmando recebimento')
            await sendAutoMessage(institutionId, remoteJid, 'Recebemos sua mensagem! Já estamos verificando, um instante 🙂')
          } else {
            console.log('[flow] reabertura recente pós-encerramento — bot_enabled=false, nenhuma mensagem automática enviada')
          }
        } else {
          await processFlow(institutionId, remoteJid, effectiveText, isNewConversation, interactiveChoiceId, ['image', 'document', 'audio', 'video', 'sticker'].includes(msgType))
        }
      }

      // ── Process delivery/read status updates ──────────────────────────────
      for (const status of value.statuses || []) {
        if (status.status === 'deleted') {
          await supabase.from('whatsapp_messages')
            .update({ content: '🚫 Mensagem apagada', message_type: 'deleted' })
            .eq('message_id', status.id)
            .eq('institution_id', institutionId)
          continue
        }
        // status.errors só vem preenchido quando a Meta reporta motivo real
        // de falha de entrega (ex: status.status === 'failed') — antes era
        // descartado aqui, então uma mensagem com ⚠️ não tinha como saber
        // POR QUE falhou, só que falhou. error_details fica de fora do
        // payload (em vez de gravar null) quando não vem nada, pra nunca
        // apagar um erro já registrado numa atualização de status posterior
        // sem errors (ex: 'failed' seguido de um novo evento sem detalhe).
        if (status.errors?.length) console.error('❌ [status webhook] falha reportada pela Meta:', status.id, JSON.stringify(status.errors))
        if (status.status === 'failed') {
          const e0 = status.errors?.[0]
          await logConnectionEvent(phoneNumberId ?? null, null, 'envio_falhou', e0?.code != null ? String(e0.code) : 'failed', {
            message_id: status.id,
            erros: (status.errors || []).slice(0, 3).map((e: any) => ({ code: e?.code, title: e?.title, details: e?.error_data?.details })),
          })
        }
        const { error: statusErr } = await supabase
          .from('whatsapp_messages')
          .update({
            status:            status.status,
            status_updated_at: new Date().toISOString(),
            ...(status.errors?.length ? { error_details: status.errors } : {}),
          })
          .eq('message_id', status.id)

        if (statusErr) console.error('❌ status update error:', statusErr.message)

        // Transmissões: mesmo evento atualiza o destinatário da campanha
        // (no-op pra mensagem que não é de campanha — índice único em wamid).
        try {
          await syncBroadcastRecipientStatus(institutionId, status)
        } catch (e) {
          console.error('❌ [broadcast-status] erro:', e)
        }
      }

    } catch (err) {
      console.error('❌ Webhook error:', err)
      // Always return 200 — Meta disables webhooks on consecutive 5xx responses
    }

    return res.status(200).json({ status: 'ok' })
  }

  return res.status(405).end()
}
