# `@itharbors/structures`

[![NPM](https://img.shields.io/npm/v/@itharbors/structures)](https://www.npmjs.com/package/@itharbors/structures)
[![CI Status](https://github.com/itharbors/structures/actions/workflows/ci.yaml/badge.svg)](https://github.com/itharbors/structures/actions/workflows/ci.yaml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

零运行时依赖的 TypeScript 常用数据结构与任务调度基础库，适用于 Node.js 与浏览器环境。

## 安装

```bash
npm install @itharbors/structures
```

## 模块一览

| 导出类 | 说明 |
| :--- | :--- |
| `EventEmitter` | 支持参数与返回值类型约束的强类型事件触发器 |
| `ObjectQueue` / `ArrayQueue` | 先进先出（FIFO）队列（`enqueue`、`dequeue`、`size`、`isEmpty`、`clear`） |
| `ObjectRecycler` | 对象回收池（减少高频对象创建与 GC 开销） |
| `TaskScheduler` | 带依赖拓扑的任务调度器：前置任务完成后自动触发下游任务，回退时级联还原依赖状态 |
| `TaskManager` / `Task` | 基于 Promise 与事件的并行异步任务队列 |
| `ActionQueue` / `Action` / `ActionList` | 支持撤销（undo）/ 重做（redo）与复合动作合并的操作队列 |

## 快速上手

### 1. 强类型事件 `EventEmitter`

```ts
import { EventEmitter } from '@itharbors/structures';

const bus = new EventEmitter<{
  'job:done': {
    params: [jobId: string, durationMs: number];
    result: void;
  };
}>();

bus.addListener('job:done', (jobId, durationMs) => {
  console.log(`任务 ${jobId} 完成，耗时 ${durationMs}ms`);
});

bus.emit('job:done', 'build-1', 420);
```

### 2. 依赖感知的 `TaskScheduler`

```ts
import { TaskScheduler } from '@itharbors/structures';

const scheduler = new TaskScheduler();

scheduler.add('db', {
  depends: [],
  execute() {
    console.log('数据库已连接');
  },
  revert() {
    console.log('数据库已断开');
  },
});

scheduler.add('http', {
  depends: ['db'],
  execute() {
    console.log('HTTP 服务在数据库就绪后自动启动');
  },
  revert() {
    console.log('HTTP 服务已停止');
  },
});

// 执行 db 后会自动触发满足依赖的 http
await scheduler.execute('db');

// 回退 db 时会自动级联回退依赖它的 http
await scheduler.revert('db');
```

### 3. 队列 `ObjectQueue`

```ts
import { ObjectQueue } from '@itharbors/structures';

const queue = new ObjectQueue<string>();
queue.enqueue('first');
queue.enqueue('second');

console.log(queue.dequeue()); // 'first'
console.log(queue.size());    // 1
```

## 本地开发

```bash
npm install
npm run build
npm test
```

## 开源协议

[MIT](./LICENSE)
