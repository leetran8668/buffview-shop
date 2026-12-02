// Test local cho SePay webhook — KHÔNG chạm dữ liệu live.
// Mock global.fetch TRƯỚC khi require server.js: MantleDB + SMMwiz chạy trên bộ nhớ.
// Chạy: node test-sepay-webhook.js   (thoát 0 = tất cả pass)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = 3101;
process.env.PORT = String(PORT);

// ---- Mock stores (MantleDB trong bộ nhớ) ----
const seedServices = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-services.json'), 'utf8'));
const stores = {
  'buffview-shop-services-2026': [...seedServices],
  'buffview-shop-orders-2026': [],
  'buffview-shop-settings-2026': [],
};
let smmwizAddCalls = 0;
const smmwizOrders = [];

const realFetch = global.fetch; // giữ fetch thật cho các request tới localhost trong test

global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
  const m = u.match(/mantledb\.sh\/v2\/([^/]+)\/posts/);
  if (m) {
    const ns = m[1];
    if (!opts.method || opts.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ items: stores[ns] ?? [] }) };
    }
    const body = JSON.parse(opts.body || '{}');
    stores[ns] = body.items || [];
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  }
  if (u.includes('smmwiz.com/api/v2')) {
    const params = new URLSearchParams(opts.body || '');
    const action = params.get('action');
    if (action === 'add') {
      smmwizAddCalls++;
      const id = String(9990000 + smmwizAddCalls);
      smmwizOrders.push({ order: id, service: params.get('service'), link: params.get('link'), quantity: params.get('quantity') });
      return { ok: true, status: 200, text: async () => JSON.stringify({ order: id }) };
    }
    if (action === 'balance') return { ok: true, status: 200, text: async () => JSON.stringify({ balance: '3.16', currency: 'USD' }) };
    if (action === 'status') return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'Completed', remains: '0', charge: '0.20' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ error: 'unknown action' }) };
  }
  throw new Error('Unexpected fetch: ' + u);
};

require('./server.js');

const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function api(path, opts = {}) {
  const { headers: extraHeaders, ...rest } = opts;
  const r = await fetch(BASE + path, { headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) }, ...rest });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = { _raw: text }; }
  return { status: r.status, ...j };
}
async function waitReady() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch { /* chưa lên */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server did not start');
}
function signWebhook(secret, rawBody) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return { 'x-sepay-signature': sig, 'x-sepay-timestamp': String(ts) };
}
async function createOrder(serviceId = 19, quantity = 5000) {
  const r = await api('/api/orders', { method: 'POST', body: JSON.stringify({ serviceId, link: 'https://www.tiktok.com/@the.gioi.kiem.hiep68/video/7712769383298305311', quantity, promoCode: '', contact: 'test' }) });
  if (!r.ok) throw new Error('create order failed: ' + JSON.stringify(r));
  return r.order;
}
async function sendWebhook(payload, secret, extraHeaders = {}) {
  const raw = JSON.stringify(payload);
  const headers = secret ? signWebhook(secret, raw) : {};
  return api('/api/sepay-webhook', { method: 'POST', headers: { ...headers, ...extraHeaders }, body: raw });
}
function sepayPayload(code, amount, id, extra = {}) {
  return { id, gateway: 'BIDV', transactionDate: '2026-12-02 22:30:00', accountNumber: '4831105801', subAccount: '', code: null, content: `${code} chuyen tien mua view`, transferType: 'in', description: '', transferAmount: amount, accumulated: 100000, referenceCode: 'FT' + id, ...extra };
}
async function getOrder(code) {
  return (await api('/api/orders/' + code)).order;
}

