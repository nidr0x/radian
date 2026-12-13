# Architecture Boundaries and Compatibility Shims

Radian runs as a Cloudflare Pages PWA backed by Pages Functions, D1, R2, and a separate Jobs Worker (`workers/radian-jobs.ts`). Several compatibility layers remain in the repository alongside the active v2 API.

## Active v2 API Surface

- **Account & auth**: `/api/register/*`, `/api/login/*`, `/api/logout*`, `/api/reauth/*`, `/api/account/*`, `/api/device-link/*`
- **Normalized training data**: `/api/data`, `/api/data/rev`, `/api/data/changes`, `/api/data/snapshot`
- **Encrypted pairing & media**: `/api/pair/v2`, `/api/pair/v2/media`, `/api/media/*`
- **Coach, push, MCP & admin**: `/api/coach/*`, `/api/push/*`, `/api/mcp*`, `/api/admin/*`, `/api/health`, `/api/config`

## Intentional Compatibility Shims

- **`functions/api/auth/*`**: Underlying WebAuthn and session handlers invoked by `/api/login/*` and `/api/register/*` through `functions/lib/radian-api/compat.ts`. These are active implementation targets, not unused routes.
- **`functions/api/sync.ts` and `src/lib/sync.ts`**: Legacy sync-key endpoint (`Deprecation: true`) and client helper used only when importing legacy sync keys or upgrading older backups via `frontend/src/lib/pairing-v2-sync.js`. Safe to remove once legacy sync-key import is retired.
- **`src/lib/radian-conversion.js` and `src/data/initialPlan.ts`**: Required by `frontend/src/lib/state-store-idb.js`, `frontend/src/lib/pairing-v2-sync.js`, and `scripts/migrate-radian-to-opengym.mjs` to convert legacy Radian state into the normalized schema.
- **Upstream mobile branches in `frontend/`**: `frontend/vite.config.js` aliases `@capacitor/*` and `coach-local.js` to `pwa-unavailable.js` so web builds exclude native code while keeping upstream OpenGym views (`MobileOnboarding.jsx`, `PermissionSteps.jsx`, `WatchSettings.jsx`) intact. `ServerSync.jsx` and `CoachSetup.jsx` also import `ConnectSheet` / `CfAccessSheet` from `MobileOnboarding.jsx`.
