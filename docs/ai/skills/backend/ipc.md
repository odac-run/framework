---
name: backend-ipc-skill
description: ODAC inter-process communication guidance for memory and Redis drivers, shared state, and distributed coordination.
metadata:
  tags: backend, ipc, redis, cluster, distributed-state, synchronization
---

# Backend IPC (Inter-Process Communication) Skill

ODAC provides a built-in IPC system to share data and sync states across application workers or multiple servers.

## Architectural Approach
IPC abstracts the underlying driver, allowing seamless transition between `memory` (Node.js cluster) and `redis` (multi-server scaling).

## Core Rules
1.  **Drivers**:
    -   `memory`: Shared across local workers via Main process (Default).
    -   `redis`: Shared across multiple servers/clusters.
2.  **State Sharing**: Use `Odac.Ipc` for global key-value storage.
3.  **Messaging**: Use Pub/Sub for worker-to-worker communication.

## Reference Patterns

### 1. Key-Value Storage
```javascript
// Set value with optional TTL (seconds)
await Odac.Ipc.set('maintenance_mode', true)
await Odac.Ipc.set('cache_key', {data: 123}, 60)

// Get value
const status = await Odac.Ipc.get('maintenance_mode')

// Delete value
await Odac.Ipc.del('maintenance_mode')
```

### 2. Atomic Counters
```javascript
// Increment / decrement a numeric key (returns new value)
await Odac.Ipc.incrBy('page:views', 1)    // → 1
await Odac.Ipc.incrBy('page:views', 5)    // → 6
await Odac.Ipc.decrBy('page:views', 2)    // → 4

// Fixed window: ttl (seconds) is set when the counter is created, never extended.
// Atomic with the increment on Redis, so a window can never become permanent.
await Odac.Ipc.incrBy(`signup:${Odac.Request.ip}`, 1, 3600)
// The count is signed: a negative delta on a missing/expired key creates it below zero.

// Read current value
const views = await Odac.Ipc.get('page:views')  // → 4

// Fixed-window limit whose hits can be given back (counted before the work, returned if it
// does not count). A full window is refused WITHOUT being changed. giveBack() applies only while
// `window` is still the key's current window: a late return never cancels a hit of the next one.
const hit = await Odac.Ipc.take(`export:${Odac.Request.ip}`, 10, 3600) // → {taken, count, window}
if (!hit.taken) return Odac.Request.abort(429)
await Odac.Ipc.giveBack(`export:${Odac.Request.ip}`, hit.window)      // → true | false
// ttl: positive, finite seconds (else TypeError). Redis: atomic scripts; the window id lives in `<key>:w` with the same expiry.
```

### 3. Hash Maps
```javascript
// Set / merge fields (last-write-wins per field)
await Odac.Ipc.hset('user:1', {active_date: new Date(), last_ip: '1.2.3.4'})
await Odac.Ipc.hset('user:1', {score: 42})

// Get all fields
const fields = await Odac.Ipc.hgetall('user:1')
// → {active_date: ..., last_ip: '1.2.3.4', score: 42}
```

### 4. Lists
```javascript
// Append items to the right (returns new length)
await Odac.Ipc.rpush('events', {type: 'click'}, {type: 'view'})  // → 2

// Read range (inclusive, -1 = last item)
const items = await Odac.Ipc.lrange('events', 0, -1)

// Bound a list that only grows: keep the newest 1000
await Odac.Ipc.ltrim('events', -1000, -1)

// Bounded queue: llen-then-rpush races (every worker reads the same length). rpushCapped checks
// and appends atomically, only the leading items that fit; route batch.slice(pushed) elsewhere.
const {pushed, length} = await Odac.Ipc.rpushCapped('jobs', 10000, ...batch) // cap: integer >= 1

// Reliable consumer (at-least-once). lclaim returns the head WITHOUT removing it; lsettle removes
// the claimed items, appends the outcome and releases the claim in ONE atomic step. A crashed
// consumer's claim is taken over by the next lclaim (same items); its late lsettle → false.
// Serialise consumers of one list with a lock. Never drain with lrangeAndDel and push back after.
const owner = crypto.randomUUID()
const jobs = await Odac.Ipc.lclaim('jobs', 'jobs:claim', owner)
await Odac.Ipc.lsettle('jobs', 'jobs:claim', owner, {jobs: retry, 'jobs:failed': failed}) // → true | false
```

### 5. Sets
```javascript
// Add members
await Odac.Ipc.sadd('online_users', 'user:1', 'user:2')

// Get all members
const users = await Odac.Ipc.smembers('online_users')  // → ['user:1', 'user:2']

// Remove members (returns removed count)
await Odac.Ipc.srem('online_users', 'user:1')
```

### 6. Distributed Locks
```javascript
// Acquire lock with TTL in seconds (returns true if acquired, false if already held)
const acquired = await Odac.Ipc.lock('flush:lock', 10)
if (!acquired) return  // another process is holding the lock

try {
  // ... critical section ...
} finally {
  // Releases only while this process still holds it; forceUnlock(key) breaks a stale lock.
  await Odac.Ipc.unlock('flush:lock')
}
```

### 7. Pub/Sub Messaging
```javascript
// Subscribe to a channel
await Odac.Ipc.subscribe('notifications', (msg) => {
  console.log('Received:', msg)
})

// Publish a message from any worker
await Odac.Ipc.publish('notifications', {type: 'alert', text: 'System update'})
```

## Configuration
In `odac.json` or a config provider:
```json
{
  "ipc": {
    "driver": "redis",
    "redis": "default"
  }
}
```

## Best Practices
- **Async First**: All IPC operations are asynchronous.
- **TTL Usage**: Always set a TTL for temporary cache data to prevent memory bloat.
- **Scaling**: Switch to `redis` driver when deploying across multiple containers or servers. No application code changes required.
- **Locks**: Always release locks in a `finally` block to prevent deadlocks.
- **Sets for indexes**: Use `sadd/smembers/srem` to track active keys — avoids expensive SCAN operations.
- **Atomic counters over get+set**: Use `incrBy`/`decrBy` instead of `get` → compute → `set` to prevent race conditions.
- **Returnable limits**: Use `take`/`giveBack`, not `incrBy(key, ±1, ttl)`, when a reserved hit may be returned; `incrBy` cannot tell a late return from a hit of the next window.
