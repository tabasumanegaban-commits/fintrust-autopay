// Vercel Serverless Function: POST /api/trigger-autodebit
// Admin 1-Click Manual Auto-Debit for a specific Loan ID

function computeInstallment(loan) {
  const P = Number(loan.amount) || 0;
  const tVal = Number(loan.tenureValue || loan.tenure || 12);
  const unit = loan.tenureUnit || 'Months';
  const annualRate = Number(loan.interestRate ?? 12);
  let totalInstallments = unit === 'Days' ? 1 : tVal;
  let installment = 0;
  if (unit === 'Days') {
    installment = Math.round(P + (P * annualRate * tVal) / (365 * 100));
  } else if (annualRate === 0) {
    installment = Math.round(P / tVal);
  } else {
    const r = annualRate / 12 / 100;
    installment = Math.round((P * r * Math.pow(1 + r, tVal)) / (Math.pow(1 + r, tVal) - 1));
  }
  return { installment, totalInstallments };
}

function getTodayIST() {
  const istMs = Date.now() + (5.5 * 60 * 60 * 1000);
  return new Date(istMs).toISOString().slice(0, 10);
}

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
    return res.status(500).json({ error: 'Razorpay credentials missing in Vercel.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { loanKey, customAmount } = body;
    if (!loanKey) return res.status(400).json({ error: 'loanKey is required.' });

    const loanRes = await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`);
    const loan = await loanRes.json();
    if (!loan) return res.status(404).json({ error: 'Loan not found.' });
    if (loan.status !== 'Disbursed') return res.status(400).json({ error: `Loan status is "${loan.status}". Only Disbursed loans can be auto-debited.` });
    if (!loan.autopayCompleted || !loan.autopayRazorpayCustomerId || !loan.autopayRazorpayTokenId) {
      return res.status(400).json({ error: 'Active Razorpay AutoPay token not found for this Loan ID.' });
    }

    const calc = computeInstallment(loan);
    const debitAmount = Number(customAmount) > 0
      ? Number(customAmount)
      : (calc.installment + Number(loan.lateFee || 0) + Number(loan.autopayBounceCharge || 0));

    if (debitAmount <= 0) return res.status(400).json({ error: 'Invalid debit amount.' });

    const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const todayIST = getTodayIST();
    const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

    // 1. Create Order
    const ordRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: Math.round(debitAmount * 100),
        currency: 'INR',
        payment_capture: 1,
        receipt: `MD_${String(loan.applicationId || loanKey).slice(0, 20)}_${Date.now().toString().slice(-4)}`,
        notes: { loan_key: String(loanKey), loan_id: String(loan.applicationId || ''), trigger: 'ADMIN_MANUAL' }
      })
    });
    const ordData = await ordRes.json();
    if (!ordRes.ok || !ordData.id) {
      return res.status(400).json({ error: ordData?.error?.description || 'Order creation failed' });
    }

    // 2. Recurring Debit
    const recRes = await fetch('https://api.razorpay.com/v1/payments/create/recurring', {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: loan.email || 'customer@fintrustindia.in',
        contact: String(loan.phone || '').replace(/[^0-9]/g, '').slice(-10) || '9999999999',
        amount: Math.round(debitAmount * 100),
        currency: 'INR',
        order_id: ordData.id,
        customer_id: loan.autopayRazorpayCustomerId,
        token: loan.autopayRazorpayTokenId,
        recurring: '1',
        description: `Admin AutoPay Debit for Loan ${loan.applicationId || loanKey}`,
        notes: { loan_key: String(loanKey), loan_id: String(loan.applicationId || '') }
      })
    });
    const recData = await recRes.json();
    const payId = recData.razorpay_payment_id || recData.id || '';

    if (!recRes.ok || !payId) {
      return res.status(400).json({ error: recData?.error?.description || 'Auto-Debit failed on bank/Razorpay.' });
    }

    // 3. Update Firebase & save individual receipt
    const newPaid = Number(loan.emisPaid || 0) + 1;
    const isClosed = newPaid >= calc.totalInstallments;
    const patchBody = {
      emisPaid: newPaid,
      status: isClosed ? 'Closed' : 'Disbursed',
      lateFee: 0,
      autopayBounceCharge: 0,
      autopayRetryDate: '',
      lastAutoDebitDate: todayIST,
      lastAutoDebitPaymentId: payId,
      lastAutoDebitStatus: 'SUCCESS',
      lastPaymentMode: 'Razorpay AutoPay (Admin Triggered)',
      lastPaymentInfo: `Auto-Debited ₹${debitAmount.toLocaleString('en-IN')} on ${todayIST} [${payId}]`,
      adminNote: `Manual Auto-Debit ₹${debitAmount} succeeded on ${nowStr} (${payId}).`
    };
    if (!isClosed && (loan.tenureUnit || 'Months') === 'Months' && loan.dueDate) {
      const nextDue = new Date(`${loan.dueDate}T00:00:00+05:30`);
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
        amount: debitAmount,
        paymentId: payId,
        mode: 'Razorpay AutoPay (Admin Trigger)',
        date: todayIST,
        timestamp: nowStr
      })
    });

    return res.status(200).json({
      success: true,
      paymentId: payId,
      amount: debitAmount,
      emisPaid: newPaid,
      status: patchBody.status
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
};
