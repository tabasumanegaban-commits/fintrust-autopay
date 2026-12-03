const FIREBASE_DB_URL = "https://loann-6d0f4-default-rtdb.firebaseio.com";

function getTodayIST() {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(0, 10); // YYYY-MM-DD
}

function computeInstallmentAmount(loan) {
  const P = Number(loan.amount || 0);
  const tVal = Number(loan.tenureValue || loan.tenure || 12);
  const unit = loan.tenureUnit || "Months";
  const annualRate = Number(loan.interestRate ?? 12);
  const lateFee = Number(loan.lateFee || 0);

  let installment = 0;
  let totalInstallments = 1;

  if (unit === "Days") {
    totalInstallments = 1;
    const interest = (P * annualRate * tVal) / (365 * 100);
    installment = Math.round(P + interest);
  } else {
    totalInstallments = tVal;
    if (annualRate === 0) {
      installment = Math.round(P / tVal);
    } else {
      const r = annualRate / 12 / 100;
      installment = Math.round((P * r * Math.pow(1 + r, tVal)) / (Math.pow(1 + r, tVal) - 1));
    }
  }
  return {
    debitAmount: installment + lateFee,
    totalInstallments
  };
}

export default async function handler(req, res) {
  try {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      return res.status(500).json({ error: "Razorpay keys missing" });
    }

    const authHeader = "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const todayIST = getTodayIST();

    // 1. Fetch all loan applications from Firebase
    const fbResp = await fetch(`${FIREBASE_DB_URL}/loan_applications.json`);
    const loansObj = (await fbResp.json()) || {};

    const results = [];

    for (const [loanKey, loan] of Object.entries(loansObj)) {
      if (!loan || loan.status !== "Disbursed") continue;
      if (!loan.autopayCompleted || !loan.autopayRazorpayTokenId || !loan.autopayRazorpayCustomerId) continue;

      // Exact Admin Due Date match check
      const scheduledDate = String(loan.dueDate || loan.autopayScheduledDate || "").trim();
      if (scheduledDate !== todayIST) continue;

      // Duplicate debit protection (ajke already debit hoye thakle skip)
      if (loan.lastAutoDebitDate === todayIST) continue;

      const calc = computeInstallmentAmount(loan);
      const debitAmount = Number(loan.autopayScheduledAmount || calc.debitAmount || 0);
      if (debitAmount <= 0) continue;

      const amtPaise = Math.round(debitAmount * 100);

      // 2. Create Order for Auto-Debit
      const orderResp = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: { Authorization: authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: amtPaise,
          currency: "INR",
          payment_capture: 1,
          receipt: `AD_${loan.applicationId || loanKey}`.slice(0, 40),
          notes: { loanKey, applicationId: loan.applicationId || "", dueDate: scheduledDate }
        })
      });
      const order = await orderResp.json();
      if (!orderResp.ok || !order.id) {
        results.push({ loanKey, status: "ORDER_FAILED", error: order?.error?.description });
        continue;
      }

      // 3. Trigger Recurring Auto-Debit on Customer Bank
      const payResp = await fetch("https://api.razorpay.com/v1/payments/create/recurring", {
        method: "POST",
        headers: { Authorization: authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          email: loan.email || "customer@fintrustindia.in",
          contact: String(loan.phone || "").replace(/[^0-9]/g, "").slice(-10),
          amount: amtPaise,
          currency: "INR",
          order_id: order.id,
          customer_id: loan.autopayRazorpayCustomerId,
          token: loan.autopayRazorpayTokenId,
          recurring: "1",
          description: `FinTrust AutoPay EMI (${loan.applicationId || loanKey})`,
          notes: { loanKey, dueDate: scheduledDate }
        })
      });

      const payData = await payResp.json();
      if (!payResp.ok || !payData.razorpay_payment_id) {
        results.push({ loanKey, status: "DEBIT_FAILED", error: payData?.error?.description || "Debit failed" });
        continue;
      }

      // 4. Update Firebase Loan Record
      const newPaid = Number(loan.emisPaid || 0) + 1;
      const isClosed = newPaid >= calc.totalInstallments;
      const updateBody = {
        emisPaid: newPaid,
        status: isClosed ? "Closed" : "Disbursed",
        lateFee: 0,
        lastAutoDebitDate: todayIST,
        lastAutoDebitPaymentId: payData.razorpay_payment_id,
        lastPaymentMode: "Razorpay AutoPay (Auto-Debit)",
        lastPaymentInfo: `Auto-Debited ₹${debitAmount.toLocaleString("en-IN")} on ${todayIST} [${payData.razorpay_payment_id}]`
      };

      // Monthly EMI hole next month-er dueDate auto-shift kore debe
      if (!isClosed && (loan.tenureUnit || "Months") === "Months") {
        const nextDue = new Date(`${scheduledDate}T00:00:00+05:30`);
        nextDue.setMonth(nextDue.getMonth() + 1);
        updateBody.dueDate = nextDue.toISOString().slice(0, 10);
        updateBody.autopayScheduledDate = updateBody.dueDate;
      }

      await fetch(`${FIREBASE_DB_URL}/loan_applications/${loanKey}.json`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updateBody)
      });

      results.push({ loanKey, status: "DEBITED", amount: debitAmount, paymentId: payData.razorpay_payment_id });
    }

    return res.status(200).json({ dateIST: todayIST, processed: results.length, results });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}