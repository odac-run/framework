# IPC (Inter-Process Communication)

Odac provides a built-in IPC system that allows your application workers to communicate with each other, share data, and sync states. It abstracts the underlying driver, allowing you to switch between in-memory (cluster) and Redis-based communication with a simple configuration change.

## Configuration

To configure the IPC system, update your project configuration. The default driver is `memory`.

```javascript
// config.js
module.exports = {
  // ...
  database: {
    // ... other dbs
    redis: {
      default: {
        // node-redis connection options
        // e.g., url: 'redis://user:pass@host:port'
      }
    }
  },
  ipc: {
    driver: 'memory', // Options: 'memory' or 'redis'
    redis: 'default'  // The name of the redis connection to use (if driver is 'redis')
  }
}
```

### Drivers

- **memory**: Uses Node.js `cluster` IPC. Ideal for single-server deployments. Data is stored in the Main/Primary process RAM and shared across workers via `process.send`.
- **redis**: Uses a Redis server. Ideal for multi-server/horizontal scaling deployments. Requires a configured Redis connection.

## Usage

You can access the IPC module via `Odac.Ipc`.

### Data Storage (Key-Value)

You can set, get, and delete values. These values are shared across all workers.

```javascript
// Set a value (with optional TTL in seconds)
await Odac.Ipc.set('maintenance_mode', true);
await Odac.Ipc.set('temp_cache', { foo: 'bar' }, 60);

// Get a value
const isMaintenance = await Odac.Ipc.get('maintenance_mode');

// Delete a value
await Odac.Ipc.del('maintenance_mode');
```

> [!NOTE]
> `get`, `set`, and `del` are asynchronous and return Promises.

### Pub/Sub (Messaging)

You can publish messages to channels and subscribe to them in other workers.

```javascript
// Subscribe to a channel
// Best practice: Subscribe in your app initialization or a Service Provider
await Odac.Ipc.subscribe('chat:global', (message) => {
  console.log('New chat message:', message);
});

// Publish a message
await Odac.Ipc.publish('chat:global', { user: 'Emre', text: 'Hello World' });
```

> [!TIP]
> When using `memory` driver, the subscription listener is registered in the current worker. When a message is published, it goes to the Main process and is then broadcasted to all subscribed workers. Subscriptions made on the Main process itself (for example in cron jobs) receive messages too.

#### Unsubscribing

A channel can carry several independent subscribers, so a subscription is identified by its callback — not by the channel name alone. `subscribe()` returns a handle that removes exactly the subscription it created, which saves you from holding on to the callback yourself.

```javascript
const stats = await Odac.Ipc.subscribe('server:1:stream', onStats); // long-lived
const ack = await Odac.Ipc.subscribe('server:1:stream', onAck);     // short-lived

await ack.unsubscribe();          // only onAck stops; onStats keeps receiving
```

`unsubscribe(channel, callback)` does the same thing when you already hold the callback. To drop every subscriber on a channel at once, ask for it explicitly:

```javascript
await Odac.Ipc.unsubscribeAll('server:1:stream');
```

> [!WARNING]
> `unsubscribe(channel)` without a callback cannot tell which subscriber is leaving, so it does nothing and logs a warning. It will throw in the next major version — pass the callback or the handle, or use `unsubscribeAll()`.

> [!TIP]
> Subscriptions created through the request-scoped `Odac.Ipc` are released automatically when the request ends, so you only need to unsubscribe by hand for subscriptions that should end earlier than the request.

### Atomic Counters

Use `incrBy` / `decrBy` to atomically increment or decrement a numeric key. These are safe to call from multiple workers simultaneously — no read-then-write race conditions.

```javascript
// Increment by 1 — returns new value
await Odac.Ipc.incrBy('page:views', 1)   // → 1
await Odac.Ipc.incrBy('page:views', 5)   // → 6

// Decrement
await Odac.Ipc.decrBy('page:views', 2)   // → 4

// Read the result
const views = await Odac.Ipc.get('page:views')  // → 4
```

