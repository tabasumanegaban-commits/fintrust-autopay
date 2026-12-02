# FinTrust Razorpay AutoPay Backend (100% Free Vercel)

## Step-by-Step Deployment (No Card Needed)
1. Unzip this folder and upload all files to a new **GitHub repository**.
2. Go to [vercel.com](https://vercel.com), sign in with GitHub, and click **Add New → Project**.
3. Import your repository.
4. Before clicking Deploy, expand **Environment Variables** and add:
   - `RAZORPAY_KEY_ID` = `rzp_test_...` (or `rzp_live_...`)
   - `RAZORPAY_KEY_SECRET` = `your_razorpay_key_secret`
   - `FIREBASE_DB_URL` = `https://loann-6d0f4-default-rtdb.firebaseio.com`
5. Click **Deploy**.
6. Copy your live Vercel URL (e.g., `https://fintrust-autopay.vercel.app`).
7. Open **Admin Panel → Show More Options → Razorpay API & Link**, paste your Vercel URL in **AutoPay Backend URL (Vercel)**, and click **Save**.
