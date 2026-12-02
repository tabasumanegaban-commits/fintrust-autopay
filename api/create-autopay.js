// Vercel Serverless Function: POST /api/create-autopay
// Creates a Razorpay Customer + Recurring Mandate Order (UPI AutoPay / eNACH)
// Environment Variables required in Vercel:
//   RAZORPAY_KEY_ID     (e.g. rzp_test_... or rzp_live_...)
//   RAZORPAY_KEY_SECRET (your Razorpay Key Secret)

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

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
      maxAmount,
      method = 'upi' // 'upi' (UPI AutoPay) or 'emandate' (eNACH)
    } = body;

    if (!loanKey || !applicationId) {
      return res.status(400).json({ error: 'Missing loanKey or applicationId.' });
    }

    const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');

    // 1. Create (or reuse) Razorpay Customer
    const custRes = await fetch('https://api.razorpay.com/v1/customers', {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: String(name || userId || 'FinTrust Customer').slice(0, 50),
        email: String(email || 'customer@fintrustindia.in').trim(),
        contact: String(contact || '').replace(/[^0-9]/g, '').slice(-10) || undefined,
        fail_existing: 0,
        notes: {
          user_id: String(userId || ''),
          loan_id: String(applicationId || '')
        }
      })
    });
    const custData = await custRes.json();
    if (!custRes.ok || !custData.id) {
      return res.status(400).json({
        error: custData?.error?.description || 'Failed to create Razorpay customer.',
        details: custData
      });
    }

    // 2. Create Razorpay Mandate Registration Order
    // Note: For UPI AutoPay / eNACH registration, initial auth amount can be ₹0 (0 paise) or ₹1 (100 paise)
    const maxAmtPaise = Math.max(10000, Math.round((Number(maxAmount) || 50000) * 100));
    const expireAt = Math.floor(Date.now() / 1000) + (365 * 2 * 24 * 60 * 60); // 2 years validity

    const tokenPayload = method === 'emandate'
      ? {
          max_amount: maxAmtPaise,
          expire_at: expireAt,
          auth_type: 'netbanking'
        }
      : {
          max_amount: maxAmtPaise,
          expire_at: expireAt,
          frequency: 'as_presented'
        };

    const orderPayload = {
      amount: method === 'emandate' ? 0 : 100, // ₹0 for eNACH, ₹1 (100 paise) auth for UPI AutoPay
      currency: 'INR',
      method: method === 'emandate' ? 'emandate' : 'upi',
      customer_id: custData.id,
      receipt: `AP_${String(applicationId).slice(0, 28)}`,
      notes: {
        loan_key: String(loanKey),
        loan_id: String(applicationId),
        user_id: String(userId || '')
      },
      token: tokenPayload
    };

    const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(orderPayload)
    });
    const orderData = await orderRes.json();

    if (!orderRes.ok || !orderData.id) {
      return res.status(400).json({
        error: orderData?.error?.description || 'Failed to create Razorpay AutoPay order. Ensure Recurring Payments (UPI AutoPay / eNACH) is enabled on your Razorpay account.',
        details: orderData
      });
    }

    return res.status(200).json({
      success: true,
      key_id: keyId,
      customer_id: custData.id,
      order_id: orderData.id,
      amount: orderData.amount,
      currency: orderData.currency || 'INR'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
};
