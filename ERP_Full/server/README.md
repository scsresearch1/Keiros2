# Keiros ERP Navigation API

Express server that reads Firestore hierarchy and serves map navigation for **API_DEMO**.

## Deploy (Netlify + Render)

See repo root **`Migration_Phase1.txt`** for the full checklist.

Quick map:

| App | Host | Base / root |
|-----|------|-------------|
| ERP web | Netlify | `ERP_Full` |
| API Demo | Netlify (2nd site) | `API_DEMO` |
| Navigation API | Render | `ERP_Full/server` |

## Run

```bash
# from ERP_Full/server (or: npm run api from ERP_Full)
npm install
npm start
```

Uses `DeployCDCI/.env` / `server/.env` for credentials.
On Render, prefer `FIREBASE_SERVICE_ACCOUNT_JSON` (inline JSON) instead of a file path.

Default port: **8787** (Render injects `PORT` automatically).

## Endpoints

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/api/health` | no | Liveness (`dataMode`: firestore \| local-seed) |
| GET | `/api/v1/properties/search?q=` | no | Find a complex by name or address |
| POST | `/api/v1/properties/nearby` | no | Property whose mapped points are within 100 m |
| POST | `/api/v1/visitors` | no | Save visitor id, name, and optional phone |
| POST | `/api/v1/access/open` | no | QR code or property id → short-lived key for that property only |
| GET | `/api/v1/hierarchy` | Bearer API key | Complex / building / floor / unit lists |
| POST | `/api/v1/navigate` | Bearer API key | Outdoor route + indoor path + weather/traffic. `travelMode` is `walk` or `drive`. `accessible` prefers elevators |
| GET | `/api/v1/places` | Bearer API key | Mapped places in this property, with details, photos, and instructions |
| POST | `/api/v1/indoor/route` | Bearer API key | Indoor route between two mapped places. Low confidence asks the visitor to confirm where they are |
| POST | `/api/v1/tours` | Bearer API key | Order a guided tour of the property and return the first indoor leg |
| POST | `/api/v1/tours/:id/event` | Bearer API key | `arrive`, `skip`, or `revisit`. Recalculates the remaining tour |
| POST | `/api/v1/access/validate` | Bearer API key | Tour App property code validation |
| POST | `/api/v1/tracking/dwell` | Bearer API key | Live dwell heartbeats → `dwell_metrics` |

## Local seed fallback

If Firestore returns **Quota exceeded** (or `FIRESTORE_LOCAL_FALLBACK=true`), the API serves data from `src/data/erpData.ts` and keeps writes in memory so Tour App / API_DEMO keep working.

## Auth

1. ERP **API Keys → Issue secret** generates `prefix + random`, shows full key once, stores `keyHash` (SHA-256).
2. Clients send `Authorization: Bearer <full-key>`.
3. Server matches `sha256(key) === keyHash` for Active keys.
4. Legacy Active keys without `keyHash` still accept prefix + ≥8 char suffix (demo only).
5. A property QR does not contain the secret. `POST /api/v1/access/open` finds the API key stored on that property code and returns a scan token. That token can only open the same property.

## Side effects (ERP visibility)

Each authenticated call writes/updates:

- `api_logs` (+ `apiKeyId` in meta)
- `api_usage_stats`
- `api_keys.lastUsed`
- `navigation_sessions` / `journeys` (navigate only)
