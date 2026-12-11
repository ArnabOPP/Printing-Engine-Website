import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// A stand-in for Razorpay's API, so no real account or money is involved.
const asked = [];
const razorpay = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    asked.push({ path: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: `order_${asked.length}`, amount: body.amount, currency: body.currency }));
  });
});
await new Promise((r) => razorpay.listen(0, '127.0.0.1', r));

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pe-razorpay-test-'));
Object.assign(process.env, {
  DATA_DIR: directory,
  JWT_SECRET: 'test-only-secret-with-at-least-32-characters',
  R2_BUCKET: '',
  RAZORPAY_KEY_ID: 'rzp_test_abc123',
  RAZORPAY_KEY_SECRET: 'test_secret_value',
  RAZORPAY_WEBHOOK_SECRET: 'hook_secret_value',
  RAZORPAY_API_BASE: `http://127.0.0.1:${razorpay.address().port}`,
});
const { paymentsRouter, razorpayWebhook } = await import('../src/routes/payments.js');
const { data } = await import('../src/store.js');

const app = express();
app.post('/hook', express.raw({ type: '*/*' }), razorpayWebhook);
app.use(express.json());
app.use('/payments', paymentsRouter);
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // eslint-disable-line no-unused-vars
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.on('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); razorpay.close(); });

const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
const order = (extra = {}) => {
  const o = { id: `PE-T${data().orders.length}`, status: 'placed', payment: 'upi', paymentStatus: 'pending', subtotal: 500, total: 450.5, unpriced: 0, history: [], customer: {}, items: [], ...extra };
  data().orders.unshift(o);
  return o;
};

test('config shares only the public key id', async () => {
  const j = await (await fetch(`${base}/payments/config`)).json();
  assert.deepEqual(j, { online: true, keyId: 'rzp_test_abc123' });
});

test('payment order uses the server total in paise and the secret never leaves', async () => {
  const o = order();
  const r = await post('/payments/razorpay/order', { orderId: o.id, amount: 1 }); // a cheaper amount from the browser is ignored
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.amount, 45050);
  assert.equal(j.keyId, 'rzp_test_abc123');
  assert.ok(!JSON.stringify(j).includes('test_secret_value'));
  const sent = asked.at(-1);
  assert.equal(sent.body.amount, 45050);
  assert.equal(sent.body.receipt, o.id);
  assert.equal(sent.auth, `Basic ${Buffer.from('rzp_test_abc123:test_secret_value').toString('base64')}`);
  // Opening the popup again reuses the same payment order.
  const before = asked.length;
  const again = await (await post('/payments/razorpay/order', { orderId: o.id })).json();
  assert.equal(again.razorpayOrderId, j.razorpayOrderId);
  assert.equal(asked.length, before);
});

test('cash on delivery, cancelled, unpriced and unknown orders are refused', async () => {
  assert.equal((await post('/payments/razorpay/order', { orderId: order({ payment: 'cod', paymentStatus: 'cod' }).id })).status, 400);
  assert.equal((await post('/payments/razorpay/order', { orderId: order({ status: 'cancelled' }).id })).status, 400);
  assert.equal((await post('/payments/razorpay/order', { orderId: order({ unpriced: 1 }).id })).status, 400);
  assert.equal((await post('/payments/razorpay/order', { orderId: 'PE-NOPE' })).status, 404);
});

test('a correct signature marks the order paid, a wrong one does not', async () => {
  const o = order();
  const j = await (await post('/payments/razorpay/order', { orderId: o.id })).json();
  const verify = (sig, payId = 'pay_1') => post('/payments/razorpay/verify', { orderId: o.id, razorpay_order_id: j.razorpayOrderId, razorpay_payment_id: payId, razorpay_signature: sig });

  assert.equal((await verify('0'.repeat(64))).status, 400);
  assert.equal(o.paymentStatus, 'pending');
  // A real signature for a different payment id does not work either.
  assert.equal((await verify(hmac('test_secret_value', `${j.razorpayOrderId}|pay_other`))).status, 400);
  // A signature made with the wrong secret does not work.
  assert.equal((await verify(hmac('someone_elses_secret', `${j.razorpayOrderId}|pay_1`))).status, 400);

  const ok = await verify(hmac('test_secret_value', `${j.razorpayOrderId}|pay_1`));
  assert.equal(ok.status, 200);
  assert.equal(o.paymentStatus, 'paid');
  assert.equal(o.paymentReceipt.reference, 'pay_1');
  assert.equal(o.paymentReceipt.amount, 450.5);
  assert.equal(o.confirmedTotal, 450.5);
  // Paying twice changes nothing.
  assert.equal((await verify(hmac('test_secret_value', `${j.razorpayOrderId}|pay_1`))).status, 200);
  assert.equal(o.history.filter((h) => /payment received/.test(h.by)).length, 1);
  assert.equal((await post('/payments/razorpay/order', { orderId: o.id })).status, 400);
});

test('a payment id cannot be used on a different order', async () => {
  const a = order();
  const b = order();
  const ja = await (await post('/payments/razorpay/order', { orderId: a.id })).json();
  await post('/payments/razorpay/order', { orderId: b.id });
  const r = await post('/payments/razorpay/verify', { orderId: b.id, razorpay_order_id: ja.razorpayOrderId, razorpay_payment_id: 'pay_x', razorpay_signature: hmac('test_secret_value', `${ja.razorpayOrderId}|pay_x`) });
  assert.equal(r.status, 400);
  assert.equal(b.paymentStatus, 'pending');
});

const hook = (event, secret = 'hook_secret_value') => {
  const raw = JSON.stringify(event);
  return fetch(`${base}/hook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': hmac(secret, raw) }, body: raw });
};

test('the webhook marks an order paid when the customer closed the page', async () => {
  const o = order();
  const j = await (await post('/payments/razorpay/order', { orderId: o.id })).json();
  const event = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_hook', order_id: j.razorpayOrderId, amount: 45050, currency: 'INR' } } } };

  const badSig = await hook(event, 'wrong_secret');
  assert.equal(badSig.status, 400);
  assert.equal(o.paymentStatus, 'pending');

  assert.equal((await hook(event)).status, 200);
  assert.equal(o.paymentStatus, 'paid');
  assert.equal(o.paymentReceipt.reference, 'pay_hook');
  assert.equal((await hook(event)).status, 200); // Razorpay retries: still fine
  assert.equal(o.history.filter((h) => /payment received/.test(h.by)).length, 1);
});

test('the webhook ignores a payment for the wrong amount', async () => {
  const o = order();
  const j = await (await post('/payments/razorpay/order', { orderId: o.id })).json();
  const event = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_low', order_id: j.razorpayOrderId, amount: 100, currency: 'INR' } } } };
  assert.equal((await hook(event)).status, 200);
  assert.equal(o.paymentStatus, 'pending');
});
