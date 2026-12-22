/* ──────────────────────────────────────
   Stroke — sign-in buttons and dashboard pages
   ────────────────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  /* Every sign-in button on the landing page uses the dashboard's Google sign-in */
  document.querySelectorAll('[data-signin]').forEach(btn => {
    btn.addEventListener('click', () => document.getElementById('btn-signin').click());
  });

  /* The address hash picks the dashboard page, so reload and Back work */
  const views = { campaigns: 'campaigns-view', 'html-mail-merge': 'html-merge-view' };
  const links = [...document.querySelectorAll('.dash-nav [data-page]')];

  function showPage() {
    const hash = location.hash.slice(1);
    const page = links.some(l => l.dataset.page === hash) ? hash : 'campaigns';

    for (const id of [...Object.values(views), 'coming-soon-view']) {
      document.getElementById(id).hidden = id !== (views[page] || 'coming-soon-view');
    }
    links.forEach(l => {
      if (l.dataset.page === page) l.setAttribute('aria-current', 'page');
      else l.removeAttribute('aria-current');
    });
  }

  window.addEventListener('hashchange', showPage);
  showPage();
});
