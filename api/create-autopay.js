export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      return res.status(500).json({ error: "Razorpay API keys missing in Vercel env" });
    }

    const {
      loanKey,
      applicationId,
      name,
      email,
      contact,
      method = "upi",
      dueDate,
      repaymentAmount
    } = req.body || {};

    if (!loanKey || !dueDate || !repaymentAmount || Number(repaymentAmount) <= 0) {
      return res.status(400).json({ error: "loanKey, dueDate, and valid repaymentAmount are required" });
    }

    const authHeader = "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const amtPaise = Math.round(Number(repaymentAmount) * 100);

    // 1. Create or reuse Razorpay Customer
    const custResp = await fetch("https://api.razorpay.com/v1/customers", {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name || "FinTrust Customer",
        email: email || "customer@fintrustindia.in",
        contact: String(contact || "").replace(/[^0-9]/g, "").slice(-10),
        fail_existing: 0
      })
    });
    const customer = await custResp.json();
    if (!custResp.ok || !customer.id) {
      return res.status(400).json({ error: customer?.error?.description || "Customer creation failed" });
    }

    // Due date theke +30 din buffer rekhe mandate expiry set kora hocche
    const dueTs = Math.floor(new Date(`${dueDate}T23:59:59+05:30`).getTime() / 1000);
    const expireAt = Math.max(dueTs + 30 * 86400, Math.floor(Date.now() / 1000) + 90 * 86400);

    // 2. Create AutoPay Token Registration Order
    const tokenPayload = {
      max_amount: amtPaise,
      expire_at: expireAt
    };
    if (method === "upi") {
      tokenPayload.frequency = "as_presented";
    }

    const orderResp = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: 0, // Mandate auth (₹0 / ₹1 auto-handled by Razorpay)
        currency: "INR",
        method: method === "emandate" ? "emandate" : "upi",
        customer_id: customer.id,
        receipt: `AP_${applicationId || loanKey}`.slice(0, 40),
        token: tokenPayload,
        notes: {
          loanKey: String(loanKey),
          applicationId: String(applicationId || ""),
          dueDate: String(dueDate),
          repaymentAmount: String(repaymentAmount)
        }
      })
    });

    const order = await orderResp.json();
    if (!orderResp.ok || !order.id) {
      return res.status(400).json({ error: order?.error?.description || "AutoPay order creation failed" });
    }

    return res.status(200).json({
      success: true,
      key_id: keyId,
      order_id: order.id,
      customer_id: customer.id,
      dueDate,
      repaymentAmount: Number(repaymentAmount)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}