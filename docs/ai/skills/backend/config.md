---
name: backend-configuration-skill
description: ODAC configuration standards for odac.json usage, environment variable mapping, and secure runtime settings.
metadata:
  tags: backend, configuration, odac-json, environment, secrets, settings
---

# Backend Configuration Skill

Managing application settings using `odac.json` and environment variables.

## Architectural Approach
ODAC uses `odac.json` for structure and `.env` for secrets. Values can be accessed via `Odac.Config` or the `Odac.env()` helper.

## Core Rules
1.  **Direct Access**: Use `Odac.Config.key` for settings in `odac.json`.
2.  **Environment Variables**: Use `${VAR_NAME}` in `odac.json` to map to `.env` values.
3.  **Encapsulation**: Never hardcode credentials. Always use `.env`.
4.  **Encryption key**: set `"encrypt": {"key": "${APP_KEY}"}` (long random secret in `.env`). It keys `Odac.Var().encrypt()` (required in production) and lazy component tokens (otherwise generated per server in `storage/.key`; multi-server apps must set it).
5.  **Feature Sections**: Feature settings are documented in their own skill; e.g. `lang` (`default`, `supported`, `collect`, `keep`, `highlightMissing`) in `backend/translations.md`.

## Reference Patterns
### 1. Accessing Config
```javascript
// From odac.json: { "app": { "name": "My App" } }
const appName = Odac.Config.app.name;

// From .env: API_KEY=secret
const apiKey = Odac.env('API_KEY');
```

### 2. odac.json Structure
```json
{
  "database": {
    "type": "mysql",
    "host": "${DB_HOST}",
    "password": "${DB_PASSWORD}"
  }
}
```
Leave `debug` out: it is on by default and off under `odac start`. A committed `"debug": true` also applies in production (verbose logs, live reload stream, no production caching).

### 3. Multiple Databases
```json
{
  "database": {
    "default": {
      "type": "mysql",
      "database": "main_app"
    },
    "analytics": {
      "type": "postgres",
      "host": "analytics.local",
      "database": "events"
    }
  }
}
```

Access via: `Odac.DB.analytics.tableName`

### 4. Default Response Headers
`headers` holds headers sent with every response (`X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`). Set one to `false` to drop it; `Odac.Request.header(name, null)` removes it for a single response.
```json
{
  "headers": {"X-Frame-Options": "DENY"}
}
```
