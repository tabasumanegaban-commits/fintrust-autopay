// Vercel Serverless Function: POST /api/verify-autopay
// Verifies Razorpay HMAC-SHA256 signature, fetches token_id from Razorpay, and updates Firebase

const crypto = require('crypto');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const firebaseDbUrl = (process.env.FIREBASE_DB_URL || 'https://loann-6d0f4-default-rtdb.firebaseio.com').replace(/\/+$/, '');

  if (!keyId || !keySecret) {
    return res.status(500).json({ error: 'RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is not configured in Vercel.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const {
      loanKey,
      applicationId,
      customer_id,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    } = body;

    if (!loanKey || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing required verification parameters.' });
    }

    // 1. Verify HMAC-SHA256 signature
    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({ error: 'Invalid Razorpay signature! Verification failed.' });
    }

    // 2. Fetch Payment details from Razorpay to get the permanent recurring token_id
    const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    let tokenId = '';
    try {
      const payRes = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpay_payment_id)}`, {
        method: 'GET',
        headers: { 'Authorization': authHeader }
      });
      if (payRes.ok) {
        const payData = await payRes.json();
        tokenId = payData.token_id || '';
      }
    } catch (e) {}

    // Fallback: fetch latest token for this customer if payment didn't return token_id yet
    if (!tokenId && customer_id) {
      try {
        const tokRes = await fetch(`https://api.razorpay.com/v1/customers/${encodeURIComponent(customer_id)}/tokens`, {
          method: 'GET',
          headers: { 'Authorization': authHeader }
        });
        if (tokRes.ok) {
          const tokData = await tokRes.json();
          if (tokData.items && tokData.items.length > 0) {
            tokenId = tokData.items[0].id || '';
          }
        }
      } catch (e) {}
    }

    // 3. Update Firebase Realtime Database
    const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    const fbPayload = {
      autopayCompleted: true,
      autopayStatus: 'Completed',
      autopayRef: razorpay_payment_id,
      autopayRazorpayOrderId: razorpay_order_id,
      autopayRazorpayCustomerId: customer_id || '',
      autopayRazorpayTokenId: tokenId,
      autopayCompletedAt: nowStr,
      adminNote: `AutoPay verified via Razorpay API (${razorpay_payment_id}) for Loan ${applicationId || loanKey}. Ready for final disbursal.`
    };

    const fbRes = await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fbPayload)
    });

    if (!fbRes.ok) {
      const fbErr = await fbRes.text();
      return res.status(500).json({ error: 'Signature verified, but Firebase update failed: ' + fbErr });
    }

    return res.status(200).json({
      success: true,
      verified: true,
      payment_id: razorpay_payment_id,
      order_id: razorpay_order_id,
      token_id: tokenId,
      completedAt: nowStr
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Verification Error' });
  }
};
