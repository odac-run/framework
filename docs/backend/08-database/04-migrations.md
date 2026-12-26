# Schema-First Migrations

ODAC uses a **declarative, schema-first** approach to database migrations. Instead of writing sequential migration files, you define the **desired final state** of each table in a schema file. The engine automatically diffs the schema against your database and applies the necessary changes.

> **AI Agent Friendly:** A single schema file per table = instant understanding of the final database state. No need to scan hundreds of migration files.

---

## Quick Start

### 1. Define Your Schema

Create a file in the `schema/` directory for each table:

```javascript
// schema/users.js
'use strict'

module.exports = {
  columns: {
    id:         {type: 'increments'},
    name:       {type: 'string', length: 255, nullable: false},
    email:      {type: 'string', length: 255, nullable: false},
    role:       {type: 'enum', values: ['admin', 'user'], default: 'user'},
    is_active:  {type: 'boolean', default: true},
    timestamps: {type: 'timestamps'}
  },

  indexes: [
    {columns: ['email'], unique: true},
    {columns: ['role', 'is_active']}
  ]
}
```

### 2. Start Your App

Migrations run **automatically** when the application starts. No manual commands needed:

```bash
npx odac dev    # Development
npx odac start  # Production
```

On startup, the engine detects `schema/users.js`, creates the table, and applies indexes — all before the server accepts traffic.

> **Zero-Config:** Just define the schema file and deploy. The framework handles the rest.

You can also run migrations manually via CLI for inspection or rollback:

### 3. Modify Your Schema

Simply edit the schema file. Add a column, remove a column, add an index — the engine handles the rest:

```javascript
// schema/users.js — added 'bio' column, removed 'is_active'
module.exports = {
  columns: {
    id:         {type: 'increments'},
    name:       {type: 'string', length: 255, nullable: false},
    email:      {type: 'string', length: 255, nullable: false},
    role:       {type: 'enum', values: ['admin', 'user'], default: 'user'},
    bio:        {type: 'text', nullable: true},
    timestamps: {type: 'timestamps'}
  },

  indexes: [
    {columns: ['email'], unique: true}
  ]
}
```

```bash
npx odac migrate
```

```
  [default]
    + ADD COLUMN users.bio
    - DROP COLUMN users.is_active
    - DROP INDEX users (role, is_active)

✅ 3 operation(s) completed.
```

### Indexes and Constraints Created Outside the Schema

The engine only drops what it created. An undeclared index, unique constraint or foreign key is dropped only when it carries the name ODAC gives it (`<table>_<columns>_index`, `<table>_<columns>_unique`, `<table>_<column>_foreign`). Anything else was created out of band (a migration file, raw SQL, a table that predates `schema/`) and is left alone: for example a PostgreSQL `UNIQUE` constraint named `users_email_key`, or an expression or partial index such as `CREATE INDEX ... ON posts ((meta->>'slug')) WHERE published`. To hand such an object to the schema, declare it under `indexes` (or `references` for a foreign key): it is matched by its columns and uniqueness, not by its name, so no second index is created. Expression, partial and covering (`INCLUDE`) indexes cannot be declared, so they never stand in for a declared index: declaring `['a', 'b']` next to an index `ON t (a) INCLUDE (b)` creates a real `(a, b)` index.

A restart with an unchanged schema issues no DDL. `specificType` columns are compared against the type the database reports, with PostgreSQL aliases resolved (`text[]`, `int4` = `integer`, `timestamptz` = `timestamp with time zone`).

### Destructive Changes in Production

Dropping a column, changing its type, or shortening its length can destroy data. With `NODE_ENV=production` these operations are **not applied** (on startup or via `npx odac migrate`); everything else in the diff is. The skipped operations are logged and listed with `(skipped: destructive)`. This protects against renaming a column (a drop plus an add), rolling back to an older release, or an old instance restarting during a rolling deploy.

Back up the data, then apply them explicitly:

```bash
npx odac migrate --allow-destructive
```

or allow them permanently in `odac.json`:

```json
{
  "migration": {"allowDestructive": true}
}
```

Outside production they are applied as before. Note that a skipped `NOT NULL` column without a default still rejects inserts that leave it out.

### Running Several Instances

Each connection is migrated under a lock stored in the `_odac_migrations_lock` table, so instances that start together (several servers or containers) migrate one after another. A lock whose holder crashed expires after two minutes.

---

## Column Types

| Type | Usage | Options |
|------|-------|---------|
| `increments` | Auto-increment primary key | — |
| `bigIncrements` | Big auto-increment | — |
| `nanoid` | NanoID string key (auto-generated on insert) | `length` (default: 21) |
| `integer` | Integer | `unsigned` |
| `bigInteger` | Big integer | `unsigned` |
| `float` | Floating point | `precision`, `scale` |
| `decimal` | Exact decimal | `precision`, `scale` |
| `string` | Varchar | `length` (default: 255) |
| `text` | Text blob | `textType` ('text', 'mediumtext', 'longtext') |
| `boolean` | Boolean | — |
| `date` | Date only | — |
| `datetime` | Date and time | — |
| `timestamp` | Timestamp | — |
| `timestamps` | Virtual: creates `created_at` + `updated_at` | — |
| `time` | Time only | — |
| `binary` | Binary data | `length` |
| `json` | JSON | — |
| `jsonb` | Binary JSON (PostgreSQL) | — |
| `uuid` | UUID | — |
| `enum` | Enumeration | `values` (array) |

## Column Modifiers

```javascript
{
  type: 'string',
  length: 100,
  nullable: false,        // NOT NULL constraint
  default: 'untitled',    // Default value
  unsigned: true,         // Unsigned integer
  unique: true,           // Unique constraint (inline)
  primary: true,          // Primary key
  comment: 'The title',   // Column comment
  references: {           // Foreign key
    table: 'categories',
    column: 'id'
  },
  onDelete: 'CASCADE',
  onUpdate: 'CASCADE'
}
```

