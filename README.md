# `@itharbors/structures`

[![NPM](https://img.shields.io/npm/v/@itharbors/structures)](https://www.npmjs.com/package/@itharbors/structures)
[![CI Status](https://github.com/itharbors/structures/actions/workflows/ci.yaml/badge.svg)](https://github.com/itharbors/structures/actions/workflows/ci.yaml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

Zero-dependency TypeScript data structures and scheduling primitives for Node.js and browser applications.

## Install

```bash
npm install @itharbors/structures
```

## Included Modules

| Export | Purpose |
| :--- | :--- |
| `EventEmitter` | Strongly-typed event emitter with typed listener parameters and return values |
| `ObjectQueue` / `ArrayQueue` | FIFO queue implementations (`enqueue`, `dequeue`, `size`, `isEmpty`, `clear`) |
| `ObjectRecycler` | Reusable object pool (`alloc`, `free`, `clear`) for reducing GC churn |
| `TaskScheduler` | Dependency-aware task graph that auto-runs downstream tasks and cascades `revert()` |
| `TaskManager` / `Task` | Concurrent async task runner built on `EventEmitter` |
| `ActionQueue` / `Action` / `ActionList` | Undo / redo command queue with composite action grouping |

## Quick Examples

### 1. Typed `EventEmitter`

```ts
import { EventEmitter } from '@itharbors/structures';

const bus = new EventEmitter<{
  'job:done': {
    params: [jobId: string, durationMs: number];
    result: void;
  };
}>();

bus.addListener('job:done', (jobId, durationMs) => {
  console.log(`Job ${jobId} finished in ${durationMs}ms`);
});

bus.emit('job:done', 'build-1', 420);
```

### 2. Dependency-aware `TaskScheduler`

```ts
import { TaskScheduler } from '@itharbors/structures';

const scheduler = new TaskScheduler();

scheduler.add('db', {
  depends: [],
  execute() {
    console.log('DB connected');
  },
  revert() {
    console.log('DB closed');
  },
});

scheduler.add('http', {
  depends: ['db'],
  execute() {
    console.log('HTTP server started after DB');
  },
  revert() {
    console.log('HTTP server stopped');
  },
});

// Automatically runs 'http' once 'db' finishes
await scheduler.execute('db');

// Automatically reverts 'http' as well when 'db' is reverted
await scheduler.revert('db');
```

### 3. `ObjectQueue`

```ts
import { ObjectQueue } from '@itharbors/structures';

const queue = new ObjectQueue<string>();
queue.enqueue('first');
queue.enqueue('second');

console.log(queue.dequeue()); // 'first'
console.log(queue.size());    // 1
```

## Development

```bash
npm install
npm run build
npm test
```

## License

[MIT](./LICENSE)
