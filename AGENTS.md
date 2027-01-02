# ConsentForm Project Rules

## Account Isolation (Mandatory)
- **ONLY** use `digitalsolutionssne@gmail.com` and GitHub account `digitalsolutionssne-bit` across Google Drive, Google Sheets, Google Apps Script, Google AI Studio, Cloudflare (`2d9de9fac1d4e4336fe1f0a72864e1d5`), GitHub, and GitHub Pages.
- **NEVER** use any credentials, repos, scripts, or resources belonging to `werone.database2@gmail.com`, `werone.database@gmail.com`, or `homebdy.bakes@gmail.com`.
- Git authentication in this repo MUST use the isolated SSH key (`/home/dil/.ssh/id_ed25519_digitalsolutionssne`) via repo-local `core.sshCommand`, never global `~/.git-credentials` or `gh` CLI (`weronedatabase2`).
- **Free tier only** for every hosting/infrastructure service (Cloudflare Workers Free + D1 Free with no credit card, GAS + Sheets + Drive, Google AI Studio, GitHub Pages). Pause and check with the user before enabling anything paid. *(Meta WhatsApp Cloud API Utility template charges are billed directly by Meta; a zero-cost `wa.me` caregiver-initiated mode is also supported.)*

## Two-Environment Workflow (No Local Test Server Stack)
- Do **not** build a local dev simulator or local test server stack for this project.
- **Dev Environment (`digitalsolutionssne@gmail.com` / `digitalsolutionssne-bit`):**
  - GitHub Repo: `https://github.com/digitalsolutionssne-bit/consent-form-dev` (`dev` remote)
  - GitHub Pages (Failover): `https://digitalsolutionssne-bit.github.io/consent-form-dev/`
  - Google AI Studio (Primary): `https://consent-form-dev.ai.studio/` (App UUID: `667e73d9-3930-472d-86a6-a9d4ce718d8e`)
  - Cloudflare Worker (Stable Single-Origin Reverse Proxy + Webhook + FSM): `https://consent-form-dev.digitalsolutionssne.workers.dev`
  - Cloudflare D1 Database: `consent-form-dev-db` (`9fe95ef8-892d-4f25-8c2a-251012a03217`)
  - Drive Root Folder (`ConsentForm_Dev`): `1a7JojleKBSkOo0bwXmpTp5gOWxex5sEp`
  - Apps Script ID: `1EdRo0v1wRbKgTE7IIsiHkZLQDgf7fribO01DsH_ByPDurdZGq9cGgV1U`
  - Apps Script Deployment ID: `AKfycbwdkgLnUfldUX0MG7Ig089-4myFQdTxibVFMhQ2uJsM0yFo_qDxi_6AqsqRQXOim4or`
  - Apps Script Web App URL: `https://script.google.com/macros/s/AKfycbwdkgLnUfldUX0MG7Ig089-4myFQdTxibVFMhQ2uJsM0yFo_qDxi_6AqsqRQXOim4or/exec`
  - Meta Developer App (`ConsentForm Dev`): App ID `2249085359295126`, Business Portfolio `Digital Solutions SNE` (`1710219857442104`), WABA `1768367641285912`, Sandbox Test Number `+15556605529` (`Phone Number ID: 1445449351994477`), Webhook `https://consent-form-dev.digitalsolutionssne.workers.dev/webhook/whatsapp` verified & subscribed to `messages`
  - `backend/config.js` must have `APP_ENV = "Dev"` and `worker/wrangler.toml` must target `consent-form-dev` in the Dev repo.
