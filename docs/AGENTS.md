# Documentation

`docs/backend/` and `docs/frontend/` are for people; `docs/ai/skills/` is what agents building ODAC apps read, and it goes stale silently.

- **When:** Any change to public behavior: a new option or API, a changed default, a changed error or failure mode, or a removed feature. Internal refactors and bug fixes that keep the documented behavior do not need it.
- **What:** Update the matching skill file (rules, reference pattern, best practice) together with the human docs. Update `docs/ai/skills/SKILL.md` and `docs/ai/README.md` when a skill's scope changes. When the change makes an old pattern wrong (e.g. a hand-written limiter), say so explicitly in the skill.
- **AI Skill Front Matter:** Every file under `docs/ai/skills/**/*.md` must start with YAML front matter containing `name`, `description`, and `metadata.tags`; values must be specific to that document's topic (never copied from generic examples).
- **Template Syntax Documentation:** `{{ }}` and `<odac var>` are equal-status syntaxes, NOT legacy vs modern. `{{ }}` is preferred inside HTML attributes and inline text; `<odac var>` is preferred for standalone block output. Never label `{{ }}` as "legacy" or "backward compatibility" in docs.
- **Keep this file out of `docs/ai/`:** `npx odac skills` copies that directory into users' projects.

## Source to skill map

| Source | Skill file(s) |
|--------|---------------|
| `src/Route.js`, `src/Route/Middleware.js`, `src/Route/RateLimit.js`, `src/Route/Internal.js` | `backend/routing.md` (+ `backend/authentication.md` for auth routes) |
| `src/Route/Cron.js` | `backend/cron.md` |
| `src/Auth.js`, `src/Token.js` | `backend/authentication.md` |
| `src/Request.js` | `backend/request_response.md`, `backend/utilities.md` |
| `src/Database.js`, `src/Database/*` | `backend/database.md`, `backend/migrations.md` |
| `src/Ipc.js` | `backend/ipc.md` |
| `src/Storage.js` | `backend/storage.md` |
| `src/Stream.js` | `backend/streaming.md` |
| `src/WebSocket.js` | `backend/routing.md`, `backend/controllers.md`, `frontend/realtime.md` |
| `src/View.js`, `src/View/*` | `backend/views.md`, `backend/forms.md`, `backend/image-processing.md` |
| `src/Validator.js` | `backend/validation.md`, `backend/forms.md` |
| `src/Config.js`, `src/Env.js` | `backend/config.md` |
| `src/Mail.js` | `backend/mail.md` |
| `src/Lang.js`, `src/Lang/*`, `src/Cli/Lang.js` | `backend/translations.md`, `frontend/translations.md` |
| `src/Var.js` | `backend/odac-var.md` |
| `src/Server.js`, `src/Odac.js` | `backend/structure.md`, `backend/streaming.md` (timers) |
| `client/odac.js` | `frontend/*.md` |
| `src/Dev/*`, `client/odac.dev.js` | `backend/structure.md` |
| `bin/`, `src/Cli/*` | `frontend/scripts.md`, `backend/migrations.md` |
