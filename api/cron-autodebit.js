// Vercel Cron Job: GET /api/cron-autodebit (Runs daily at 9:00 AM IST)
// Auto-debits EMI ONLY on exact dueDate AND ONLY if loan status === 'Disbursed'
// If user closed the loan early (status === 'Closed'), it is strictly SKIPPED.

function computeInstallment(loan) {
  const P = Number(loan.amount) || 0;
  const tVal = Number(loan.tenureValue || loan.tenure || 12);
  const unit = loan.tenureUnit || 'Months';
  const annualRate = Number(loan.interestRate ?? 12);
  if (unit === 'Days') {
    const interest = (P * annualRate * tVal) / (365 * 100);
    return Math.round(P + interest);
  }
  if (annualRate === 0) return Math.round(P / tVal);
  const r = annualRate / 12 / 100;
  return Math.round((P * r * Math.pow(1 + r, tVal)) / (Math.pow(1 + r, tVal) - 1));
}

function getTodayIST() {
  const now = new Date();
  const istMs = now.getTime() + (5.5 * 60 * 60 * 1000);
  return new Date(istMs).toISOString().slice(0, 10); // YYYY-MM-DD
}

module.exports = async function handler(req, res) {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const firebaseDbUrl = (process.env.FIREBASE_DB_URL || 'https://loann-6d0f4-default-rtdb.firebaseio.com').replace(/\/+$/, '');

  if (!keyId || !keySecret) {
    return res.status(500).json({ error: 'Razorpay credentials missing in Vercel.' });
  }

  const todayIST = getTodayIST();
  const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const results = [];

  try {
    const loansRes = await fetch(`${firebaseDbUrl}/loan_applications.json`);
    const loansObj = await loansRes.json();
    if (!loansObj || typeof loansObj !== 'object') {
      return res.status(200).json({ date: todayIST, processed: 0, results: [] });
    }

    for (const [loanKey, loan] of Object.entries(loansObj)) {
      if (!loan) continue;
      // STRICT CHECK: Never auto-debit if loan is Closed, Rejected, Pending, or Approved
      if (loan.status !== 'Disbursed') continue;
      if (!loan.autopayCompleted || loan.autopayStatus === 'Cancelled') continue;
      if (!loan.autopayRazorpayCustomerId || !loan.autopayRazorpayTokenId) continue;
      if (String(loan.dueDate || '').trim() !== todayIST) continue;
      if (loan.lastAutoDebitDate === todayIST) continue;

      const emiAmount = computeInstallment(loan) + Number(loan.lateFee || 0);
      if (emiAmount <= 0) continue;

      try {
        // 1. Create Razorpay Order for recurring debit
        const ordRes = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: Math.round(emiAmount * 100),
            currency: 'INR',
            payment_capture: 1,
            receipt: `AD_${String(loan.applicationId || loanKey).slice(0, 20)}_${todayIST.replace(/-/g, '')}`
          })
        });
        const ordData = await ordRes.json();
        if (!ordRes.ok || !ordData.id) {
          results.push({ loanKey, status: 'order_failed', error: ordData?.error?.description });
          continue;
        }

        // 2. Trigger Recurring Auto-Debit on Razorpay
        const recRes = await fetch('https://api.razorpay.com/v1/payments/create/recurring', {
          method: 'POST',
          headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: loan.email || 'customer@fintrustindia.in',
            contact: String(loan.phone || '').replace(/[^0-9]/g, '').slice(-10) || '9999999999',
            amount: Math.round(emiAmount * 100),
            currency: 'INR',
            order_id: ordData.id,
            customer_id: loan.autopayRazorpayCustomerId,
            token: loan.autopayRazorpayTokenId,
            recurring: '1',
            description: `AutoPay EMI Debit for Loan ${loan.applicationId || loanKey}`
          })
        });
        const recData = await recRes.json();
        const payId = recData.razorpay_payment_id || recData.id || '';

        if (recRes.ok && payId) {
          const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
          await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              lastAutoDebitDate: todayIST,
              lastAutoDebitPaymentId: payId,
              lastPaymentMode: 'Razorpay AutoPay (Auto-Debit)',
              lastPaymentInfo: `Auto-Debit ₹${emiAmount} triggered on Due Date ${todayIST} [${payId}]`,
              adminNote: `AutoPay auto-debit initiated on ${nowStr} (Payment ID: ${payId}).`
            })
          });
          results.push({ loanKey, applicationId: loan.applicationId, status: 'debited', paymentId: payId, amount: emiAmount });
        } else {
          results.push({ loanKey, applicationId: loan.applicationId, status: 'debit_failed', error: recData?.error?.description });
        }
      } catch (innerErr) {
        results.push({ loanKey, status: 'error', error: innerErr.message });
      }
    }

    return res.status(200).json({ date: todayIST, processed: results.length, results });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