> [!NOTE]
> Keys that don't exist yet are initialised to `0` before the operation.

Pass a TTL in seconds as the third argument to make the counter a fixed window, as rate limits do: the expiry is set when the counter is created and later increments do not extend it. A counter found without an expiry gets one. On Redis the increment and the expiry are a single atomic script, so a crash between them cannot leave a counter that never expires.

```javascript
const attempts = await Odac.Ipc.incrBy(`signup:${Odac.Request.ip}`, 1, 3600)
if (attempts > 10) return Odac.Request.abort(429)
```

The count is signed: a negative delta on a key that does not exist (or whose window has ended) creates it below zero. To give hits back to a limit, use `take` / `giveBack` below.

### Fixed-Window Limits

When a hit has to be counted *before* the work it guards and returned when it turns out not to count, such as a login attempt reserved before its password check, use `take` and `giveBack`:

```javascript
const hit = await Odac.Ipc.take(`export:${Odac.Request.ip}`, 10, 3600)
if (!hit.taken) return Odac.Request.abort(429)

try {
  await runExport()
} catch (err) {
  await Odac.Ipc.giveBack(`export:${Odac.Request.ip}`, hit.window) // a failed export does not count
  throw err
}
```

- `take(key, limit, ttl)` adds one hit unless the window already holds `limit`; a full window is refused **without being changed**, so refused requests never add to it. It resolves to `{taken, count, window}`.
- The window opens with its first hit and lasts `ttl` seconds (a positive, finite number; anything else throws a `TypeError`); later hits never extend it. `get(key)` reads the count without taking a hit.
- `giveBack(key, window)` returns one hit only if `window` is still the key's current window, and resolves to `true` when it did. A hit returned after its window ended is ignored instead of cancelling a hit counted in the next window. A window whose count reaches `0` is closed.
- On Redis both are single atomic scripts; the window id is kept in a companion key, `<key>:w`, with the same expiry.

`Odac.Auth` throttles password logins this way.

---

### Hash Maps

Store and retrieve structured per-key data. Fields are merged on every `hset` call — existing fields not mentioned in the call are preserved.

```javascript
// Set fields (merged, not overwritten)
await Odac.Ipc.hset('user:42', {active_date: new Date(), last_ip: '1.2.3.4'})
await Odac.Ipc.hset('user:42', {score: 100})

// Retrieve all fields
const data = await Odac.Ipc.hgetall('user:42')
// → {active_date: ..., last_ip: '1.2.3.4', score: 100}
```

---

### Lists

Append items to a shared list and read them back in order. Useful for queues and event streams.

```javascript
// Append items to the right — returns new list length
await Odac.Ipc.rpush('jobs', {type: 'email', to: 'a@b.com'})
await Odac.Ipc.rpush('jobs', {type: 'sms'}, {type: 'push'})  // → 3

// Read a range (0-indexed, -1 = last item)
const pending = await Odac.Ipc.lrange('jobs', 0, -1)
```

#### Bounded lists

Checking `llen` and then calling `rpush` lets several workers read the same length and together push far past a limit. `rpushCapped` reads the length and appends in one atomic step, and appends only the leading items that fit:

```javascript
const {pushed, length} = await Odac.Ipc.rpushCapped('jobs', 10000, ...batch)
if (pushed < batch.length) await handleElsewhere(batch.slice(pushed)) // the list was full
```

`cap` must be an integer of at least 1, or it throws a `TypeError`. Items that `rpush` adds are not counted against a cap they never checked, so keep every producer of a bounded list on `rpushCapped`.

#### Processing a list without losing items

A consumer that removes items before handling them holds the only copy: if it crashes, or a call that puts some back fails, they are gone. `lclaim` / `lsettle` keep the items in the list until the outcome is stored:

```javascript
const owner = crypto.randomUUID()
const jobs = await Odac.Ipc.lclaim('jobs', 'jobs:claim', owner) // head of the list; items stay in it

const retry = []
for (const job of jobs) if (!(await run(job))) retry.push(job)

// One atomic step: drop the claimed items, append the outcome, release the claim.
await Odac.Ipc.lsettle('jobs', 'jobs:claim', owner, {jobs: retry})
```