- **Prod Environment (`digitalsolutionssne@gmail.com` / `digitalsolutionssne-bit`):**
  - GitHub Repo: `https://github.com/digitalsolutionssne-bit/consent-form` (`prod` remote)
  - GitHub Pages (Failover): `https://digitalsolutionssne-bit.github.io/consent-form/`
  - Google AI Studio (Primary): `https://consent-form.ai.studio/` (App UUID: `2e4a4941-0b9f-459e-af34-cdb1a9b4e552`)
  - Cloudflare Worker (Stable Single-Origin Reverse Proxy + Webhook + FSM): `https://consent-form.digitalsolutionssne.workers.dev`
  - Cloudflare D1 Database: `consent-form-prod-db` (`56381c17-06fa-4b51-92bd-691f6f2cdf4b`)
  - Drive Root Folder (`ConsentForm_Prod`): `1bQq5Ae_gzrbUw9PjZHVw7aD3L3139-Nq`
  - Master Google Sheet (Prod): `https://docs.google.com/spreadsheets/d/1x2eMPRYX_SkE4wssSX1CppTXaWH8pYv_Ia04tjOw-k4/edit` (`1x2eMPRYX_SkE4wssSX1CppTXaWH8pYv_Ia04tjOw-k4`)
  - Apps Script ID: `1sFQTtaPs_wa36uykyQst77pYBeooIuan2DOWO_m65n89fYtHiQNZqfM6`
  - Apps Script Deployment ID: `AKfycbzAitmUHJbBWpwwQVlJWZMQS6BUVbiWT7KNEls9ZlKQwcnx5yEcpDT8no3n6zuS7RGQ`
  - Apps Script Web App URL: `https://script.google.com/macros/s/AKfycbzAitmUHJbBWpwwQVlJWZMQS6BUVbiWT7KNEls9ZlKQwcnx5yEcpDT8no3n6zuS7RGQ/exec`
  - Meta Developer App (`ConsentForm Prod`): App ID `1386625046828686`, Business Portfolio `Digital Solutions SNE` (`1710219857442104`), WABA `1809176753474916`, School Phone `+6586458897` (`Phone Number ID: 1535926656272908`, Display Name `Metta School` in review, crest uploaded), Webhook `https://consent-form.digitalsolutionssne.workers.dev/webhook/whatsapp` verified & subscribed to `messages`
  - `backend/config.js` must have `APP_ENV = "Prod"` and `worker/wrangler.toml` must target `consent-form` in the Prod repo.
- After every change: push to Dev, deploy Dev Worker/D1 + Dev GAS + Dev GitHub Pages + Dev AI Studio, run live visible browser tests on **both Desktop (`1280×800`) and Mobile (`390×844`) viewports** against the live Dev URLs so the user can watch, resolve any visual/layout/functional issues observed on either viewport and retest, and **ALWAYS wait for explicit user verification and confirmation before pushing to Prod**.

## Release Changelog & Device-Aware Walkthrough Clips (Mandatory for Every Deployed Update)
- Whenever frontend/user-facing changes are deployed, update `frontend/changelog.json` with a new `latestVersion` and a plain, **non-technical** release entry so every user immediately sees the **"What's New"** modal as soon as their frontend updates.
- For changes that introduce or alter user workflows or interactive features, record short, clear **Desktop (`1280×800`)** and **Mobile (`390×844`)** walkthrough clips (`.mp4` in `frontend/media/changelog/`) and reference both `video.desktop` and `video.mobile` on those changelog items so desktop users automatically see the desktop clip and mobile users automatically see the mobile clip.
- Omit clips for minor visual polish or background fixes that do not require an interactive walkthrough.

## Google AI Studio GitHub Sync (In-Place Pull & Republish)
- **For all future updates:** do **not** delete and recreate the AI Studio app. Open the existing app under `digitalsolutionssne@gmail.com` → **Settings → GitHub → Check sync status → Pull updates from GitHub → Republish** in place.

## Technical Guardrails
- **No Native Browser Popups:** Never call `window.alert()`, `window.confirm()`, or `window.prompt()`; always use styled modals from `frontend/js/ui.js`.
- **Single-Origin Reverse Proxy + Direct Fallback:** Keep all frontend asset paths relative (`./css/...`, `./js/...`, `./backend/config.js`) and use hash routing (`#/...`) so the exact same build works transparently across Cloudflare Worker Reverse Proxy, Google AI Studio, and GitHub Pages.
- **Hot Path Isolation:** Never place synchronous WhatsApp caregiver replies on Google Apps Script / Sheets. All Meta webhooks, HMAC verification, D1 `wamid` deduplication, and 1-question-at-a-time FSM logic live in `worker/src/index.js`; `backend/Code.js` stays pure GAS V8 (`Asia/Singapore`) for HMAC-signed async Sheets mirroring, Google Drive reference PDFs / caregiver uploads / immutable daily JSONL audit logs, and PDF audit exports.
- **No `evaluate_script` in Browser Subagent:** Always verify UI via prompt-free Chrome DevTools MCP tools (`navigate_page`, `take_snapshot`, `click`, `fill`, `take_screenshot`, `list_console_messages`, `list_network_requests`).
