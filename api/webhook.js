// Vercel Serverless Function: POST /api/webhook
// Razorpay Official Webhook: handles payment.captured (actual debit success), payment.failed (bounce + retry), token.cancelled

const crypto = require('crypto');

function addDaysIST(baseDateStr, days) {
  const d = new Date(`${baseDateStr}T00:00:00+05:30`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function getTodayIST() {
  const istMs = Date.now() + (5.5 * 60 * 60 * 1000);
  return new Date(istMs).toISOString().slice(0, 10);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  const firebaseDbUrl = (process.env.FIREBASE_DB_URL || 'https://loann-6d0f4-default-rtdb.firebaseio.com').replace(/\/+$/, '');

  try {
    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    if (webhookSecret) {
      const signature = req.headers['x-razorpay-signature'] || '';
      const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      if (signature !== expected) {
        return res.status(400).json({ error: 'Invalid Webhook Signature' });
      }
    }

    const eventData = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const event = eventData.event || '';
    const todayIST = getTodayIST();
    const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

    const payment = eventData?.payload?.payment?.entity || null;
    const token = eventData?.payload?.token?.entity || null;
    const notes = payment?.notes || token?.notes || {};
    const loanKey = notes.loan_key || notes.loanKey || '';

    // Log event in Firebase for Admin audit
    await fetch(`${firebaseDbUrl}/autopay_events.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event,
        loanKey,
        paymentId: payment?.id || '',
        tokenId: token?.id || payment?.token_id || '',
        amount: payment ? Number(payment.amount || 0) / 100 : 0,
        errorReason: payment?.error_description || '',
        timestamp: nowStr
      })
    }).catch(() => {});

    if (!loanKey) {
      return res.status(200).json({ received: true, note: 'No loan_key in notes' });
    }

    const loanRes = await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`);
    const loan = await loanRes.json();
    if (!loan) return res.status(200).json({ received: true, note: 'Loan not found' });

    // 1. Payment Captured (Money ACTUALLY debited from customer bank)
    if (event === 'payment.captured' && payment && loan.status === 'Disbursed') {
      const amtInr = Math.round(Number(payment.amount || 0) / 100);
      // Ignore ₹1 mandate auth payment (amtInr >= 10) and prevent duplicate settlement
      if (loan.lastAutoDebitPaymentId !== payment.id && amtInr >= 10) {
        const totalInst = (loan.tenureUnit || 'Months') === 'Days' ? 1 : Number(loan.tenureValue || loan.tenure || 12);
        const newPaid = Number(loan.emisPaid || 0) + 1;
        const isClosed = newPaid >= totalInst;
        const dueStr = String(loan.dueDate || loan.autopayScheduledDate || '').trim();

        const patchBody = {
          emisPaid: newPaid,
          status: isClosed ? 'Closed' : 'Disbursed',
          ...(isClosed ? { closedAt: new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) } : {}),
          lateFee: 0,
          autopayBounceCharge: 0,
          autopayRetryDate: '',
          preDebitAlertText: '',
          pendingAutoDebitPaymentId: '',
          lastAutoDebitDate: todayIST,
          lastAutoDebitPaymentId: payment.id,
          lastAutoDebitStatus: 'SUCCESS',
          lastPaymentMode: 'Razorpay AutoPay (Captured)',
          lastPaymentInfo: `Confirmed ₹${amtInr.toLocaleString('en-IN')} via Razorpay AutoPay [${payment.id}]`,
          adminNote: `AutoPay payment captured on ${nowStr} (${payment.id}).`
        };

        if (!isClosed && (loan.tenureUnit || 'Months') === 'Months' && dueStr) {
          const nextDue = new Date(`${dueStr}T00:00:00+05:30`);
          nextDue.setMonth(nextDue.getMonth() + 1);
          patchBody.dueDate = nextDue.toISOString().slice(0, 10);
          patchBody.autopayScheduledDate = patchBody.dueDate;
        }

        await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patchBody)
        });

        await fetch(`${firebaseDbUrl}/emi_receipts/${encodeURIComponent(loanKey)}.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            receiptNo: 'RCPT-' + Math.floor(100000 + Math.random() * 900000),
            loanKey,
            applicationId: loan.applicationId || loanKey,
            userId: loan.userId || '',
            borrowerName: loan.fullName || '',
            installmentNo: newPaid,
            amount: amtInr,
            paymentId: payment.id,
            mode: 'Razorpay AutoPay (Captured)',
            date: todayIST,
            timestamp: nowStr
          })
        });
      }
    }

    // 2. Payment Failed (Auto-Debit Bounce -> Bounce Charge + Auto-Retry)
    if (event === 'payment.failed' && payment && loan.status === 'Disbursed') {
      const cfgRes = await fetch(`${firebaseDbUrl}/admin_config/autopaySettings.json`);
      const cfg = (await cfgRes.json()) || {};
      const bounceChargePerFail = Number(cfg.bounceCharge ?? 250);
      const retryDays = Number(cfg.retryDays ?? 2);
      const maxRetries = Number(cfg.maxRetries ?? 2);

      const newBounceCount = Number(loan.autopayBounceCount || 0) + 1;
      const newBounceCharge = Number(loan.autopayBounceCharge || 0) + bounceChargePerFail;
      const nextRetry = newBounceCount <= maxRetries ? addDaysIST(todayIST, retryDays) : '';

      await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pendingAutoDebitPaymentId: '',
          autopayBounceCount: newBounceCount,
          autopayBounceCharge: newBounceCharge,
          autopayLastBounceReason: payment.error_description || 'Insufficient balance / Bank declined',
          autopayLastBounceDate: todayIST,
          autopayRetryDate: nextRetry,
          lastAutoDebitStatus: 'BOUNCED',
          adminNote: `AutoPay BOUNCED on ${todayIST} (${payment.error_description || 'Declined'}). Bounce Fee +₹${bounceChargePerFail}.${nextRetry ? ' Auto-retry scheduled: ' + nextRetry : ''}`
        })
      });
    }

    // 3. Token Cancelled on Bank/UPI App side
    if (event === 'token.cancelled' && token) {
      await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          autopayCompleted: false,
          autopayStatus: 'Cancelled',
          autopayRazorpayTokenId: '',
          autopayCancelledAt: nowStr,
          adminNote: `Customer/Bank cancelled AutoPay mandate on ${nowStr}.`
        })
      });
    }

    return res.status(200).json({ received: true, event, loanKey });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Webhook Error' });
  }
};