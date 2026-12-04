// Vercel Serverless Function: POST /api/create-autopay
// Creates/reuses Razorpay Customer + Recurring Mandate Order locked to exact Loan ID, Due Date & Repayment Amount

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret) {
    return res.status(500).json({ error: 'RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is not configured in Vercel.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const {
      loanKey,
      applicationId,
      userId,
      name,
      email,
      contact,
      dueDate,
      repaymentAmount,
      maxAmount,
      method = 'upi'
    } = body;

    if (!loanKey || !applicationId) {
      return res.status(400).json({ error: 'Missing loanKey or applicationId.' });
    }
    const effectiveRepayAmt = Number(repaymentAmount || maxAmount || 0);
    if (!effectiveRepayAmt || effectiveRepayAmt <= 0) {
      return res.status(400).json({ error: 'Valid repaymentAmount is required.' });
    }

    const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const cleanPhone = String(contact || '').replace(/[^0-9]/g, '').slice(-10);
    const cleanEmail = (email && String(email).includes('@'))
      ? String(email).trim().toLowerCase()
      : `user_${String(userId || applicationId).toLowerCase().replace(/[^a-z0-9]/g, '')}@fintrustindia.in`;

    // 1. Create or reuse existing Razorpay Customer (never fails on existing customer)
    const custRes = await fetch('https://api.razorpay.com/v1/customers', {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: String(name || userId || 'FinTrust Customer').slice(0, 50),
        email: cleanEmail,
        contact: cleanPhone || undefined,
        fail_existing: '0',
        notes: {
          user_id: String(userId || ''),
          loan_id: String(applicationId || '')
        }
      })
    });
    let custData = await custRes.json();

    if (!custRes.ok || !custData.id) {
      const listRes = await fetch('https://api.razorpay.com/v1/customers?count=100', {
        headers: { 'Authorization': authHeader }
      });
      const listData = await listRes.json().catch(() => ({}));
      const found = (listData.items || []).find(
        (c) =>
          (cleanPhone && String(c.contact || '').endsWith(cleanPhone)) ||
          (cleanEmail && String(c.email || '').toLowerCase() === cleanEmail)
      );
      if (found && found.id) {
        custData = found;
      } else {
        return res.status(400).json({
          error: custData?.error?.description || 'Failed to create or fetch Razorpay customer.',
          details: custData
        });
      }
    }

    // 2. Mandate expiry: at least +60 days after dueDate (or 1 year for monthly loans)
    const nowSec = Math.floor(Date.now() / 1000);
    let expireAt = nowSec + (365 * 2 * 24 * 60 * 60);
    if (dueDate && /^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      const dueTs = Math.floor(new Date(`${dueDate}T23:59:59+05:30`).getTime() / 1000);
      expireAt = Math.max(dueTs + 365 * 86400, nowSec + 180 * 86400);
    }

    // Max mandate amount allows exact repayment + potential late/bounce fee headroom
    const maxAmtPaise = Math.max(10000, Math.round((effectiveRepayAmt + 5000) * 100));

    const tokenPayload = method === 'emandate'
      ? { max_amount: maxAmtPaise, expire_at: expireAt, auth_type: 'netbanking' }
      : { max_amount: maxAmtPaise, expire_at: expireAt, frequency: 'as_presented' };

    const orderPayload = {
      amount: method === 'emandate' ? 0 : 100, // ₹1 (100 paise) required for UPI AutoPay auth
      currency: 'INR',
      method: method === 'emandate' ? 'emandate' : 'upi',
      customer_id: custData.id,
      receipt: `AP_${String(applicationId).slice(0, 28)}`,
      notes: {
        loan_key: String(loanKey),
        loan_id: String(applicationId),
        user_id: String(userId || ''),
        due_date: String(dueDate || ''),
        repayment_amount: String(effectiveRepayAmt)
      },
      token: tokenPayload
    };

    const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify(orderPayload)
    });
    const orderData = await orderRes.json();

    if (!orderRes.ok || !orderData.id) {
      return res.status(400).json({
        error: orderData?.error?.description || 'Failed to create Razorpay AutoPay order. Ensure Recurring Payments is enabled on Razorpay.',
        details: orderData
      });
    }

    return res.status(200).json({
      success: true,
      key_id: keyId,
      customer_id: custData.id,
      order_id: orderData.id,
      amount: orderData.amount,
      currency: orderData.currency || 'INR',
      dueDate: dueDate || '',
      repaymentAmount: effectiveRepayAmt
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
};
