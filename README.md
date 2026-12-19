# `@itharbors/structures`

[![NPM](https://img.shields.io/npm/v/@itharbors/structures)](https://www.npmjs.com/package/@itharbors/structures)
[![CI Status](https://github.com/itharbors/structures/actions/workflows/ci.yaml/badge.svg)](https://github.com/itharbors/structures/actions/workflows/ci.yaml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

Zero-dependency TypeScript application runtime and editor primitives for Node.js and modern browsers.

## Install

```bash
npm install @itharbors/structures
```

Supports both main-entry imports (`@itharbors/structures`) and tree-shakeable subpath imports (`@itharbors/structures/<subpath>`).

## Core Modules

| Layer | Module & Subpath | Key Exports | Purpose |
| :--- | :--- | :--- | :--- |
| **L1** | `@itharbors/structures/queue` | `Queue`, `Deque` | Power-of-two ring-buffer FIFO queue & double-ended queue with `O(1)` amortized ops and `[Symbol.iterator]` |
| **L1** | `@itharbors/structures/object-recycler` | `ObjectRecycler` | Non-intrusive `O(1)` idempotent object pool with `create` / `reset` / `dispose`, `maxSize`, and `preallocate` |
| **L2** | `@itharbors/structures/event` | `EventEmitter` | Snapshot-isolated typed event & hook bus with serial `emit`, `emitParallel`, and `waitFor` |
| **L3** | `@itharbors/structures/task-queue` | `TaskManager` | Priority async task runner with dynamic `concurrency`, execution-only `timeout`, `AbortSignal`, and leak-free `progress` |
| **L3** | `@itharbors/structures/task-scheduler` | `TaskScheduler` | Typed DAG lifecycle orchestrator with `up` (Pull), `cascade` (Push), reverse-topological `down`, and `'halt' \| 'rollback' \| 'isolate'` error policies |
| **L3** | `@itharbors/structures/action-queue` | `ActionQueue`, `CompositeCommand` | `O(1)` dual-stack Undo/Redo engine with atomic rollback `transaction`, manual nested batching, and `merge` coalescing |

## Quick Examples

### 1. Typed DAG Orchestration (`TaskScheduler`)

```ts
import { TaskScheduler } from '@itharbors/structures/task-scheduler';

interface Services {
    db: { uri: string };
    http: { port: number; dbUri: string };
}

const scheduler = new TaskScheduler<Services>();

scheduler
    .add('db', {
        async execute() {
            return { uri: 'postgres://localhost:5432' };
        },
        async revert(db) {
            console.log('Closing DB:', db.uri);
        },
    })
    .add('http', {
        depends: ['db'],
        async execute({ deps }) {
            return { port: 8080, dbUri: deps.db.uri };
        },
        async revert(server) {
            console.log('Stopping HTTP on port:', server.port);
        },
    });

// Pulls upstream 'db' automatically, then starts 'http'
const server = await scheduler.up('http', { onError: 'rollback' });

// Cascades teardown in strict reverse topological order: 'http' -> 'db'
await scheduler.down('db');
```

### 2. Transactional Undo / Redo (`ActionQueue`)

```ts
import { ActionQueue } from '@itharbors/structures/action-queue';

const doc = { items: [] as string[] };
const history = new ActionQueue({ context: doc, maxHistory: 100 });

await history.transaction(
    async (tx) => {
        await tx.execute({
            execute: (ctx) => { ctx.items.push('Layer 1'); },
            undo: (ctx) => { ctx.items.pop(); },
        });
        await tx.execute({
            execute: (ctx) => { ctx.items.push('Layer 2'); },
            undo: (ctx) => { ctx.items.pop(); },
        });
    },
    { label: 'Insert 2 Layers' },
);

await history.undo(); // Reverts Layer 2 -> Layer 1 atomically
await history.redo(); // Re-applies Layer 1 -> Layer 2
```

### 3. Typed Event Bus (`EventEmitter`) & Ring-Buffer `Queue`

```ts
import { EventEmitter, Queue } from '@itharbors/structures';

const bus = new EventEmitter<{
    'job:done': (jobId: string, durationMs: number) => void;
}>();

const unsubscribe = bus.on('job:done', (jobId, ms) => {
    console.log(`Job ${jobId} finished in ${ms}ms`);
});

await bus.emit('job:done', 'build-1', 42);
unsubscribe();

const queue = new Queue<string>(['first']).enqueue('second');
console.log(queue.dequeue()); // 'first'
console.log(queue.size);      // 1
```

## Design Docs (Single Source of Truth)

The [`docs/`](./docs/README.md) directory is the authoritative **Single Source of Truth (SSOT)** for architecture invariants, module contracts, state-machine semantics, roadmap, and ADRs. Any change to public contracts or design semantics must update `docs/` first.

## Development

```bash
npm install
npm run build
npm test
npm run coverage
```

## License

[MIT](./LICENSE)
