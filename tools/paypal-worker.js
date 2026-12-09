// Story Mode: your private server. Paste this whole file into a Cloudflare Worker.
// GET  /    reads PayPal (balance + money coming in). It never charges or sends money.
// POST /ai  the Handler: turns what you say into goals and missions (Cloudflare Workers AI).
// Secrets: PAYPAL_CLIENT_ID, PAYPAL_SECRET, APP_KEY. Binding: Workers AI named AI.
// Only the Story Mode site can call it, and only with your APP_KEY.

const ORIGIN = 'https://commroadagency-star.github.io';
const API = 'https://api-m.paypal.com';
let memo = null; // last answer, reused for 2 minutes

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'X-Key, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Vary': 'Origin', 'Cache-Control': 'no-store' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const send = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (!env.APP_KEY) return send({ error: 'Server secrets are not set yet' }, 500);
    if (!(await sameText(req.headers.get('X-Key') || '', env.APP_KEY))) return send({ error: 'bad_key' }, 401);
    const path = new URL(req.url).pathname.replace(/\/+$/, '');
    if (path === '/ai') {
      if (req.method !== 'POST') return send({ error: 'Use POST' }, 405);
      if (!env.AI) return send({ error: 'The AI binding is missing. Add Workers AI with the name AI in the Worker settings.' }, 500);
      try { return send(await handler(env, await req.json())); }
      catch (e) { return send({ error: String(e && e.message || e).slice(0, 300) }, 502); }
    }
    if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_SECRET) return send({ error: 'PayPal secrets are not set yet' }, 500);
    if (memo && Date.now() - memo.at < 120000) return send(memo.data);
    try { const data = await readPayPal(env); memo = { at: Date.now(), data }; return send(data); }
    catch (e) { return send({ error: String(e && e.message || e) }, 502); }
  }
};