- Items appended after `lclaim` are not part of the claim.
- A claim left by a consumer that stopped is **taken over** by the next `lclaim`: the same items are returned, and the old owner's `lsettle` resolves to `false` without changing anything. Processing is therefore at-least-once: an item handled just before a crash is handled again.
- Run one consumer per list at a time (hold a `lock`); a second consumer takes the first one's claim over.

---

### Sets

Maintain a collection of unique string members.

```javascript
// Add members
await Odac.Ipc.sadd('online', 'user:1', 'user:2', 'user:3')

// List all members
const online = await Odac.Ipc.smembers('online')  // → ['user:1', 'user:2', 'user:3']

// Remove members — returns number of members actually removed
await Odac.Ipc.srem('online', 'user:2')
```

---

### Distributed Locks

Acquire a mutex across all workers and servers before entering a critical section. The TTL prevents deadlocks if a process crashes while holding the lock.

```javascript
// Attempt to acquire the lock (TTL in seconds)
const acquired = await Odac.Ipc.lock('report:generate', 30)

if (!acquired) {
  // Another process is already running this — skip
  return
}

try {
  // Critical section — only one process runs this at a time
  await generateReport()
} finally {
  // Always release, even on error
  await Odac.Ipc.unlock('report:generate')
}
```

`unlock()` releases the lock only while this process still holds it: if the critical section outlived the TTL and another process took the lock, the late `unlock()` returns `false` and leaves that lock alone. To share a lock between processes, pass an owner token to `lock(key, ttl, owner)` and `unlock(key, owner)`. `forceUnlock(key)` removes a lock whoever holds it.

> [!TIP]
> With the `redis` driver, locks work across multiple servers — making them true distributed locks.

---

## Method Reference

| Method | Description |
|---|---|
| `set(key, value, ttl?)` | Store a value, with optional TTL in seconds |
| `get(key)` | Retrieve a value |
| `del(key)` | Delete a key |
| `incrBy(key, delta, ttl?)` | Atomically increment a numeric key; `ttl` (seconds) makes it a fixed window |
| `decrBy(key, delta)` | Atomically decrement a numeric key |
| `take(key, limit, ttl)` | Take one hit from a fixed-window limit unless it is full; resolves to `{taken, count, window}` |
| `giveBack(key, window)` | Return a hit to the window it was taken from; ignored once that window has ended |
| `hset(key, fields)` | Merge fields into a hash map |
| `hgetall(key)` | Retrieve all fields of a hash map |
| `rpush(key, ...items)` | Append items to a list |
| `rpushCapped(key, cap, ...items)` | Atomically append the leading items that fit under `cap`; resolves to `{pushed, length}` |
| `lrange(key, start, stop)` | Read a range of list items |
| `lclaim(key, claimKey, owner)` | Claim the head of a list for processing without removing it; takes over an earlier claim |
| `lsettle(key, claimKey, owner, pushes?)` | Atomically remove the claimed items, append `pushes` (`{listKey: items}`) and release the claim; `false` if the claim was taken over |
| `ltrim(key, start, stop)` | Keep only a range of list items; `ltrim(key, -n, -1)` keeps the newest `n` |
| `sadd(key, ...members)` | Add members to a set |
| `smembers(key)` | Get all members of a set |
| `srem(key, ...members)` | Remove members from a set |
| `lock(key, ttl, owner?)` | Acquire a mutex lock |
| `unlock(key, owner?)` | Release a lock this process (or `owner`) holds |
| `forceUnlock(key)` | Remove a lock regardless of its holder |
| `subscribe(channel, handler)` | Subscribe to a Pub/Sub channel; returns a handle with `unsubscribe()` |
| `unsubscribe(channel, handler)` | Remove a single subscription, leaving other subscribers intact |
| `unsubscribeAll(channel)` | Remove every subscription on a channel |
| `publish(channel, message)` | Publish a message to a channel |
