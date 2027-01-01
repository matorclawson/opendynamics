# Routes

Every address the app answers, and the code that owns it. `apps/web/test/routes.test.ts` fails when this differs from
the page table in `apps/web/public/shell/routes.js` or the paths `apps/api/src/server.ts` handles.

## Pages

Each is served as `apps/web/public/index.html` by `apps/api/src/server.ts`. Redirects are decided in
`apps/web/public/shell/routes.js`.

| Canonical Path | Redirects From | Frontend View File | Backend Handler / API File |
| --- | --- | --- | --- |
| `/login/callback` |  | `apps/web/public/shell/signin.js` | `apps/api/src/oidc.ts` |
| `/devices` |  | `apps/web/public/shell/devices.js` | `apps/api/src/devices.ts` |
| `/devices/add` |  | `apps/web/public/shell/devices.js` | `apps/api/src/devices.ts` |
| `/login/reset` |  | `apps/web/public/shell/signin.js` | `apps/api/src/recovery.ts` |
| `/activity` | `/`, `/login` | `apps/web/public/pages/activity/page.js` | `apps/api/src/activity.ts` |
| `/inbox` |  | `apps/web/public/pages/inbox/page.js` | `apps/api/src/books.ts` |
| `/inbox/:documentId` |  | `apps/web/public/pages/inbox/page.js` | `apps/api/src/books.ts` |
| `/bank` |  | `apps/web/public/pages/bank/page.js` | `apps/api/src/books.ts` |
| `/bank/import` |  | `apps/web/public/pages/bank/page.js` | `apps/api/src/books.ts` |
| `/reports/expenses` | `/reports` | `apps/web/public/pages/reports/page.js` | `apps/api/src/books.ts` |
| `/reports/trial-balance` |  | `apps/web/public/pages/reports/page.js` | `apps/api/src/books.ts` |
| `/settings/about` | `/settings`, `/settings?tab=about` | `apps/web/public/pages/settings/page.js` | `apps/api/src/server.ts` |
| `/settings/security` | `/settings?tab=security` | `apps/web/public/pages/settings/page.js` | `apps/api/src/passkey.ts` |
| `/settings/updates` | `/settings?tab=updates` | `apps/web/public/pages/settings/page.js` | `apps/api/src/updates.ts`, `apps/api/src/install.ts` |

## API