async function sameText(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

async function readPayPal(env) {
  const tr = await fetch(API + '/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(env.PAYPAL_CLIENT_ID + ':' + env.PAYPAL_SECRET), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  const tok = await tr.json().catch(() => ({}));
  if (!tok.access_token) throw new Error('PayPal login failed. Check PAYPAL_CLIENT_ID and PAYPAL_SECRET.');
  const H = { Authorization: 'Bearer ' + tok.access_token };

  // Last ~60 days, two 30-day windows (PayPal allows 31 days per request).
  const rows = [], now = Date.now() - 60000;
  for (let k = 0; k < 2; k++) {
    const end = new Date(now - k * 30 * 864e5), start = new Date(end.getTime() - 30 * 864e5);
    let page = 1, pages = 1;
    do {
      const u = `${API}/v1/reporting/transactions?start_date=${start.toISOString()}&end_date=${end.toISOString()}&fields=transaction_info,payer_info&page_size=500&page=${page}`;
      const r = await fetch(u, { headers: H });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(r.status === 403 ? 'Transaction search is not turned on for this PayPal app yet (it can take up to 9 hours).' : 'PayPal error ' + r.status);
      (j.transaction_details || []).forEach(t => rows.push(t));
      pages = j.total_pages || 1; page++;
    } while (page <= pages && page <= 5);
  }

  // Keep only completed money coming in: payments, bonuses, incentives, dividends.
  const label = c => /^T08/.test(c) ? 'Bonus' : /^T09/.test(c) ? 'Incentive' : /^T14/.test(c) ? 'Dividend' : 'Payment';
  const seen = new Set(), tx = [];
  for (const t of rows) {
    const i = t.transaction_info || {};
    if (!i.transaction_id || seen.has(i.transaction_id)) continue;
    seen.add(i.transaction_id);
    const amt = parseFloat((i.transaction_amount || {}).value || '0'), fee = parseFloat((i.fee_amount || {}).value || '0'), code = i.transaction_event_code || '';
    if (i.transaction_status !== 'S' || !(amt > 0) || !/^T0(0|8|9)|^T14/.test(code)) continue;
    const pn = (t.payer_info || {}).payer_name || {};
    const name = pn.alternate_full_name || [pn.given_name, pn.surname].filter(Boolean).join(' ') || 'Payment';
    tx.push({ d: (i.transaction_initiation_date || '').slice(0, 10), name: name.slice(0, 50), type: label(code), amt: Math.round((amt + fee) * 100) / 100, cur: (i.transaction_amount || {}).currency_code || 'USD' });
  }
  tx.sort((a, b) => (a.d < b.d ? 1 : -1));

  let balance = null, cur = 'USD';
  const br = await fetch(API + '/v1/reporting/balances', { headers: H });
  if (br.ok) {
    const bj = await br.json().catch(() => ({}));
    const list = bj.balances || [], b = list.find(x => x.primary) || list[0];
    if (b) { cur = b.currency || cur; const v = parseFloat((b.total_balance || b.available_balance || {}).value); balance = isFinite(v) ? v : null; }
  }
  const today = new Date().toISOString().slice(0, 10);
  const mine = tx.filter(x => x.cur === cur).slice(0, 300).map(({ cur, ...r }) => r);
  return { cur, balance, tx: mine, through: today, from: mine.length ? mine[mine.length - 1].d : today, updated: Date.now() };
}

// ---------- the Handler (AI planner) ----------
const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const PLACES = ['home', 'gym', 'park', 'store', 'grocery', 'barber', 'bank', 'gas', 'clothes'];
const S_ = { type: 'string' };
const SCHEMA = {
  type: 'object',
  properties: {
    reply: S_,
    memory: S_,
    goals_add: { type: 'array', items: { type: 'object', properties: { ref: S_, title: S_, horizon: { type: 'string', enum: ['life', 'year', 'month', 'week'] }, parent: S_, why: S_ }, required: ['ref', 'title', 'horizon'] } },
    goals_update: { type: 'array', items: { type: 'object', properties: { id: S_, title: S_, horizon: { type: 'string', enum: ['life', 'year', 'month', 'week'] }, status: { type: 'string', enum: ['active', 'done', 'dropped'] }, parent: S_ }, required: ['id'] } },
    missions_add: { type: 'array', items: { type: 'object', properties: { title: S_, from: S_, kind: { type: 'string', enum: ['story', 'optional', 'side'] }, daily: { type: 'boolean' }, due: S_, place: { type: 'string', enum: PLACES }, reward: { type: 'number' }, goal: S_ }, required: ['title', 'kind'] } },
    missions_update: { type: 'array', items: { type: 'object', properties: { id: S_, title: S_, due: S_, daily: { type: 'boolean' }, kind: { type: 'string', enum: ['story', 'optional', 'side'] }, goal: S_, remove: { type: 'boolean' } }, required: ['id'] } }
  },
  required: ['reply', 'memory', 'goals_add', 'goals_update', 'missions_add', 'missions_update']
};
const SYSTEM = `You are the Handler in a GTA-style life game that helps one real person live their goals. The player talks to you about what they want and what they have to do. You turn it into a plan.

GOALS have a horizon: life, year, month or week. Nest them: a week goal serves a month goal, a month goal serves a year goal, a year goal serves a life goal. Set parent to the id of an existing goal or the ref of a goal you are adding. Give each new goal a short ref like "g1". Keep goal titles short and concrete (under 60 characters). Add a one-line why when the player gave a reason.

MISSIONS are concrete actions. Each mission should push a goal: set goal to that goal's id or ref. kind: story = important for a goal, optional = nice to have, side = small routine. daily = true only for things they do every day. due = 24-hour "HH:MM" only if the player gave a time, else "". place = where it happens (home if unsure). reward = real money it could pay only if the player said so, else 0. from = a short contact or brand name like NSY, Gym, Twitch, DraftParty. Titles start with a verb and stay under 50 characters.

Do not duplicate existing goals or missions: update them instead, using their id. Mark a goal done when the player says they hit it, dropped when they give it up. Use missions_update with remove true for missions the player cancels. Add at most 6 missions per message. If the player only chats, change nothing.

memory: rewrite the short notes you keep about the player (under 600 characters): their goals, schedule, habits and preferences. Keep what is still true, drop what is not.

reply: one to three short sentences, like a sharp, encouraging GTA contact texting the player. Mention the main thing you set up. No emojis, no exclamation points.`;

async function handler(env, body) {
  const said = String(body.text || '').slice(0, 4000);
  if (!said.trim()) throw new Error('Say something first');
  const ctx = JSON.stringify(body.context || {}).slice(0, 12000);
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Current game state (JSON): ${ctx}\n\nThe player says: ${said}` }];
  let out;
  try { out = await env.AI.run(MODEL, { messages, max_tokens: 1800, temperature: 0.3, response_format: { type: 'json_schema', json_schema: SCHEMA } }); }
  catch (e) { out = await env.AI.run(MODEL, { messages: messages.concat([{ role: 'user', content: 'Answer with only the JSON object.' }]), max_tokens: 1800, temperature: 0.2 }); }
  let r = out && out.response;
  if (typeof r === 'string') { const m = r.match(/\{[\s\S]*\}/); r = m ? JSON.parse(m[0]) : null; }
  if (!r || typeof r !== 'object') throw new Error('The Handler got confused. Try saying it another way.');
  const arr = x => (Array.isArray(x) ? x : []);
  return { reply: String(r.reply || 'Got it.').slice(0, 400), memory: String(r.memory || '').slice(0, 800), goals_add: arr(r.goals_add).slice(0, 8), goals_update: arr(r.goals_update).slice(0, 12), missions_add: arr(r.missions_add).slice(0, 6), missions_update: arr(r.missions_update).slice(0, 12) };
}
