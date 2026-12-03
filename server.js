// BuffView Shop — public storefront + server backend, orders auto-push to SMMwiz.
// Storage: MantleDB (same store the newspapers use). SMMwiz key lives in the
// settings store and is NEVER sent to the browser (only a masked hint).
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
// verify: giữ lại raw body để SePay HMAC-SHA256 xác thực chữ ký webhook.
app.use(express.json({ limit: '200kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
// Frontend is a single file at the repo root (no static dir, so server files
// are never exposed as downloads).
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ---------- MantleDB ----------
const MANTLE = 'https://mantledb.sh/v2';
const NS_SERVICES = 'buffview-shop-services-2026';
const NS_ORDERS = 'buffview-shop-orders-2026';
const NS_SETTINGS = 'buffview-shop-settings-2026';
const MHEADERS = {
  'User-Agent': 'Mozilla/5.0 (BuffView-Shop/1.0)',
  'Accept': 'application/json',
  'Content-Type': 'application/json',
};

async function mantleGet(ns) {
  const r = await fetch(`${MANTLE}/${ns}/posts`, { headers: MHEADERS });
  if (r.status === 404) return []; // namespace chưa tồn tại = kho trống
  if (!r.ok) throw new Error(`MantleDB GET ${ns} -> ${r.status}`);
  const j = await r.json();
  return Array.isArray(j.items) ? j.items : [];
}
async function mantlePut(ns, items) {
  const r = await fetch(`${MANTLE}/${ns}/posts`, {
    method: 'POST', headers: MHEADERS, body: JSON.stringify({ items }),
  });
  if (!r.ok) throw new Error(`MantleDB POST ${ns} -> ${r.status}`);
  return true;
}
// Serialize all store writes so two simultaneous orders can't overwrite each other.
let writeQueue = Promise.resolve();
function queued(fn) {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => {});
  return run;
}
async function readServices() { return mantleGet(NS_SERVICES); }
async function readOrders() { return mantleGet(NS_ORDERS); }
async function readSettings() {
  const items = await mantleGet(NS_SETTINGS);
  return items[0] || {};
}
async function saveServices(items) { return queued(() => mantlePut(NS_SERVICES, items)); }
async function saveOrders(items) { return queued(() => mantlePut(NS_ORDERS, items)); }
async function saveSettings(obj) { return queued(() => mantlePut(NS_SETTINGS, [obj])); }

// ---------- SMMwiz ----------
const SMMWIZ = 'https://smmwiz.com/api/v2';
async function smmwiz(key, params) {
  const body = new URLSearchParams({ key, ...params });
  const r = await fetch(SMMWIZ, {
    method: 'POST',
    headers: { 'User-Agent': 'BuffView-Shop/1.0', 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { error: text.slice(0, 200) || `HTTP ${r.status}` }; }
}
function smmwizErrorVi(e) {
  const s = String(e || '');
  if (/not enough funds|insufficient/i.test(s)) return 'Số dư SMMwiz không đủ — cần nạp thêm tiền vào SMMwiz.';
  if (/invalid api key/i.test(s)) return 'API key SMMwiz không đúng.';
  if (/incorrect link/i.test(s)) return 'Link không hợp lệ với dịch vụ này.';
  if (/quantity/i.test(s)) return 'Số lượng không nằm trong giới hạn của nhà cung cấp.';
  return s || 'Nhà cung cấp báo lỗi.';
}

// ---------- Admin auth ----------
const sessions = new Map(); // token -> expiresAt
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  try {
    const [, salt, hash] = stored.split(':');
    const h = crypto.scryptSync(pw, salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
  } catch { return false; }
}
function newToken() {
  const t = crypto.randomBytes(32).toString('hex');
  sessions.set(t, Date.now() + 24 * 3600 * 1000);
  return t;
}
function requireAdmin(req, res, next) {
  const t = req.headers['x-admin-token'] || req.body?.token;
  if (!t || !sessions.has(t) || sessions.get(t) < Date.now()) {
    return res.status(401).json({ ok: false, error: 'Chưa đăng nhập Admin.' });
  }
  next();
}

// ---------- Helpers ----------
const STATUS_VI = {
  pending: 'Chờ thanh toán', manual: 'Chờ admin xử lý', running: 'Đang chạy',
  partial: 'Hoàn thành một phần', completed: 'Hoàn thành',
  canceled: 'Đã huỷ', failed: 'Lỗi',
};
// Trạng thái thanh toán (tách riêng khỏi trạng thái chạy đơn).
const PAYMENT_STATUS_VI = {
  unpaid: 'Chờ thanh toán',
  paid: 'Đã thanh toán',
  underpaid: 'Thiếu tiền — chờ xử lý',
};
// Đơn cũ (tạo trước khi có thanh toán tự động) không có paymentStatus:
// đơn đã chạy/hoàn thành coi như đã thanh toán, đơn còn lại coi như chưa.
function paymentInfo(o) {
  const ps = o.paymentStatus || (['running', 'completed', 'partial'].includes(o.status) ? 'paid' : 'unpaid');
  return { paymentStatus: ps, paymentStatusVi: PAYMENT_STATUS_VI[ps] || ps };
}
function publicService(s) {
  return {
    id: s.id, name: s.name, category: s.category, description: s.description,
    priceVnd: s.priceVnd, minQty: s.minQty, maxQty: s.maxQty, unit: s.unit,
    refill: !!s.refill, startTime: s.startTime, active: s.active !== false,
    manual: !s.providerServiceId,
  };
}
function calcTotal(s, qty) {
  return s.unit === '1K' ? Math.round((s.priceVnd * qty) / 1000) : s.priceVnd * qty;
}
// MỞ BÁT: mã MOBAT giảm 20% — chỉ áp cho nhóm view/like/share/favorites,
// KHÔNG áp cho follow, bình luận, review, livestream, tài khoản/token.
function promoEligible(s) {
  const n = (' ' + (s.name || '').toLowerCase() + ' ');
  if (n.includes('follow') || n.includes('comment') || n.includes('bình luận') ||
      n.includes('review') || n.includes('đánh giá') || n.includes('livestream') ||
      n.includes('mắt xem')) return false;
  return n.includes('view') || n.includes('like') || n.includes('share') ||
         n.includes('favorite') || n.includes('tim ') || n.includes('(like)');
}
const PROMO_MOBAT_LIMIT = 10;
function orderCode() {
  return 'BV' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
}
// Light anti-spam: max 10 public orders per IP per hour.
const orderHits = new Map();
function rateLimitOk(ip) {
  const now = Date.now();
  const arr = (orderHits.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (arr.length >= 10) return false;
  arr.push(now);
  orderHits.set(ip, arr);
  return true;
}

// Push one order to SMMwiz. Returns {ok, providerOrderId?, errorVi?}.
async function pushOrder(order, settings) {
  const services = await readServices();
  const svc = services.find((s) => s.id === order.serviceId);
  if (!svc || !svc.providerServiceId) return { ok: false, errorVi: 'Dịch vụ này do admin xử lý thủ công.' };
  if (!settings.smmwizKey) return { ok: false, errorVi: 'Chưa cấu hình API key SMMwiz.' };
  const params = {
    action: 'add',
    service: String(svc.providerServiceId),
    link: order.link,
    quantity: String(order.quantity),
  };
  if (order.note) params.comments = order.note;
  const res = await smmwiz(settings.smmwizKey, params);
  if (res && res.order) return { ok: true, providerOrderId: String(res.order) };
  return { ok: false, errorVi: smmwizErrorVi(res && res.error) };
}
async function updateOrder(code, patch) {
  return queued(async () => {
    const orders = await mantleGet(NS_ORDERS);
    const i = orders.findIndex((o) => o.code === code);
    if (i < 0) return null;
    orders[i] = { ...orders[i], ...patch, updatedAt: new Date().toISOString() };
    await mantlePut(NS_ORDERS, orders);
    return orders[i];
  });
}

// ---------- SePay (xác nhận thanh toán tự động) ----------
// Tài liệu: developer.sepay.vn — Webhooks (mới, payload camelCase) và
// Bank Hub IPN (cũ, payload snake_case). Cả hai thế hệ đều được hỗ trợ.
// Xác thực: HMAC-SHA256 (khuyên dùng) hoặc API Key — chọn 1 khi tạo webhook
// trên my.sepay.vn; shop chấp nhận cả hai (ưu tiên HMAC nếu có secret).
//   HMAC: header X-SePay-Signature: sha256={hex}, X-SePay-Timestamp: {unix}
//         ký: HMAC-SHA256(secret, `${timestamp}.${raw_body}`), chống replay 5 phút.
//         BẮT BUỘC dùng raw body (req.rawBody), không JSON.stringify lại.
//   API Key: header Authorization: Apikey {key}.
// Trả về: HTTP 200 + đúng {"success": true} trong 30 giây SePay mới tính là
// nhận thành công; sai body/status khác đều bị retry.
// Chống trùng: field `id` của SePay là dedup key (giữ nguyên qua retry/replay).
const SEPAY_REPLAY_WINDOW_S = 300;

function extractOrderCode(text) {
  const m = String(text || '').match(/BV[A-Z0-9]+/i);
  return m ? m[0].toUpperCase() : null;
}

// Chuẩn hoá payload SePay về một dạng chung (hỗ trợ cả 2 thế hệ).
function normalizeSepayPayload(b) {
  if (!b || typeof b !== 'object') return null;
  if (b.transferAmount !== undefined || b.transactionDate !== undefined) {
    return {
      txId: b.id != null ? String(b.id) : null,
      gateway: b.gateway || null, accountNumber: b.accountNumber || null,
      code: b.code || null, content: b.content || '', description: b.description || '',
      transferType: b.transferType || null, // 'in' | 'out'
      amount: Number(b.transferAmount), referenceCode: b.referenceCode || null,
    };
  }
  return {
    txId: b.transaction_id != null ? String(b.transaction_id) : null,
    gateway: b.gateway || null, accountNumber: b.account_number || null,
    code: b.payment_code || null, content: b.content || '', description: '',
    transferType: b.transfer_type || null, // 'credit' | 'debit'
    amount: Number(b.amount), referenceCode: b.reference_code || null,
  };
}

function verifySepayHmac(req, secret) {
  const signature = req.headers['x-sepay-signature'] || '';
  const ts = Number(req.headers['x-sepay-timestamp'] || 0);
  if (!secret || !signature || !ts) return false;
  if (Math.abs(Date.now() / 1000 - ts) > SEPAY_REPLAY_WINDOW_S) return false; // chống replay
  const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  const a = Buffer.from(signature), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function verifySepayApiKey(req, key) {
  const auth = req.headers['authorization'] || '';
  if (!key || !auth.startsWith('Apikey ')) return false;
  const a = Buffer.from(auth.slice(7)), b = Buffer.from(key);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Ghi nhận 1 giao dịch SePay cho 1 đơn (chạy trong queue để chống trùng khi
// 2 webhook cùng tới). Tiền nhận được cộng dồn theo từng giao dịch
// (khách chuyển làm 2 lần vẫn khớp). Trả về {matched, paid?, underpaid?, duplicate?...}.
async function processSepayPayment(orderCode, tx) {
  const decided = await queued(async () => {
    const orders = await mantleGet(NS_ORDERS);
    const i = orders.findIndex((o) => o.code === orderCode);
    if (i < 0) return { matched: false };
    const o = orders[i];
    const seenIds = Array.isArray(o.sepayTransactionIds) ? o.sepayTransactionIds
      : (o.sepayTransactionId ? [String(o.sepayTransactionId)] : []);
    if (seenIds.includes(String(tx.txId))) return { matched: true, duplicate: true };
    if (o.paymentStatus === 'paid') return { matched: true, duplicate: true };
    if (['running', 'completed', 'partial'].includes(o.status) && !o.paymentStatus) {
      return { matched: true, duplicate: true }; // đơn cũ đã chạy rồi, không đẩy lại
    }
    if (!Number.isFinite(tx.amount) || tx.amount <= 0) return { matched: true, ignored: true };
    const received = (o.paidAmount || 0) + tx.amount;
    const ids = [...seenIds, String(tx.txId)];
    if (received < o.totalVnd) {
      orders[i] = {
        ...o, paymentStatus: 'underpaid', paidAmount: received,
        sepayTransactionId: String(tx.txId), sepayTransactionIds: ids,
        paymentNote: `Đã nhận ${received.toLocaleString('vi-VN')}đ, còn thiếu ${(o.totalVnd - received).toLocaleString('vi-VN')}đ — liên hệ admin để xử lý.`,
        updatedAt: new Date().toISOString(),
      };
      await mantlePut(NS_ORDERS, orders);
      return { matched: true, underpaid: true, order: orders[i] };
    }
    orders[i] = {
      ...o, paymentStatus: 'paid', paidAmount: received, paidAt: new Date().toISOString(),
      sepayTransactionId: String(tx.txId), sepayTransactionIds: ids,
      sepayGateway: tx.gateway || null, sepayReference: tx.referenceCode || null,
      paymentNote: null, updatedAt: new Date().toISOString(),
    };
    await mantlePut(NS_ORDERS, orders);
    return { matched: true, paid: true, order: orders[i] };
  });
  if (!decided.paid) return decided;
  // Đã thanh toán -> mới đẩy sang SMMwiz (ngoài queue để không giữ lock khi gọi mạng).
  const order = decided.order;
  const st = await readSettings();
  const svc = (await readServices()).find((s) => s.id === order.serviceId);
  if (!svc || !svc.providerServiceId) {
    await updateOrder(order.code, { status: 'manual' });
    return { ...decided, manual: true };
  }
  if (st.autoPush === false) return { ...decided, waitingAdmin: true }; // admin tắt tự đẩy: chờ bấm tay
  const pr = await pushOrder(order, st);
  if (pr.ok) {
    await updateOrder(order.code, { status: 'running', providerOrderId: pr.providerOrderId, providerError: null });
    return { ...decided, pushed: true, providerOrderId: pr.providerOrderId };
  }
  await updateOrder(order.code, { status: 'failed', providerError: pr.errorVi });
  return { ...decided, pushed: false, providerError: pr.errorVi };
}

// ---------- Public API ----------
app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

app.get('/api/services', async (req, res) => {
  try {
    const services = await readServices();
    res.json({ ok: true, services: services.filter((s) => s.active !== false).map(publicService) });
  } catch (e) { res.status(500).json({ ok: false, error: 'Không tải được bảng giá.' }); }
});

app.get('/api/settings-public', async (req, res) => {
  try {
    const st = await readSettings();
    res.json({
      ok: true,
      telegram: st.telegram || '', zalo: st.zalo || '',
      paymentText: st.paymentText || '',
      autoPush: st.autoPush !== false,
      promoMobatLeft: Math.max(0, PROMO_MOBAT_LIMIT - (st.promoMobatUsed || 0)),
    });
  } catch (e) { res.status(500).json({ ok: false, error: 'Không tải được cài đặt.' }); }
});

// Số liệu thật hiển thị công khai trên trang chủ (chỉ hiện số đơn khi > 0).
app.get('/api/stats-public', async (req, res) => {
  try {
    const orders = await readOrders();
    res.json({
      ok: true,
      totalOrders: orders.length,
      doneOrders: orders.filter((o) => ['running', 'completed', 'partial'].includes(o.status)).length,
    });
  } catch (e) { res.status(500).json({ ok: false, error: 'Không tải được số liệu.' }); }
});

app.post('/api/orders', async (req, res) => {
  try {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
    if (!rateLimitOk(ip)) return res.status(429).json({ ok: false, error: 'Bạn đặt đơn quá nhanh, vui lòng thử lại sau.' });
    const { serviceId, link, quantity, note, promoCode, contact } = req.body || {};
    const qty = parseInt(quantity, 10);
    if (!link || !/^https?:\/\/.+/i.test(String(link).trim())) {
      return res.status(400).json({ ok: false, error: 'Link không hợp lệ — dán link đầy đủ bắt đầu bằng http.' });
    }
    if (!contact || !String(contact).trim()) {
      return res.status(400).json({ ok: false, error: 'Vui lòng nhập Telegram / Zalo / SĐT để admin liên hệ khi đơn có vấn đề.' });
    }
    if (!Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ ok: false, error: 'Số lượng không hợp lệ.' });
    }
    const services = await readServices();
    const svc = services.find((s) => s.id === Number(serviceId));
    if (!svc || svc.active === false) return res.status(400).json({ ok: false, error: 'Dịch vụ không tồn tại.' });
    if (qty < svc.minQty || qty > svc.maxQty) {
      return res.status(400).json({ ok: false, error: `Số lượng phải từ ${svc.minQty.toLocaleString('vi-VN')} đến ${svc.maxQty.toLocaleString('vi-VN')}.` });
    }
    const settings = await readSettings();
    const fullTotal = calcTotal(svc, qty);
    // Mã MỞ BÁT: giảm 20% (làm tròn tổng sau giảm về bội số 100đ), tối đa 10 lượt.
    const code = String(promoCode || '').trim().toUpperCase();
    let totalVnd = fullTotal, discountVnd = 0, promoApplied = null;
    if (code === 'MOBAT' && promoEligible(svc) && (settings.promoMobatUsed || 0) < PROMO_MOBAT_LIMIT) {
      totalVnd = Math.round(fullTotal * 0.8 / 100) * 100;
      discountVnd = fullTotal - totalVnd;
      promoApplied = 'MOBAT';
    }
    const order = {
      code: orderCode(), serviceId: svc.id, serviceName: svc.name, category: svc.category,
      link: String(link).trim(), quantity: qty, unit: svc.unit,
      priceVnd: svc.priceVnd, totalVnd, origTotalVnd: fullTotal,
      discountVnd, promoCode: promoApplied,
      contact: String(contact || '').slice(0, 100),
      note: (note || '').slice(0, 500),
      // Thanh toán: đơn mới ở trạng thái chờ thanh toán, CHỈ đẩy sang SMMwiz
      // sau khi SePay webhook xác nhận đã nhận đủ tiền (hoặc admin bấm tay).
      paymentStatus: 'unpaid', paidAmount: 0, paidAt: null,
      sepayTransactionId: null, sepayTransactionIds: [], paymentNote: null,
      status: 'pending', providerOrderId: null, providerError: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    // Save first (so the order is never lost even if the provider call fails).
    await queued(async () => {
      const orders = await mantleGet(NS_ORDERS);
      orders.unshift(order);
      await mantlePut(NS_ORDERS, orders.slice(0, 500));
    });
    if (promoApplied) {
      settings.promoMobatUsed = (settings.promoMobatUsed || 0) + 1;
      await saveSettings(settings);
    }
    // Dịch vụ không có NCC (admin xử lý tay) vẫn giữ status 'manual',
    // nhưng vẫn phải thanh toán trước — admin thấy paymentStatus để đối chiếu.
    if (!svc.providerServiceId) {
      await updateOrder(order.code, { status: 'manual' });
      order.status = 'manual';
    }
    res.json({ ok: true, order: { ...order, ...paymentInfo(order), statusVi: STATUS_VI[order.status] } });
  } catch (e) {
    console.error('POST /api/orders', e);
    res.status(500).json({ ok: false, error: 'Lỗi máy chủ, vui lòng thử lại.' });
  }
});

// Webhook SePay: BIDV báo tiền vào -> tự xác nhận thanh toán -> tự đẩy đơn.
// URL cấu hình trên SePay: https://buffview-shop.onrender.com/api/sepay-webhook
// (Content-Type webhook trên SePay để application/json — mặc định.)
app.post('/api/sepay-webhook', async (req, res) => {
  try {
    let payload;
    try {
      payload = JSON.parse(req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {}));
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid JSON' });
    }
    const st = await readSettings();
    const authed = (st.sepayWebhookSecret && verifySepayHmac(req, st.sepayWebhookSecret)) ||
      (st.sepayApiKey && verifySepayApiKey(req, st.sepayApiKey));
    if (!authed) {
      console.log('SePay webhook: auth failed');
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const tx = normalizeSepayPayload(payload);
    if (!tx || !tx.txId) return res.json({ success: true }); // không nhận dạng được -> bỏ qua
    if (tx.transferType === 'out' || tx.transferType === 'debit') return res.json({ success: true }); // chỉ xử lý tiền vào
    const orderCode = extractOrderCode(tx.code) || extractOrderCode(tx.content) || extractOrderCode(tx.description);
    if (!orderCode) {
      console.log(`SePay tx ${tx.txId}: no order code in content (${tx.gateway}, ${tx.amount}đ)`);
      return res.json({ success: true });
    }
    const r = await processSepayPayment(orderCode, tx);
    if (!r.matched) console.log(`SePay tx ${tx.txId}: order ${orderCode} not found`);
    else if (r.duplicate) console.log(`SePay tx ${tx.txId}: duplicate for ${orderCode}, skipped`);
    else if (r.underpaid) console.log(`SePay tx ${tx.txId}: ${orderCode} underpaid`);
    else if (r.paid) console.log(`SePay tx ${tx.txId}: ${orderCode} PAID ${r.order.paidAmount}đ, pushed=${!!r.pushed}`);
    return res.json({ success: true });
  } catch (e) {
    console.error('POST /api/sepay-webhook', e);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
});

app.get('/api/orders/:code', async (req, res) => {
  try {
    const orders = await readOrders();
    const o = orders.find((x) => x.code === req.params.code.toUpperCase());
    if (!o) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn này.' });
    res.json({ ok: true, order: { ...o, ...paymentInfo(o), statusVi: STATUS_VI[o.status] || o.status } });
  } catch (e) { res.status(500).json({ ok: false, error: 'Không tải được đơn.' }); }
});

// ---------- Admin API ----------
app.post('/api/admin/setup', async (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password || password.length < 6) return res.status(400).json({ ok: false, error: 'Mật khẩu ít nhất 6 ký tự.' });
    const st = await readSettings();
    if (st.adminHash) return res.status(400).json({ ok: false, error: 'Admin đã được tạo rồi — hãy đăng nhập.' });
    st.adminHash = hashPassword(password);
    await saveSettings(st);
    res.json({ ok: true, token: newToken() });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.post('/api/admin/login', async (req, res) => {
  try {
    const { password } = req.body || {};
    const st = await readSettings();
    if (!st.adminHash) return res.status(400).json({ ok: false, error: 'Chưa tạo mật khẩu Admin — hãy tạo mật khẩu trước.', needsSetup: true });
    if (!password || !verifyPassword(password, st.adminHash)) {
      return res.status(401).json({ ok: false, error: 'Mật khẩu không đúng.' });
    }
    res.json({ ok: true, token: newToken() });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const t = req.headers['x-admin-token'] || req.body?.token;
  sessions.delete(t);
  res.json({ ok: true });
});

app.post('/api/admin/change-password', requireAdmin, async (req, res) => {
  try {
    const { current, next } = req.body || {};
    if (!next || next.length < 6) return res.status(400).json({ ok: false, error: 'Mật khẩu mới ít nhất 6 ký tự.' });
    const st = await readSettings();
    if (!verifyPassword(current || '', st.adminHash || '')) {
      return res.status(401).json({ ok: false, error: 'Mật khẩu hiện tại không đúng.' });
    }
    st.adminHash = hashPassword(next);
    await saveSettings(st);
    for (const [t] of sessions) sessions.delete(t);
    res.json({ ok: true, token: newToken() });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    const [orders, services, st] = await Promise.all([readOrders(), readServices(), readSettings()]);
    let balance = null, balanceError = null;
    if (st.smmwizKey) {
      const b = await smmwiz(st.smmwizKey, { action: 'balance' });
      if (b && b.balance !== undefined) balance = b.balance;
      else balanceError = smmwizErrorVi(b && b.error);
    }
    const revenue = orders.filter((o) => ['running', 'completed', 'partial'].includes(o.status))
      .reduce((a, o) => a + (o.totalVnd || 0), 0);
    res.json({
      ok: true,
      totalOrders: orders.length,
      pendingOrders: orders.filter((o) => ['pending', 'manual', 'failed'].includes(o.status)).length,
      runningOrders: orders.filter((o) => o.status === 'running').length,
      revenue, servicesCount: services.length,
      linkedCount: services.filter((s) => s.providerServiceId).length,
      balance, balanceError,
      keyHint: st.smmwizKey ? '••••' + st.smmwizKey.slice(-4) : null,
      autoPush: st.autoPush !== false,
      promoMobatLeft: Math.max(0, PROMO_MOBAT_LIMIT - (st.promoMobatUsed || 0)),
      sepayConfigured: !!(st.sepayApiKey || st.sepayWebhookSecret),
      sepayKeyHint: st.sepayApiKey ? '••••' + st.sepayApiKey.slice(-4) : null,
    });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const orders = await readOrders();
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 200);
    res.json({ ok: true, orders: orders.slice(0, limit).map((o) => ({ ...o, ...paymentInfo(o), statusVi: STATUS_VI[o.status] || o.status })) });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.post('/api/admin/orders/:code/push', requireAdmin, async (req, res) => {
  try {
    const orders = await readOrders();
    const o = orders.find((x) => x.code === req.params.code.toUpperCase());
    if (!o) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn.' });
    const st = await readSettings();
    const r = await pushOrder(o, st);
    if (r.ok) {
      const u = await updateOrder(o.code, { status: 'running', providerOrderId: r.providerOrderId, providerError: null });
      return res.json({ ok: true, order: u });
    }
    const u = await updateOrder(o.code, { status: 'failed', providerError: r.errorVi });
    res.json({ ok: false, error: r.errorVi, order: u });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

// Admin xác nhận tay đã nhận tiền (luồng MoMo / chuyển khoản không qua SePay).
// Chỉ đánh dấu đã thanh toán — muốn chạy đơn thì bấm Đẩy đơn sau đó.
app.post('/api/admin/orders/:code/mark-paid', requireAdmin, async (req, res) => {
  try {
    const { amount, note } = req.body || {};
    const orders = await readOrders();
    const o = orders.find((x) => x.code === req.params.code.toUpperCase());
    if (!o) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn.' });
    if (paymentInfo(o).paymentStatus === 'paid') {
      return res.json({ ok: true, order: { ...o, ...paymentInfo(o) } });
    }
    const paidAmount = Number(amount) > 0 ? Number(amount) : o.totalVnd;
    const u = await updateOrder(o.code, {
      paymentStatus: 'paid', paidAmount, paidAt: new Date().toISOString(),
      paymentNote: String(note || 'Admin xác nhận đã nhận tiền (MoMo / chuyển khoản tay).').slice(0, 200),
    });
    res.json({ ok: true, order: { ...u, ...paymentInfo(u) } });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.post('/api/admin/orders/:code/refresh', requireAdmin, async (req, res) => {
  try {
    const orders = await readOrders();
    const o = orders.find((x) => x.code === req.params.code.toUpperCase());
    if (!o) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn.' });
    if (!o.providerOrderId) return res.status(400).json({ ok: false, error: 'Đơn này chưa có mã bên SMMwiz.' });
    const st = await readSettings();
    if (!st.smmwizKey) return res.status(400).json({ ok: false, error: 'Chưa cấu hình API key SMMwiz.' });
    const r = await smmwiz(st.smmwizKey, { action: 'status', order: o.providerOrderId });
    if (r && r.status) {
      const map = { Pending: 'running', Processing: 'running', 'In progress': 'running', Partial: 'partial', Completed: 'completed', Canceled: 'canceled' };
      // Lưu ý: NCC báo Pending = đơn đã đẩy, NCC chưa bắt đầu chạy -> vẫn là
      // 'running', không quay lại 'pending' (giờ 'pending' nghĩa là chờ thanh toán).
      const u = await updateOrder(o.code, { status: map[r.status] || o.status, remains: r.remains ?? null, charge: r.charge ?? null });
      return res.json({ ok: true, order: u, providerStatus: r.status });
    }
    res.json({ ok: false, error: smmwizErrorVi(r && r.error) });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.post('/api/admin/orders/:code/status', requireAdmin, async (req, res) => {
  const { status } = req.body || {};
  if (!STATUS_VI[status]) return res.status(400).json({ ok: false, error: 'Trạng thái không hợp lệ.' });
  const u = await updateOrder(req.params.code.toUpperCase(), { status });
  if (!u) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn.' });
  res.json({ ok: true, order: u });
});

app.get('/api/admin/services', requireAdmin, async (req, res) => {
  try {
    const services = await readServices();
    res.json({ ok: true, services });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.put('/api/admin/services/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const patch = req.body || {};
    const allowed = ['name', 'description', 'priceVnd', 'minQty', 'maxQty', 'active', 'providerServiceId', 'refill', 'startTime', 'unit', 'category', 'costVnd'];
    const services = await readServices();
    const i = services.findIndex((s) => s.id === id);
    if (i < 0) return res.status(404).json({ ok: false, error: 'Không tìm thấy dịch vụ.' });
    for (const k of allowed) if (patch[k] !== undefined) services[i][k] = patch[k];
    if (services[i].providerServiceId === '') services[i].providerServiceId = null;
    await saveServices(services);
    res.json({ ok: true, service: services[i] });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

// Sync costs + suggested prices from the live SMMwiz catalog (admin only).
app.post('/api/admin/sync-costs', requireAdmin, async (req, res) => {
  try {
    const st = await readSettings();
    if (!st.smmwizKey) return res.status(400).json({ ok: false, error: 'Chưa cấu hình API key SMMwiz.' });
    const cat = await smmwiz(st.smmwizKey, { action: 'services' });
    if (!Array.isArray(cat)) return res.status(400).json({ ok: false, error: smmwizErrorVi(cat && cat.error) });
    const byId = new Map(cat.map((s) => [Number(s.service), s]));
    const services = await readServices();
    let updated = 0;
    for (const s of services) {
      const p = s.providerServiceId ? byId.get(Number(s.providerServiceId)) : null;
      if (!p) continue;
      const rate = parseFloat(p.rate);
      s.costVnd = Math.round(rate * 26000);
      s.suggestedPriceVnd = Math.round(rate * 26000 * 1.3 / 100) * 100;
      updated++;
    }
    await saveServices(services);
    res.json({ ok: true, providerCount: cat.length, updated });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

// Search the live SMMwiz catalog (for mapping a service in Admin).
let catalogCache = { at: 0, data: null };
app.get('/api/admin/smmwiz/services', requireAdmin, async (req, res) => {
  try {
    const st = await readSettings();
    if (!st.smmwizKey) return res.status(400).json({ ok: false, error: 'Chưa cấu hình API key SMMwiz.' });
    const now = Date.now();
    if (!catalogCache.data || now - catalogCache.at > 10 * 60 * 1000) {
      const cat = await smmwiz(st.smmwizKey, { action: 'services' });
      if (!Array.isArray(cat)) return res.status(400).json({ ok: false, error: smmwizErrorVi(cat && cat.error) });
      catalogCache = { at: now, data: cat };
    }
    const q = (req.query.q || '').toLowerCase();
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
    const out = catalogCache.data
      .filter((s) => !q || `${s.name} ${s.category} ${s.service}`.toLowerCase().includes(q))
      .slice(0, limit)
      .map((s) => ({ service: s.service, name: s.name, category: s.category, rate: s.rate, min: s.min, max: s.max, type: s.type }));
    res.json({ ok: true, total: catalogCache.data.length, services: out });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const st = await readSettings();
    res.json({
      ok: true,
      settings: {
        telegram: st.telegram || '', zalo: st.zalo || '',
        paymentText: st.paymentText || '', autoPush: st.autoPush !== false,
        keyHint: st.smmwizKey ? '••••' + st.smmwizKey.slice(-4) : null,
        hasKey: !!st.smmwizKey,
        sepayKeyHint: st.sepayApiKey ? '••••' + st.sepayApiKey.slice(-4) : null,
        hasSepayKey: !!st.sepayApiKey,
        hasSepaySecret: !!st.sepayWebhookSecret,
        sepayConfigured: !!(st.sepayApiKey || st.sepayWebhookSecret),
      },
    });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const p = req.body || {};
    const st = await readSettings();
    if (typeof p.smmwizKey === 'string' && p.smmwizKey.trim()) st.smmwizKey = p.smmwizKey.trim();
    if (typeof p.telegram === 'string') st.telegram = p.telegram.slice(0, 200);
    if (typeof p.zalo === 'string') st.zalo = p.zalo.slice(0, 200);
    if (typeof p.paymentText === 'string') st.paymentText = p.paymentText.slice(0, 2000);
    if (typeof p.autoPush === 'boolean') st.autoPush = p.autoPush;
    // SePay: chỉ lưu khi có giá trị mới (để trống = giữ nguyên), KHÔNG bao giờ
    // trả lại giá trị thật qua API.
    if (typeof p.sepayApiKey === 'string' && p.sepayApiKey.trim()) st.sepayApiKey = p.sepayApiKey.trim().slice(0, 200);
    if (typeof p.sepayWebhookSecret === 'string' && p.sepayWebhookSecret.trim()) st.sepayWebhookSecret = p.sepayWebhookSecret.trim().slice(0, 200);
    await saveSettings(st);
    catalogCache = { at: 0, data: null };
    res.json({ ok: true, keyHint: st.smmwizKey ? '••••' + st.smmwizKey.slice(-4) : null });
  } catch (e) { res.status(500).json({ ok: false, error: 'Lỗi máy chủ.' }); }
});

// ---------- Seed + start ----------
async function seedIfNeeded() {
  try {
    const services = await readServices();
    if (!services.length) {
      const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-services.json'), 'utf8'));
      await mantlePut(NS_SERVICES, seed);
      console.log(`Seeded ${seed.length} services`);
    } else {
      console.log(`Services store already has ${services.length} services`);
    }
    const st = await readSettings();
    if (!st || Object.keys(st).length === 0) {
      await mantlePut(NS_SETTINGS, [{ autoPush: true, telegram: '', zalo: '', paymentText: '', sepayApiKey: '', sepayWebhookSecret: '' }]);
      console.log('Seeded default settings');
    }
  } catch (e) {
    console.error('Seed failed (will retry on next request):', e.message);
  }
}

// ---------- SEO: robots.txt + sitemap.xml ----------
app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send(
          'User-agent: *\nAllow: /\nSitemap: https://buffview-shop.onrender.com/sitemap.xml\n'
        );
});
app.get('/sitemap.xml', (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    res.type('application/xml').send(
          `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
          `  <url><loc>https://buffview-shop.onrender.com/</loc><lastmod>${today}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>\n` +
          `</urlset>`
        );
});

  app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

seedIfNeeded().then(() => {
  app.listen(PORT, () => console.log(`BuffView shop listening on :${PORT}`));
});