| Method | Address | Handler | Called from |
| --- | --- | --- | --- |
| GET | `/api/devices` | `apps/api/src/devices.ts` | CLI or owner |
| POST | `/api/devices/pair/start` | `apps/api/src/devices.ts` | CLI or owner |
| POST | `/api/devices/pair/finish` | `apps/api/src/devices.ts` | CLI or owner |
| POST | `/api/devices/approve` | `apps/api/src/devices.ts` | CLI or owner |
| POST | `/api/devices/inspect` | `apps/api/src/devices.ts` | CLI or owner |
| POST | `/api/devices/revoke` | `apps/api/src/devices.ts` | CLI or owner |
| POST | `/api/agent` | `apps/api/src/devices.ts` | CLI or owner |
| POST | `/api/oidc/start` | `apps/api/src/oidc.ts` | Browser |
| POST | `/api/oidc/exchange` | `apps/api/src/oidc.ts` | Browser |
| POST | `/api/oidc/options` | `apps/api/src/oidc.ts` | Browser |
| POST | `/api/oidc/claim` | `apps/api/src/oidc.ts` | Browser |
| POST | `/api/oidc/finalize` | `apps/api/src/oidc.ts` | Browser |
| POST | `/api/auth/offline-options` | `apps/api/src/passkey.ts` | Browser |
| POST | `/api/auth/offline-create` | `apps/api/src/passkey.ts` | Browser |
| POST | `/api/auth/offline-redeem` | `apps/api/src/passkey.ts` | Browser |
| GET | `/health` | `apps/api/src/server.ts` | monitoring |
| GET | `/activity` (not asking for HTML) | `apps/api/src/activity.ts` | `apps/web/public/pages/activity/page.js` |
| GET | `/api/auth` | `apps/api/src/server.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/enroll-options` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/enroll` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/sign-in-options` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/sign-in` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/recover-start` | `apps/api/src/recovery.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/recover-options` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/recover` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/sign-out` | `apps/api/src/passkey.ts` | `apps/web/public/pages/settings/page.js` |
| GET | `/api/auth/passkeys` | `apps/api/src/passkey.ts` | `apps/web/public/pages/settings/page.js` |
| POST | `/api/auth/add-options` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/add` | `apps/api/src/passkey.ts` | `apps/web/public/shell/signin.js` |
| POST | `/api/auth/rename` | `apps/api/src/passkey.ts` | `apps/web/public/pages/settings/page.js` |
| POST | `/api/auth/username` | `apps/api/src/passkey.ts` | `apps/web/public/pages/settings/page.js` |
| POST | `/api/auth/remove` | `apps/api/src/passkey.ts` | `apps/web/public/pages/settings/page.js` |
| POST | `/api/updates/check` | `apps/api/src/updates.ts` | `apps/web/public/pages/settings/page.js` |
| GET | `/api/updates/history` | `apps/api/src/install.ts` | `apps/web/public/pages/settings/page.js` |
| POST | `/api/updates/options` | `apps/api/src/server.ts` | Browser |
| POST | `/api/updates/install` | `apps/api/src/install.ts` | `apps/web/public/pages/settings/page.js` |
| GET | `/api/config` | `apps/api/src/server.ts` | `apps/web/public/app.js` |
| GET | `/api/accounts` | `apps/api/src/books.ts` | `apps/web/public/app.js` |
| GET, POST | `/api/documents` | `apps/api/src/books.ts` | `apps/web/public/app.js` |
| GET | `/api/documents/:id/journal` | `apps/api/src/books.ts` | `apps/web/public/pages/inbox/page.js` |
| GET | `/api/documents/:id/payment-candidates` | `apps/api/src/books.ts` | `apps/web/public/pages/inbox/page.js` |
| POST | `/api/documents/:id/(review\|post\|reverse\|match\|unmatch)` | `apps/api/src/books.ts` | `apps/web/public/pages/inbox/page.js`, `apps/web/public/pages/bank/page.js` (match) |
| POST | `/api/documents/:id/suggest` | `apps/api/src/proposal.ts` | nothing in the app |
| POST | `/api/documents/:id/credit-note` | `apps/api/src/books.ts` | `apps/web/public/pages/inbox/page.js` |
| POST | `/api/documents/:id/credit-note/reverse` | `apps/api/src/books.ts` | `apps/web/public/pages/inbox/page.js` |
| GET | `/api/bank` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| GET | `/api/bank/payable` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| POST | `/api/bank/import` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| POST | `/api/bank/opening-payment` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| POST | `/api/bank/opening-payment/:id/reverse` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| POST | `/api/bank/category` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| POST | `/api/bank/categories` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| GET, POST | `/api/opening-balances` | `apps/api/src/books.ts` | `apps/web/public/pages/reports/page.js` |
| POST | `/api/opening-balances/reverse` | `apps/api/src/books.ts` | `apps/web/public/pages/reports/page.js` |
| GET, POST | `/api/advances` | `apps/api/src/books.ts` | `apps/web/public/pages/bank/page.js` |
| POST | `/api/advances/:id/(apply\|reverse)` | `apps/api/src/books.ts` | `apps/web/public/pages/inbox/page.js` (apply), `apps/web/public/pages/bank/page.js` (reverse) |
| POST | `/api/advance-applications/:id/reverse` | `apps/api/src/books.ts` | `apps/web/public/pages/inbox/page.js` |
| GET | `/api/trial-balance` | `apps/api/src/books.ts` | `apps/web/public/pages/reports/page.js` |
| GET | `/api/reports/expenses` | `apps/api/src/books.ts` | `apps/web/public/pages/reports/page.js` |
| GET | `/api/reports/pack.zip` | `apps/api/src/books.ts` | `apps/web/public/pages/reports/page.js` |
| GET | `/api/reports/ledger.csv` | `apps/api/src/books.ts` | `apps/web/public/pages/reports/page.js` |
| GET | `/documents/:id` (second port: originals) | `apps/api/src/server.ts` | `apps/web/public/pages/inbox/page.js` |

The app's own scripts, styles and fonts are the files listed in `STATIC` in `apps/api/src/server.ts`, served from
`apps/web/public/`.
