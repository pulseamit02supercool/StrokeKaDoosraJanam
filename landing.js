/* ──────────────────────────────────────
   Stroke — landing page, pricing & checkout
   Plan prices live in PLANS below; payment links live in config.js.
   ────────────────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  const $ = id => document.getElementById(id);
  const cfg = (typeof STROKE_CONFIG !== 'undefined') ? STROKE_CONFIG : {};

  const PLANS = {
    pro: {
      name: 'Stroke Pro',
      monthly: 19,
      yearly: 190,
      features: [
        'Unlimited campaigns & recipients',
        'Up to 10 threaded follow-ups',
        'Recipient-timezone scheduling',
        'Stops automatically on reply',
        'Templates, signatures & Sheets backup'
      ]
    },
    team: {
      name: 'Stroke Team',
      monthly: 49,
      yearly: 490,
      features: [
        'Everything in Pro',
        '5 seats included',
        'Shared templates & signatures',
        'Priority support'
      ]
    }
  };

  let cycle = 'monthly';
  let checkoutPlan = 'pro';

  /* ── Sign-in buttons on the landing page reuse the dashboard's Google sign-in ── */
  document.querySelectorAll('[data-signin]').forEach(btn => {
    btn.addEventListener('click', () => $('btn-signin')?.click());
  });

  /* ── Billing cycle (pricing section + checkout share it) ── */
  function setCycle(next) {
    cycle = next;
    document.querySelectorAll('[data-cycle]').forEach(b => {
      b.setAttribute('aria-checked', String(b.dataset.cycle === cycle));
    });
    for (const [key, plan] of Object.entries(PLANS)) {
      const amount = document.querySelector(`[data-price-for="${key}"]`);
      const per = document.querySelector(`[data-per-for="${key}"]`);
      if (amount) amount.textContent = '$' + plan[cycle];
      if (per) per.textContent = cycle === 'monthly' ? '/ month' : '/ year';
    }
    renderCheckout();
  }
  document.querySelectorAll('[data-cycle]').forEach(b => {
    b.addEventListener('click', () => setCycle(b.dataset.cycle));
  });

  /* ── Checkout modal ── */
  const modal = $('checkout-modal');
  const checkoutBtn = $('btn-checkout');
  const note = $('checkout-note');

  function checkoutLink(plan) {
    const links = cfg.CHECKOUT_LINKS || {};
    return (links[plan] && links[plan][cycle]) || '';
  }

  function signedInEmail() {
    const m = document.cookie.match(/(?:^|; )stroke_token=([^;]+)/);
    if (!m) return '';
    try {
      const payload = m[1].split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(payload)).email || '';
    } catch (e) {
      return '';
    }
  }

  function renderCheckout() {
    if (!modal) return;
    const plan = PLANS[checkoutPlan];
    $('checkout-title').textContent = plan.name;
    $('checkout-features').innerHTML = plan.features.map(f => `<li>${f}</li>`).join('');
    $('checkout-total').textContent = '$' + plan[cycle] + (cycle === 'monthly' ? ' / mo' : ' / yr');
    document.querySelectorAll('[data-checkout-plan]').forEach(b => {
      b.setAttribute('aria-checked', String(b.dataset.checkoutPlan === checkoutPlan));
    });

    const hasLink = !!checkoutLink(checkoutPlan);
    const hasEmail = !!cfg.SALES_EMAIL;
    checkoutBtn.disabled = !hasLink && !hasEmail;
    if (hasLink) {
      checkoutBtn.textContent = 'Continue to secure payment';
      note.textContent = "You'll finish payment on our payment provider's secure page.";
    } else if (hasEmail) {
      checkoutBtn.textContent = 'Request this plan';
      note.textContent = `We'll reply from ${cfg.SALES_EMAIL} with a payment link.`;
    } else {
      checkoutBtn.textContent = 'Checkout opening soon';
      note.textContent = "Online payment isn't switched on yet. You can start on the free plan today.";
    }
  }

  function openCheckout(plan) {
    checkoutPlan = PLANS[plan] ? plan : 'pro';
    renderCheckout();
    modal.style.display = 'block';
    document.body.style.overflow = 'hidden';
    checkoutBtn.focus();
  }

  function closeCheckout() {
    modal.style.display = 'none';
    document.body.style.overflow = '';
  }

  document.querySelectorAll('[data-buy]').forEach(btn => {
    btn.addEventListener('click', () => openCheckout(btn.dataset.buy));
  });
  document.querySelectorAll('[data-checkout-plan]').forEach(btn => {
    btn.addEventListener('click', () => { checkoutPlan = btn.dataset.checkoutPlan; renderCheckout(); });
  });
  modal?.querySelector('[data-close-modal]')?.addEventListener('click', closeCheckout);
  modal?.addEventListener('click', e => { if (e.target === modal) closeCheckout(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && modal && modal.style.display === 'block') closeCheckout();
  });

  checkoutBtn?.addEventListener('click', () => {
    const link = checkoutLink(checkoutPlan);
    if (link) {
      const url = new URL(link);
      const email = signedInEmail();
      // Stripe Payment Links accept a prefilled customer email
      if (email && url.hostname.endsWith('stripe.com')) url.searchParams.set('prefilled_email', email);
      window.location.href = url.toString();
      return;
    }
    if (cfg.SALES_EMAIL) {
      const plan = PLANS[checkoutPlan];
      const subject = `Buy ${plan.name} (${cycle})`;
      window.location.href = `mailto:${cfg.SALES_EMAIL}?subject=${encodeURIComponent(subject)}`;
    }
  });

  setCycle('monthly');
});