---

## Seed Data

Schema files can include declarative seed data that is applied idempotently on every migration:

```javascript
// schema/roles.js
module.exports = {
  columns: {
    id:    {type: 'increments'},
    name:  {type: 'string', length: 50},
    level: {type: 'integer', default: 0}
  },

  indexes: [],

  seed: [
    {name: 'admin', level: 100},
    {name: 'editor', level: 50},
    {name: 'user', level: 1}
  ],
  seedKey: 'name'
}
```

- **`seed`** — Array of rows to ensure exist
- **`seedKey`** — Column used for uniqueness check (required when `seed` is present)

**Behavior:** If the row exists (matched by `seedKey`), it updates if values differ. If not, it inserts. Safe to run repeatedly.

> **Do not seed credentials.** Seeds are reapplied on every startup, so a seeded row is reset to its seed values each time the app boots. A seeded account would ship with a password everyone knows, and users could not change it. Create accounts at runtime with `Odac.Auth.register()`.

---

## Data Migrations

For **one-time data transformations** (splitting columns, backfilling, etc.), use imperative migration files:

```
migration/
  20260225_001_split_names.js
```

```javascript
// migration/20260225_001_split_names.js
module.exports = {
  async up(db) {
    const users = await db('users').select('id', 'full_name')
    for (const user of users) {
      const [first, ...rest] = user.full_name.split(' ')
      await db('users').where('id', user.id).update({
        first_name: first,
        last_name: rest.join(' ')
      })
    }
  },

  async down(db) {
    const users = await db('users').select('id', 'first_name', 'last_name')
    for (const user of users) {
      await db('users').where('id', user.id).update({
        full_name: `${user.first_name} ${user.last_name}`
      })
    }
  }
}
```

Migration files run **once** and are tracked in the `_odac_migrations` table. Each file runs in a transaction together with its tracking row, so a failing `up()` leaves nothing recorded (on databases with transactional DDL such as PostgreSQL and SQLite, its schema changes are rolled back too). The `db` passed to `up`/`down` is that transaction. For statements that cannot run inside a transaction (e.g. `CREATE INDEX CONCURRENTLY`), export `transaction: false`.

### Using `Odac` in migration files

The global `Odac` is available in migration and schema files, both during the automatic migration at startup and under `npx odac migrate` and `npx odac migrate:rollback`. No preload script is needed.

```javascript
// migration/20260301_001_backfill_slugs.js
module.exports = {
  async up(db) {
    const posts = await db('posts').whereNull('slug').select('id', 'title')
    for (const post of posts) {
      const slug = Odac.Var(post.title).slug()
      await db('posts').where('id', post.id).update({slug})
      await db('post_slugs').insert({id: Odac.DB.nanoid(), post: post.id, slug})
    }
  }
}
```

| Available | Notes |
|---|---|
| `Odac.DB.nanoid()`, `Odac.Var()` | `Odac.Var().encrypt()` uses the `encrypt.key` of your app |
| `Odac.Config`, `Odac.Env` | `.env` and `odac.json` are loaded |
| `Odac.DB.<table>`, `Odac.DB.<connection>` | Runs outside the migration's transaction, see below |
| `Odac.Storage`, `Odac.Ipc` | Open while migration files run, not under `migrate:status` and `migrate:snapshot` |

Keep these limits in mind:

- **Write through `db`.** `Odac.DB.<table>` uses another connection: it does not see the uncommitted changes of the migration, and what it writes stays if the migration fails.
- **Set `nanoid` columns yourself** with `Odac.DB.nanoid()`. Automatic IDs are not active for inserts in migration files.
- **Your own classes are not loaded.** `Odac.<YourClass>` from `class/`, routes and request helpers do not exist yet; `require()` the file if you need its code.
- **Do not use `.buffer` or `.cache()`.** The write buffer and the read cache start after the migrations.

With `"ipc": {"driver": "redis"}`, `migrate` and `migrate:rollback` need a reachable Redis, as startup does. They stop with exit code 1 before touching the database when it is not. With the default `memory` driver the command is a process of its own, so it cannot clear the read cache of a server that is already running.

---

## Multiple Databases

If your project has multiple database connections, organize schemas by connection:

```
schema/
  users.js              ← default connection
  posts.js              ← default connection
  analytics/            ← 'analytics' connection
    events.js
    pageviews.js
```

The folder name matches the connection key in your `odac.json`:

```json
{
  "database": {
    "default": {"type": "mysql", "database": "main_db"},
    "analytics": {"type": "postgres", "database": "analytics_db"}
  }
}
```

Migration files follow the same convention:

```
migration/
  20260225_001_auto.js          ← default connection
  analytics/
    20260225_001_backfill.js    ← analytics connection
```

---

## CLI Commands

```bash
# Run all pending migrations (schema diff + files + seeds)
npx odac migrate

# Target a specific database connection
npx odac migrate --db=analytics

# Also apply destructive changes (drop/narrow columns) in production
npx odac migrate --allow-destructive

# Show pending changes without applying (dry-run)
npx odac migrate:status

# Rollback the last batch of migration files
npx odac migrate:rollback

# Reverse-engineer current database into schema/ files
npx odac migrate:snapshot
npx odac migrate:snapshot --db=analytics
```

---

## Snapshot — Importing Existing Databases

For existing projects, use `migrate:snapshot` to generate schema files from your current database:

```bash
npx odac migrate:snapshot
```

This creates a schema file for each table. Review and adjust the generated files, then use them as your source of truth going forward.
