// Vercel Serverless Function: POST /api/cancel-autopay
// Genuinely revokes/deletes the AutoPay token on Razorpay AND updates Firebase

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
    const { loanKey, customer_id, token_id, reason = 'Cancelled by Admin' } = body;

    const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    let rzpCancelled = false;
    let rzpMessage = 'No active Razorpay token found to delete.';

    let effectiveCustId = customer_id || '';
    let effectiveTokenId = token_id || '';

    // If token_id wasn't passed, try fetching it from Firebase loan record
    if (loanKey && (!effectiveCustId || !effectiveTokenId)) {
      const lRes = await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`);
      if (lRes.ok) {
        const lData = await lRes.json();
        if (lData) {
          effectiveCustId = effectiveCustId || lData.autopayRazorpayCustomerId || '';
          effectiveTokenId = effectiveTokenId || lData.autopayRazorpayTokenId || '';
        }
      }
    }

    // Genuinely DELETE token on Razorpay so it can NEVER auto-debit again
    if (effectiveCustId && effectiveTokenId) {
      const delRes = await fetch(
        `https://api.razorpay.com/v1/customers/${encodeURIComponent(effectiveCustId)}/tokens/${encodeURIComponent(effectiveTokenId)}`,
        {
          method: 'DELETE',
          headers: { 'Authorization': authHeader }
        }
      );
      const delData = await delRes.json().catch(() => ({}));
      if (delRes.ok || delData.deleted === true) {
        rzpCancelled = true;
        rzpMessage = 'AutoPay token permanently deleted on Razorpay.';
      } else {
        rzpMessage = delData?.error?.description || 'Razorpay token cancel returned non-OK (may already be deleted).';
      }
    }

    // Update Firebase if loanKey provided
    if (loanKey) {
      const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          autopayCompleted: false,
          autopayRequested: false,
          autopayStatus: 'Cancelled',
          autopayLink: '',
          autopayRazorpayTokenId: '',
          autopayCancelledAt: nowStr,
          adminNote: `AutoPay mandate cancelled on Razorpay (${reason}) on ${nowStr}.`
        })
      });
    }

    return res.status(200).json({
      success: true,
      razorpayCancelled: rzpCancelled,
      message: rzpMessage
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Cancel AutoPay Error' });
  }
};
