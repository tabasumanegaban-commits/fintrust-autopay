# FinTrust Razorpay AutoPay Backend v3 (100% Free Vercel)

## Included API Routes
1. `POST /api/create-autopay` — Creates/reuses Razorpay Customer & Recurring Mandate Order locked to exact Loan ID, Due Date & Repayment Amount.
2. `POST /api/verify-autopay` — Verifies HMAC-SHA256 signature, saves permanent `token_id`, `dueDate` & `repaymentAmount` in Firebase.
3. `POST /api/cancel-autopay` — Permanently revokes AutoPay token on Razorpay & updates Firebase.
4. `POST /api/trigger-autodebit` — Admin 1-Click Manual Auto-Debit for any Disbursed Loan ID.
5. `POST /api/webhook` — Official Razorpay Webhook (`payment.captured`, `payment.failed` bounce + auto-retry, `token.cancelled`).
6. `GET /api/cron-autodebit` — Daily 9:00 AM IST Cron: 24-Hr Pre-Debit Alerts + Exact Due-Date Auto-Debit + Bounce Auto-Retry + Daily Auto Late-Fee.
7. `POST /api/otp` — 6-digit OTP generation & verification (5-min expiry).

## Vercel Environment Variables
Add these in **Vercel Project → Settings → Environment Variables**:
- `RAZORPAY_KEY_ID` = `rzp_live_...`
- `RAZORPAY_KEY_SECRET` = `your_secret`
- `RAZORPAY_WEBHOOK_SECRET` = `your_webhook_secret` (Optional, set same secret in Razorpay Dashboard → Webhooks)
- `FIREBASE_DB_URL` = `https://loann-6d0f4-default-rtdb.firebaseio.com`

## Razorpay Webhook Setup
In Razorpay Dashboard → **Account & Settings → Webhooks → Add New Webhook**:
- **Webhook URL:** `https://YOUR-VERCEL-DOMAIN.vercel.app/api/webhook`
- **Active Events:** `payment.captured`, `payment.failed`, `token.cancelled`
