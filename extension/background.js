importScripts('config.js');

const APP_URL = chrome.runtime.getURL('app.html');
const API_HOST = new URL(STROKE_CONFIG.API_BASE).hostname;

async function openApp() {
  const [existing] = await chrome.runtime.getContexts({
    contextTypes: ['TAB'],
    documentUrls: [APP_URL]
  });

  if (existing) {
    await chrome.tabs.update(existing.tabId, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: APP_URL });
  }
}

chrome.action.onClicked.addListener(() => {
  openApp();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'stroke:signIn') return;

  chrome.tabs.create({ url: STROKE_CONFIG.API_BASE + '/api/auth/login' })
    .then(tab => chrome.storage.session.set({ loginTabId: tab.id }))
    .then(() => sendResponse({ ok: true }))
    .catch(err => sendResponse({ ok: false, error: err.message }));

  return true; // keep the channel open for the async response
});

// The backend's OAuth callback sets `stroke_token` on the API domain.
// Capture it, close the login tab, and bring the app back to the front.
chrome.cookies.onChanged.addListener(async ({ removed, cookie }) => {
  if (removed || cookie.name !== 'stroke_token') return;
  if (cookie.domain.replace(/^\./, '') !== API_HOST) return;

  await chrome.storage.local.set({ strokeToken: cookie.value });

  const { loginTabId } = await chrome.storage.session.get('loginTabId');
  if (loginTabId !== undefined) {
    await chrome.storage.session.remove('loginTabId');
    chrome.tabs.remove(loginTabId).catch(() => {});
  }

  openApp();
});
