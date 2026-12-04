// Vercel Serverless Function: POST /api/otp
// Generates and verifies 6-digit OTPs (5-minute expiry) stored in Firebase

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const firebaseDbUrl = (process.env.FIREBASE_DB_URL || 'https://loann-6d0f4-default-rtdb.firebaseio.com').replace(/\/+$/, '');

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { action = 'send', userId, purpose = 'WITHDRAWAL', otp } = body;
    const cleanUid = String(userId || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!cleanUid) return res.status(400).json({ error: 'Valid userId is required.' });

    const key = `${cleanUid}_${String(purpose).toUpperCase()}`;

    if (action === 'send') {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const expiresAt = Date.now() + 5 * 60 * 1000;
      await fetch(`${firebaseDbUrl}/otp_verifications/${encodeURIComponent(key)}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, expiresAt, attempts: 0 })
      });
      return res.status(200).json({ success: true, otp: code, expiresInSeconds: 300 });
    }

    if (action === 'verify') {
      const r = await fetch(`${firebaseDbUrl}/otp_verifications/${encodeURIComponent(key)}.json`);
      const rec = await r.json();
      if (!rec || !rec.code) return res.status(400).json({ error: 'OTP not found or already used.' });
      if (Date.now() > Number(rec.expiresAt || 0)) {
        return res.status(400).json({ error: 'OTP expired. Please request a new OTP.' });
      }
      if (String(rec.code) !== String(otp || '').trim()) {
        return res.status(400).json({ error: 'Invalid OTP. Please check and try again.' });
      }
      await fetch(`${firebaseDbUrl}/otp_verifications/${encodeURIComponent(key)}.json`, { method: 'DELETE' });
      return res.status(200).json({ success: true, verified: true });
    }

    return res.status(400).json({ error: 'Invalid action. Use "send" or "verify".' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'OTP Error' });
  }
};