(async () => {
  await waitReady();

  // 1. Setup admin + cấu hình SePay
  const setup = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ password: 'test123456' }) });
  check('admin setup', setup.ok === true, JSON.stringify(setup).slice(0, 120));
  const auth = { 'x-admin-token': setup.token };
  const save = await api('/api/admin/settings', { method: 'PUT', headers: auth, body: JSON.stringify({ smmwizKey: 'test-smmwiz-key', sepayApiKey: 'test-apikey-abc', sepayWebhookSecret: 'test-secret-123' }) });
  check('lưu cấu hình SePay qua admin', save.ok === true);
  const pub = await api('/api/settings-public');
  check('settings-public KHÔNG lộ sepay key/secret', !('sepayApiKey' in pub) && !('sepayWebhookSecret' in pub) && !JSON.stringify(pub).includes('test-secret') && !JSON.stringify(pub).includes('test-apikey'));

  // 2. Đơn mới KHÔNG tự đẩy
  const a = await createOrder();
  check('đơn mới paymentStatus=unpaid', a.paymentStatus === 'unpaid', a.code);
  check('đơn mới status=pending (chờ thanh toán)', a.status === 'pending');
  check('đơn mới KHÔNG tự đẩy (SMMwiz calls=0)', smmwizAddCalls === 0);

  // 3. Webhook đúng mã + đúng tiền (HMAC) -> paid + push 1 lần
  const w1 = await sendWebhook(sepayPayload(a.code, a.totalVnd, 900001), 'test-secret-123');
  check('webhook đúng trả 200 {success:true}', w1.status === 200 && w1.success === true, JSON.stringify(w1));
  const aAfter = await getOrder(a.code);
  check('đơn A đã thanh toán', aAfter.paymentStatus === 'paid' && aAfter.paidAmount === a.totalVnd, JSON.stringify({ ps: aAfter.paymentStatus, amt: aAfter.paidAmount }));
  check('đơn A status=running + có mã SMMwiz', aAfter.status === 'running' && !!aAfter.providerOrderId, String(aAfter.providerOrderId));
  check('SMMwiz add calls=1', smmwizAddCalls === 1);

  // 4. Webhook trùng (cùng id) -> không push lần 2
  const w2 = await sendWebhook(sepayPayload(a.code, a.totalVnd, 900001), 'test-secret-123');
  check('webhook trùng trả 200', w2.status === 200 && w2.success === true);
  check('không push lần 2 (calls vẫn 1)', smmwizAddCalls === 1);

  // 5. Replay với txId khác nhưng đơn đã paid -> không push lần 2
  const w3 = await sendWebhook(sepayPayload(a.code, a.totalVnd, 900002), 'test-secret-123');
  check('replay txId khác trả 200, không push lần 2', w3.status === 200 && smmwizAddCalls === 1);

  // 6. Thiếu tiền -> underpaid, không push; chuyển thêm -> đủ -> paid + push
  const b = await createOrder();
  const w4 = await sendWebhook(sepayPayload(b.code, b.totalVnd - 2000, 900003), 'test-secret-123');
  check('thiếu tiền trả 200', w4.status === 200 && w4.success === true);
  const b1 = await getOrder(b.code);
  check('đơn B underpaid, chưa push', b1.paymentStatus === 'underpaid' && b1.paidAmount === b.totalVnd - 2000 && b1.status === 'pending' && smmwizAddCalls === 1, JSON.stringify({ ps: b1.paymentStatus, amt: b1.paidAmount }));
  await sendWebhook(sepayPayload(b.code, 2000, 900004), 'test-secret-123');
  const b2 = await getOrder(b.code);
  check('chuyển thêm đủ tiền -> paid + push', b2.paymentStatus === 'paid' && b2.paidAmount === b.totalVnd && b2.status === 'running' && smmwizAddCalls === 2, JSON.stringify({ ps: b2.paymentStatus, amt: b2.paidAmount, calls: smmwizAddCalls }));

  // 7. Mã đơn không tồn tại -> 200, không crash, không push
  const w6 = await sendWebhook(sepayPayload('BVUNKNOWN999', 7000, 900005), 'test-secret-123');
  check('mã đơn không tồn tại trả 200, không push', w6.status === 200 && w6.success === true && smmwizAddCalls === 2);

  // 8. Sai chữ ký -> 401
  const badRaw = JSON.stringify(sepayPayload(a.code, a.totalVnd, 900006));
  const w7 = await api('/api/sepay-webhook', { method: 'POST', headers: signWebhook('wrong-secret', badRaw), body: badRaw });
  check('sai chữ ký trả 401', w7.status === 401);

  // 9. Không có xác thực -> 401
  const w8 = await api('/api/sepay-webhook', { method: 'POST', body: JSON.stringify(sepayPayload(a.code, a.totalVnd, 900007)) });
  check('không xác thực trả 401', w8.status === 401);

  // 10. Tiền ra (transferType out) -> 200, bỏ qua
  const c = await createOrder();
  const w9 = await sendWebhook(sepayPayload(c.code, c.totalVnd, 900008, { transferType: 'out' }), 'test-secret-123');
  const c1 = await getOrder(c.code);
  check('tiền ra bị bỏ qua, đơn vẫn unpaid', w9.status === 200 && c1.paymentStatus === 'unpaid' && smmwizAddCalls === 2);

  // 11. Payload cũ snake_case (Bank Hub IPN) -> paid + push
  const d = await createOrder();
  const legacy = { transaction_id: '800001', gateway: 'BIDV', transaction_date: '2026-12-02 22:35:00', account_number: '4831105801', va: null, payment_code: d.code, content: d.code + ' chuyen tien', transfer_type: 'credit', amount: d.totalVnd, reference_code: 'FT800001', accumulated: 0 };
  const w10 = await sendWebhook(legacy, 'test-secret-123');
  const d1 = await getOrder(d.code);
  check('payload snake_case cũ -> paid + push', w10.status === 200 && d1.paymentStatus === 'paid' && d1.status === 'running' && smmwizAddCalls === 3, JSON.stringify({ ps: d1.paymentStatus, calls: smmwizAddCalls }));

  // 12. Xác thực bằng API Key (không HMAC) -> paid + push
  const e = await createOrder();
  const rawE = JSON.stringify(sepayPayload(e.code, e.totalVnd, 900009));
  const w11 = await api('/api/sepay-webhook', { method: 'POST', headers: { Authorization: 'Apikey test-apikey-abc' }, body: rawE });
  const e1 = await getOrder(e.code);
  check('API Key auth -> paid + push', w11.status === 200 && e1.paymentStatus === 'paid' && smmwizAddCalls === 4, JSON.stringify({ ps: e1.paymentStatus, calls: smmwizAddCalls }));

  // 13. Admin mark-paid (luồng MoMo) + đẩy tay
  const g = await createOrder();
  const mp = await api(`/api/admin/orders/${g.code}/mark-paid`, { method: 'POST', headers: auth, body: JSON.stringify({ amount: g.totalVnd, note: 'MoMo test' }) });
  check('admin mark-paid', mp.ok === true && mp.order.paymentStatus === 'paid');
  const push = await api(`/api/admin/orders/${g.code}/push`, { method: 'POST', headers: auth, body: '{}' });
  check('admin đẩy tay sau mark-paid', push.ok === true && smmwizAddCalls === 5);

  // 14. Tra cứu đơn hiển thị trạng thái thanh toán
  const look = await api('/api/orders/' + a.code);
  check('lookup có paymentStatusVi=Đã thanh toán', look.order.paymentStatusVi === 'Đã thanh toán', String(look.order.paymentStatusVi));

  console.log(`\nSMMwiz add calls: ${smmwizAddCalls} (kỳ vọng 5)`);
  console.log(failures === 0 ? 'ALL TESTS PASSED' : `${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('TEST CRASH:', e); process.exit(1); });
