/* ──────────────────────────────────────
   Stroke Configuration
   Set your Google OAuth Client ID here ONCE.
   All visitors will use this automatically.
   ────────────────────────────────────── */
const STROKE_CONFIG = {
  GOOGLE_CLIENT_ID: '1033053197172-7lsup68khpe0kip3aiss8t1k9kgg33jb.apps.googleusercontent.com',
  // Render backend URL — replace with your actual Render deployment URL
  // Leave empty string '' to use same-origin (for local dev or single-host deployments)
  API_BASE: '',

  // "Buy now" checkout. Paste a payment link per plan and billing cycle
  // (e.g. Stripe Payment Links: https://buy.stripe.com/...). Plans with no link
  // fall back to emailing SALES_EMAIL; with neither, checkout shows "opening soon".
  CHECKOUT_LINKS: {
    pro:  { monthly: '', yearly: '' },
    team: { monthly: '', yearly: '' }
  },
  SALES_EMAIL: ''
};
