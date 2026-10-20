# Stroke — Chrome Extension

The Stroke dashboard packaged as a Manifest V3 Chrome extension. Clicking the toolbar icon opens the dashboard in a tab. All sending, scheduling and follow-ups still run on the Render backend (`render-server/`), so campaigns keep going when the browser is closed.

## Try it locally

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose this `extension/` folder.
3. Pin **Stroke** from the puzzle-piece menu and click it.
4. Click **Sign in with Google**. A tab opens with the normal Google consent screen; when it finishes, that tab closes and the dashboard reloads signed in.

If you are already signed in to the web app at `stroke-25mz.onrender.com` in the same Chrome profile, the extension picks up that session automatically.

After editing any file, click the reload icon on the extension's card in `chrome://extensions`.

## How sign-in works

- The backend's existing `/api/auth/login` → `/api/auth/callback` flow is reused unchanged. The callback sets a `stroke_token` cookie on the API domain.
- `background.js` watches that cookie (`cookies` permission, scoped to the API host) and copies it into `chrome.storage.local`.
- `auth.js` reads the token from storage and `script.js` sends it as `Authorization: Bearer …`, which every backend route already accepts.
- Sign-out clears both the stored token and the cookie.

## Differences from the web frontend (`../index.html`, `../script.js`)

- `config.js` points `API_BASE` at the Render backend. If the backend URL changes, update it there **and** in `manifest.json` → `host_permissions`.
- Extension pages can't run inline event handlers, so buttons rendered from templates use `data-action` / `data-id` / `data-arg` attributes plus one delegated click listener near the top of `script.js`.
- The unused Google Identity Services `<script>` was removed (extensions may not load remote scripts).

## Publishing to the Chrome Web Store

1. Bump `version` in `manifest.json`, then zip the folder contents:
   ```bash
   cd extension && zip -r ../stroke-extension.zip . -x "README.md" -x ".*"
   ```
2. Upload the zip at the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) (one-time US$5 registration).
3. The listing needs a privacy policy URL, screenshots, and a justification for the `cookies` and `storage` permissions and the host permission.
4. **Google OAuth verification** is the long pole. The backend requests `gmail.readonly` (a *restricted* scope), plus `gmail.send`, `spreadsheets` and `documents` (*sensitive* scopes). While the OAuth consent screen is in **Testing** mode only listed test users (max 100) can sign in. Opening it to everyone requires Google's app verification, and restricted Gmail scopes also require an annual third-party security assessment. If `gmail.readonly` can be narrowed (it is only used to detect replies), verification gets much lighter.
