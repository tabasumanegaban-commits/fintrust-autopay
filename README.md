# FinTrust Razorpay AutoPay Backend v2 (100% Free Vercel)

## Features
- `/api/create-autopay`: Creates unique Razorpay Customer & Mandate Order per user/loan.
- `/api/verify-autopay`: Verifies HMAC-SHA256 signature, saves permanent `token_id` in Firebase.
- `/api/cancel-autopay`: Permanently deletes/revokes the AutoPay token on Razorpay & updates Firebase.
- `/api/cron-autodebit`: Runs daily at 9:00 AM IST via Vercel Cron — auto-debits ONLY on exact `dueDate` AND ONLY if loan status is `Disbursed` (closed loans are never debited).
