/* ──────────────────────────────────────
   StrokeAuth — session handling for extension pages.
   The backend's OAuth callback sets a `stroke_token` cookie on the API domain;
   background.js copies it into chrome.storage.local, which is the source of truth here.
   ────────────────────────────────────── */
const StrokeAuth = (() => {
  const TOKEN_KEY = 'strokeToken';
  let token = null;

  function decode(t) {
    try {
      const payload = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(payload));
    } catch (e) {
      return null;
    }
  }

  function isValid(t) {
    const payload = t && decode(t);
    return !!payload && (!payload.exp || payload.exp * 1000 > Date.now());
  }

  const ready = (async () => {
    const stored = (await chrome.storage.local.get(TOKEN_KEY))[TOKEN_KEY];
    if (isValid(stored)) {
      token = stored;
      return;
    }

    // Reuse an existing web-app session on the API domain, if there is one
    const cookie = await chrome.cookies.get({ url: STROKE_CONFIG.API_BASE, name: 'stroke_token' });
    if (cookie && isValid(cookie.value)) {
      token = cookie.value;
      await chrome.storage.local.set({ [TOKEN_KEY]: token });
    } else if (stored) {
      await chrome.storage.local.remove(TOKEN_KEY);
    }
  })();

  // Reload when another context signs in or out
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[TOKEN_KEY]) return;
    if ((changes[TOKEN_KEY].newValue || null) !== token) location.reload();
  });

  return {
    ready,
    getToken: () => token,
    getUser: () => (token ? decode(token) : null),

    async signIn() {
      const res = await chrome.runtime.sendMessage({ type: 'stroke:signIn' });
      if (!res || !res.ok) throw new Error((res && res.error) || 'No response from extension');
    },

    async signOut() {
      token = null;
      await chrome.storage.local.remove(TOKEN_KEY);
      // Without this, `ready` would pick the old cookie back up on reload
      await chrome.cookies.remove({ url: STROKE_CONFIG.API_BASE, name: 'stroke_token' });
    }
  };
})();
