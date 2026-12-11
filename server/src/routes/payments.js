import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { audit, data, save } from '../store.js';
import { createOrder, razorpayStatus, verifyWebhook, verifySignature } from '../razorpay.js';

export const paymentsRouter = Router();

const bad = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });
const limit = rateLimit({ windowMs: 10 * 60 * 1000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many payment attempts. Please wait a few minutes.' } });
const idText = (v) => (typeof v === 'string' ? v.trim().slice(0, 80) : '');
const paise = (rupees) => Math.round(rupees * 100);

const findOrder = (id) => {
  const o = data().orders.find((x) => x.id === idText(id));
  if (!o) throw bad('Order not found.', 404);
  return o;
};

// Marks an order paid. Safe to call twice (the browser and the webhook both do), and only ever moves to "paid".
async function markPaid(order, { paymentId, amountPaise, by }) {
  if (order.paymentStatus === 'paid') return false;
  const previous = { paymentStatus: order.paymentStatus, confirmedTotal: order.confirmedTotal, paymentReceipt: order.paymentReceipt };
  const amount = amountPaise / 100;
  order.paymentStatus = 'paid';
  order.confirmedTotal = amount;
  order.paymentReceipt = { amount, reference: paymentId, method: 'razorpay', confirmedBy: by, confirmedAt: new Date().toISOString() };
  order.history = [...(order.history || []), { at: order.paymentReceipt.confirmedAt, status: order.status, by: `payment received (${by})` }];
  audit(by, 'payment.received', `${order.id} · ${paymentId}`);
  try { await save(); } catch (err) { Object.assign(order, previous); order.history.pop(); throw err; }
  return true;
}

// Lets the checkout page know whether to offer online payment. Only the public key id is shared.
paymentsRouter.get('/config', (req, res) => {
  const s = razorpayStatus();
  res.set('Cache-Control', 'no-store');
  res.json({ online: s.enabled, keyId: s.enabled ? s.keyId : '' });
});

// Step 1: a payment order for an order that was just placed. The amount always comes from the order on the server.
paymentsRouter.post('/razorpay/order', limit, async (req, res, next) => {
  try {
    const o = findOrder(req.body?.orderId);
    if (!razorpayStatus().enabled) throw bad('Online payment is not set up yet.', 503);
    if (o.payment === 'cod') throw bad('This order is cash on delivery.');
    if (o.status === 'cancelled') throw bad('This order was cancelled.');
    if (o.paymentStatus === 'paid') throw bad('This order is already paid.');
    if (o.unpriced > 0) throw bad('This order still has items to be priced. We will send you a payment link once the price is confirmed.');
    const amount = paise(o.total ?? o.subtotal);
    if (!(amount >= 100)) throw bad('This order has nothing to pay.');
    // Opening the popup again for the same order reuses the same payment order.
    if (!(o.razorpay?.orderId && o.razorpay.amount === amount)) {
      const created = await createOrder({ amount, receipt: o.id, notes: { order: o.id } });
      o.razorpay = { orderId: created.id, amount, createdAt: new Date().toISOString() };
      await save();
    }
    const s = razorpayStatus();
    res.json({ keyId: s.keyId, razorpayOrderId: o.razorpay.orderId, amount, currency: 'INR', mode: s.mode });
  } catch (err) { next(err); }
});

// Step 2: the browser reports a finished payment. It counts only if the signature matches.
paymentsRouter.post('/razorpay/verify', limit, async (req, res, next) => {
  try {
    const o = findOrder(req.body?.orderId);
    const orderId = idText(req.body?.razorpay_order_id);
    const paymentId = idText(req.body?.razorpay_payment_id);
    if (!o.razorpay?.orderId || o.razorpay.orderId !== orderId) throw bad('This payment does not belong to this order.');
    if (!verifySignature(orderId, paymentId, idText(req.body?.razorpay_signature))) throw bad('We could not confirm this payment. If money was taken, it will be matched to your order automatically; otherwise contact us with your order number.');
    await markPaid(o, { paymentId, amountPaise: o.razorpay.amount, by: 'razorpay' });
    res.json({ ok: true, paymentStatus: o.paymentStatus });
  } catch (err) { next(err); }
});

// Razorpay calls this when a payment succeeds, even if the customer closed the page. It needs the raw request body, so
// index.js mounts it before the JSON parser.
export async function razorpayWebhook(req, res, next) {
  try {
    if (!verifyWebhook(req.body, req.get('X-Razorpay-Signature'))) return res.status(400).json({ error: 'Bad signature.' });
    let event;
    try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).json({ error: 'Bad body.' }); }
    if (event?.event === 'payment.captured' || event?.event === 'order.paid') {
      const payment = event.payload?.payment?.entity;
      const razorpayOrderId = payment?.order_id || event.payload?.order?.entity?.id;
      const order = data().orders.find((x) => x.razorpay?.orderId && x.razorpay.orderId === razorpayOrderId);
      // The amount must be exactly what we asked Razorpay to collect.
      if (order && payment?.id && payment.amount === order.razorpay.amount && payment.currency === 'INR') {
        await markPaid(order, { paymentId: payment.id, amountPaise: payment.amount, by: 'razorpay webhook' });
      } else if (order) {
        console.error('Razorpay webhook did not match the order', order.id);
      }
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
}
