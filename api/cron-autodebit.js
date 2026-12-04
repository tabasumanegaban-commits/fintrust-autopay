// Vercel Cron Job: GET /api/cron-autodebit (Runs daily at 9:00 AM IST)
// 1) 24-Hour RBI Pre-Debit Alerts for tomorrow's due dates
// 2) Exact Due-Date Auto-Debit + Bounce Auto-Retry (strictly per Loan ID & Disbursed only)
// 3) Daily Automated Late-Fee accrual for overdue loans

function computeInstallment(loan) {
  const P = Number(loan.amount) || 0;
  const tVal = Number(loan.tenureValue || loan.tenure || 12);
  const unit = loan.tenureUnit || 'Months';
  const annualRate = Number(loan.interestRate ?? 12);
  const totalInstallments = unit === 'Days' ? 1 : tVal;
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

function getDateISTOffset(offsetDays = 0) {
  const istMs = Date.now() + (5.5 * 60 * 60 * 1000) + (offsetDays * 86400 * 1000);
  return new Date(istMs).toISOString().slice(0, 10);
}

function addDaysToStr(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00+05:30`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const firebaseDbUrl = (process.env.FIREBASE_DB_URL || 'https://loann-6d0f4-default-rtdb.firebaseio.com').replace(/\/+$/, '');

  if (!keyId || !keySecret) {
    return res.status(500).json({ error: 'Razorpay credentials missing in Vercel.' });
  }

  const todayIST = getDateISTOffset(0);
  const tomorrowIST = getDateISTOffset(1);
  const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');

  const summary = {
    dateIST: todayIST,
    preDebitAlerts: [],
    debited: [],
    bounced: [],
    lateFeesApplied: []
  };

  try {
    const [loansRes, apCfgRes, lfCfgRes] = await Promise.all([
      fetch(`${firebaseDbUrl}/loan_applications.json`),
      fetch(`${firebaseDbUrl}/admin_config/autopaySettings.json`),
      fetch(`${firebaseDbUrl}/admin_config/autoLateFeeRule.json`)
    ]);
    const loansObj = (await loansRes.json()) || {};
    const apCfg = (await apCfgRes.json()) || {};
    const lfCfg = (await lfCfgRes.json()) || {};

    const bounceChargePerFail = Number(apCfg.bounceCharge ?? 250);
    const retryDays = Number(apCfg.retryDays ?? 2);
    const maxRetries = Number(apCfg.maxRetries ?? 2);

    const lateFeeEnabled = Boolean(lfCfg.enabled);
    const dailyLateFee = Number(lfCfg.dailyFee || 0);
    const graceDays = Number(lfCfg.graceDays || 0);

    for (const [loanKey, loan] of Object.entries(loansObj)) {
      if (!loan || loan.status !== 'Disbursed') continue;

      const calc = computeInstallment(loan);
      const dueStr = String(loan.dueDate || loan.autopayScheduledDate || '').trim();
      const totalDueAmt = calc.installment + Number(loan.lateFee || 0) + Number(loan.autopayBounceCharge || 0);

      // -----------------------------------------------------------
      // 1. 24-HOUR RBI PRE-DEBIT ALERT (Due Tomorrow)
      // -----------------------------------------------------------
      if (
        loan.autopayCompleted &&
        loan.autopayStatus !== 'Cancelled' &&
        dueStr === tomorrowIST &&
        loan.lastPreDebitNoticeDate !== todayIST
      ) {
        await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            lastPreDebitNoticeDate: todayIST,
            preDebitAlertText: `24-Hour AutoPay Alert: ₹${totalDueAmt.toLocaleString('en-IN')} will be auto-debited tomorrow (${tomorrowIST}) for Loan ${loan.applicationId || loanKey}. Please keep sufficient balance.`
          })
        });
        summary.preDebitAlerts.push({ loanKey, applicationId: loan.applicationId, amount: totalDueAmt, dueDate: tomorrowIST });
      }

      // -----------------------------------------------------------
      // 2. EXACT DUE-DATE AUTO-DEBIT OR BOUNCE RETRY
      // -----------------------------------------------------------
      const isDueToday = dueStr === todayIST;
      const isRetryToday = String(loan.autopayRetryDate || '').trim() === todayIST;

      if (
        (isDueToday || isRetryToday) &&
        loan.autopayCompleted &&
        loan.autopayStatus !== 'Cancelled' &&
        loan.autopayRazorpayCustomerId &&
        loan.autopayRazorpayTokenId &&
        loan.lastAutoDebitDate !== todayIST &&
        totalDueAmt > 0
      ) {
        try {
          const ordRes = await fetch('https://api.razorpay.com/v1/orders', {
            method: 'POST',
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              amount: Math.round(totalDueAmt * 100),
              currency: 'INR',
              payment_capture: 1,
              receipt: `AD_${String(loan.applicationId || loanKey).slice(0, 18)}_${todayIST.replace(/-/g, '')}`,
              notes: { loan_key: String(loanKey), loan_id: String(loan.applicationId || ''), due_date: dueStr }
            })
          });
          const ordData = await ordRes.json();

          if (!ordRes.ok || !ordData.id) {
            throw new Error(ordData?.error?.description || 'Order creation failed');
          }

          const recRes = await fetch('https://api.razorpay.com/v1/payments/create/recurring', {
            method: 'POST',
            headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: loan.email || 'customer@fintrustindia.in',
              contact: String(loan.phone || '').replace(/[^0-9]/g, '').slice(-10) || '9999999999',
              amount: Math.round(totalDueAmt * 100),
              currency: 'INR',
              order_id: ordData.id,
              customer_id: loan.autopayRazorpayCustomerId,
              token: loan.autopayRazorpayTokenId,
              recurring: '1',
              description: `AutoPay EMI for Loan ${loan.applicationId || loanKey} (${dueStr})`,
              notes: { loan_key: String(loanKey), loan_id: String(loan.applicationId || '') }
            })
          });
          const recData = await recRes.json();
          const payId = recData.razorpay_payment_id || recData.id || '';

          if (recRes.ok && payId) {
            const newPaid = Number(loan.emisPaid || 0) + 1;
            const isClosed = newPaid >= calc.totalInstallments;
            const patchBody = {
              emisPaid: newPaid,
              status: isClosed ? 'Closed' : 'Disbursed',
              lateFee: 0,
              autopayBounceCharge: 0,
              autopayRetryDate: '',
              preDebitAlertText: '',
              lastAutoDebitDate: todayIST,
              lastAutoDebitPaymentId: payId,
              lastAutoDebitStatus: 'SUCCESS',
              lastPaymentMode: 'Razorpay AutoPay (Auto-Debit)',
              lastPaymentInfo: `Auto-Debited ₹${totalDueAmt.toLocaleString('en-IN')} on ${todayIST} [${payId}]`,
              adminNote: `AutoPay auto-debit succeeded on ${nowStr} (${payId}).`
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
                amount: totalDueAmt,
                paymentId: payId,
                mode: 'Razorpay AutoPay (Auto-Debit)',
                date: todayIST,
                timestamp: nowStr
              })
            });

            summary.debited.push({ loanKey, applicationId: loan.applicationId, amount: totalDueAmt, paymentId: payId });
          } else {
            throw new Error(recData?.error?.description || 'Bank declined auto-debit');
          }
        } catch (debitErr) {
          // Handle Auto-Debit Bounce + Auto-Retry
          const newBounceCount = Number(loan.autopayBounceCount || 0) + 1;
          const newBounceCharge = Number(loan.autopayBounceCharge || 0) + bounceChargePerFail;
          const nextRetry = newBounceCount <= maxRetries ? addDaysToStr(todayIST, retryDays) : '';
          await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              autopayBounceCount: newBounceCount,
              autopayBounceCharge: newBounceCharge,
              autopayLastBounceReason: debitErr.message,
              autopayLastBounceDate: todayIST,
              autopayRetryDate: nextRetry,
              lastAutoDebitDate: todayIST,
              lastAutoDebitStatus: 'BOUNCED',
              adminNote: `AutoPay BOUNCED on ${todayIST}: ${debitErr.message}. Bounce fee +₹${bounceChargePerFail}.${nextRetry ? ' Auto-retry on ' + nextRetry : ''}`
            })
          });
          summary.bounced.push({ loanKey, applicationId: loan.applicationId, reason: debitErr.message, nextRetry });
        }
      }

      // -----------------------------------------------------------
      // 3. DAILY AUTO LATE-FEE FOR OVERDUE LOANS
      // -----------------------------------------------------------
      if (lateFeeEnabled && dailyLateFee > 0 && dueStr && loan.lastAutoLateFeeDate !== todayIST) {
        const diffDays = Math.floor((new Date(`${todayIST}T00:00:00+05:30`) - new Date(`${dueStr}T00:00:00+05:30`)) / 86400000);
        if (diffDays > graceDays) {
          const newLateFee = Number(loan.lateFee || 0) + dailyLateFee;
          await fetch(`${firebaseDbUrl}/loan_applications/${encodeURIComponent(loanKey)}.json`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              lateFee: newLateFee,
              lastAutoLateFeeDate: todayIST
            })
          });
          summary.lateFeesApplied.push({ loanKey, applicationId: loan.applicationId, added: dailyLateFee, totalLateFee: newLateFee });
        }
      }
    }

    return res.status(200).json({ success: true, summary });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Cron Error' });
  }
};
