/**
 * Alertas do painel da TV (16/12/2026)
 * - Caso A: chat esperando a vendedora iniciar (status=waiting)
 * - Caso B: cliente sem resposta em chat já iniciado (status=active, última mensagem do cliente)
 * O tempo só conta em horário comercial: seg. a sex., 8h às 17h30 (Brasília).
 */
const V1 = 'https://back.smclick.com.br/v1/api';

const DEPARTAMENTOS = ['comercial - pf', 'comercial - pf > 20 mil', 'comercial - pj', 'triagem', 'loja online'];
const DIAS_ATIVOS   = 3;            // chats ativos atualizados nos últimos N dias
const BRT_MS        = -3 * 3600e3;  // Brasília, sem horário de verão
const ABRE_MIN      = 8 * 60;       // 8h00
const FECHA_MIN     = 17 * 60 + 30; // 17h30

function deptoValido(nome) {
  return DEPARTAMENTOS.includes(String(nome || '').trim().toLowerCase().replace(/\s+/g, ' '));
}

/** Datas da API: sem fuso = horário de Brasília. */
function parseData(s) {
  if (!s) return null;
  let t = String(s).trim().replace(/(\.\d{3})\d+/, '$1');
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(t)) t += '-03:00';
  const ms = Date.parse(t);
  return isNaN(ms) ? null : ms;
}

/** Minutos em horário comercial entre dois instantes (ms). */
function minutosUteis(ini, fim) {
  if (ini == null || fim == null || fim <= ini) return 0;
  const DIA = 86400e3;
  let total = 0;
  // meia-noite (BRT) do dia de início, em ms UTC
  let dia = Math.floor((ini + BRT_MS) / DIA) * DIA - BRT_MS;
  for (let i = 0; dia < fim && i < 400; i++, dia += DIA) {
    const dow = new Date(dia + BRT_MS).getUTCDay();   // 0 dom ... 6 sáb
    if (dow === 0 || dow === 6) continue;
    const a = Math.max(ini, dia + ABRE_MIN * 60e3);
    const b = Math.min(fim, dia + FECHA_MIN * 60e3);
    if (b > a) total += b - a;
  }
  return Math.round(total / 60e3);
}

/** Quem está com o chat: o principal; senão o último da lista. */
function vendedora(chat) {
  const lista = Array.isArray(chat.attendant) ? chat.attendant : (chat.attendant ? [chat.attendant] : []);
  if (!lista.length) return null;
  const p = lista.find(a => a && a.principal) || lista[lista.length - 1];
  return p && p.name ? String(p.name).trim() : null;
}

function textoMsg(m) {
  const c = m && m.content;
  if (!c) return '';
  if (typeof c === 'string') return c;
  return String(c.text || c.body || '');
}

/** Início da espera de um chat waiting, a partir das mensagens (mais novas primeiro). */
function inicioEspera(chat, mensagens) {
  for (const m of mensagens || []) {
    if (m.type !== 'system') continue;
    const ev = m.content && m.content.event;
    const tx = textoMsg(m);
    if (ev === 'chat-transfered' || /transferida|aguardando no departamento/i.test(tx)) {
      return parseData(m.sent_at || m.created_at);
    }
  }
  return parseData(chat.created_at);
}

/**
 * Monta o resultado.
 * waiting: [{chat, inicio}] · active: [chat]
 */
function calcular(waiting, active, agora) {
  const porVend = {};
  const get = nome => (porVend[nome] = porVend[nome] || { nome, espera: { n: 0, max: 0 }, semResp: { n: 0, max: 0 } });

  for (const { chat, inicio } of waiting) {
    if (!deptoValido(chat.department && chat.department.name)) continue;
    const v = get(vendedora(chat) || 'Sem vendedora');
    const min = minutosUteis(inicio, agora);
    v.espera.n++; v.espera.max = Math.max(v.espera.max, min);
  }

  for (const chat of active) {
    if (!deptoValido(chat.department && chat.department.name)) continue;
    const lm = chat.last_message;
    if (!lm || lm.from_me !== false || lm.internal || lm.type === 'system') continue;
    const nome = vendedora(chat);
    if (!nome) continue;
    const v = get(nome);
    const min = minutosUteis(parseData(lm.sent_at || lm.created_at), agora);
    v.semResp.n++; v.semResp.max = Math.max(v.semResp.max, min);
  }

  const vendedoras = Object.values(porVend).sort((a, b) =>
    Math.max(b.espera.max, b.semResp.max / 2) - Math.max(a.espera.max, a.semResp.max / 2));
  return { geradoEm: new Date(agora).toISOString(), vendedoras };
}

/** Busca no SMClick (getJson(url) → objeto) e calcula. cacheMsgs: Map(chatId → {upd, inicio}). */
async function coletar(getJson, cacheMsgs, agora = Date.now()) {
  const paginar = async (url, limite = 40) => {
    const out = [];
    for (let i = 0; url && i < limite; i++) {
      const d = await getJson(url);
      out.push(...((d && d.results) || []));
      url = d && d.next ? String(d.next).replace(/^http:\/\//i, 'https://') : null;   // a API devolve o "next" com http://
    }
    return out;
  };

  const espera = await paginar(`${V1}/attendances/chat/?status=waiting&page_size=100`);
  const waiting = [];
  const vistos = new Set();
  for (const chat of espera) {
    if (!deptoValido(chat.department && chat.department.name)) continue;
    vistos.add(chat.id);
    const c = cacheMsgs.get(chat.id);
    let inicio;
    if (c && c.upd === chat.updated_at) {
      inicio = c.inicio;
    } else {
      let msgs = [];
      try { msgs = ((await getJson(`${V1}/attendances/message/?chat=${chat.id}&page_size=100`)) || {}).results || []; } catch (e) { }
      inicio = inicioEspera(chat, msgs);
      cacheMsgs.set(chat.id, { upd: chat.updated_at, inicio });
    }
    waiting.push({ chat, inicio });
  }
  for (const id of [...cacheMsgs.keys()]) if (!vistos.has(id)) cacheMsgs.delete(id);

  const d = new Date(agora + BRT_MS);
  const ymd = x => x.toISOString().slice(0, 10);
  const ate = ymd(new Date(d.getTime() + 86400e3));
  const de  = ymd(new Date(d.getTime() - DIAS_ATIVOS * 86400e3));
  const active = await paginar(`${V1}/attendances/chat/?status=active&page_size=100&update_time_range=${de},${ate}`);

  return calcular(waiting, active, agora);
}

const api = { coletar, calcular, minutosUteis, parseData, vendedora, inicioEspera, deptoValido };
if (typeof module !== 'undefined') module.exports = api;
if (typeof window !== 'undefined') window.Alertas = api;
