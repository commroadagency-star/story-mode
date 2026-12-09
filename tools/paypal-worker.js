// Story Mode: private PayPal reader. Paste this whole file into a Cloudflare Worker.
// It only READS (balance + money coming in). It never charges or sends money.
// Add 3 secrets in the Worker's settings: PAYPAL_CLIENT_ID, PAYPAL_SECRET, APP_KEY.
// Only the Story Mode site can call it, and only with your APP_KEY.

const ORIGIN = 'https://commroadagency-star.github.io';
const API = 'https://api-m.paypal.com';
let memo = null; // last answer, reused for 2 minutes

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'X-Key', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Vary': 'Origin', 'Cache-Control': 'no-store' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const send = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (!env.APP_KEY || !env.PAYPAL_CLIENT_ID || !env.PAYPAL_SECRET) return send({ error: 'Server secrets are not set yet' }, 500);
    if (!(await sameText(req.headers.get('X-Key') || '', env.APP_KEY))) return send({ error: 'bad_key' }, 401);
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
