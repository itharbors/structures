# `@itharbors/structures`

[![NPM](https://img.shields.io/npm/v/@itharbors/structures)](https://www.npmjs.com/package/@itharbors/structures)
[![CI Status](https://github.com/itharbors/structures/actions/workflows/ci.yaml/badge.svg)](https://github.com/itharbors/structures/actions/workflows/ci.yaml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

零运行时依赖的 TypeScript 应用运行时与编辑器基础原语库，同时支持 Node.js 与现代浏览器环境。

## 安装

```bash
npm install @itharbors/structures
```

同时支持主入口导入（`@itharbors/structures`）与按需 Tree-shaking 子路径导入（`@itharbors/structures/<subpath>`）。

## 核心模块一览

| 层级 | 模块子路径 | 核心导出 | 职责说明 |
| :--- | :--- | :--- | :--- |
| **L1** | `@itharbors/structures/queue` | `Queue`, `Deque` | 基于 2 的幂次环形缓冲（Ring Buffer）的 FIFO 队列与双端队列，均摊 `O(1)` 且支持 `[Symbol.iterator]` |
| **L1** | `@itharbors/structures/object-recycler` | `ObjectRecycler` | 非侵入式 `O(1)` 幂等去重对象回收池，支持 `create` / `reset` / `dispose`、`maxSize` 容量上限与 `preallocate` 预热 |
| **L2** | `@itharbors/structures/event` | `EventEmitter` | 快照安全的强类型事件与插件钩子总线，支持串行 `emit`、并行 `emitParallel` 与单次等待 `waitFor` |
| **L3** | `@itharbors/structures/task-queue` | `TaskManager` | 支持优先级调度、动态 `concurrency`、执行期 `timeout`、`AbortSignal` 取消与零内存泄漏 `progress` 的并发任务流 |
| **L3** | `@itharbors/structures/task-scheduler` | `TaskScheduler` | 强类型产出托管的 DAG 依赖拓扑调度器，支持 `up`（向上拉取）、`cascade`（向下广播）、`down`（逆拓扑级联回退）与三档异常恢复策略 |
| **L3** | `@itharbors/structures/action-queue` | `ActionQueue`, `CompositeCommand` | `O(1)` 双栈 Undo/Redo 历史引擎，支持异常自动逆序回滚的 `transaction` 原子事务、手动嵌套批处理与 `merge` 微操作合并 |

## 快速上手

### 1. 强类型依赖拓扑调度器（`TaskScheduler`）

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
            console.log('关闭数据库连接:', db.uri);
        },
    })
    .add('http', {
        depends: ['db'],
        async execute({ deps }) {
            return { port: 8080, dbUri: deps.db.uri };
        },
        async revert(server) {
            console.log('停止 HTTP 服务端口:', server.port);
        },
    });

// 自动向上并发补齐前置依赖 'db' 后启动 'http'（失败时自动事务回滚）
const server = await scheduler.up('http', { onError: 'rollback' });

// 按严格逆拓扑序（先子孙 'http'，后自身 'db'）级联回退并释放产出缓存
await scheduler.down('db');
```

### 2. 支持原子事务回滚的撤销队列（`ActionQueue`）

```ts
import { ActionQueue } from '@itharbors/structures/action-queue';

const doc = { items: [] as string[] };
const history = new ActionQueue({ context: doc, maxHistory: 100 });

await history.transaction(
    async (tx) => {
        await tx.execute({
            execute: (ctx) => { ctx.items.push('图层 1'); },
            undo: (ctx) => { ctx.items.pop(); },
        });
        await tx.execute({
            execute: (ctx) => { ctx.items.push('图层 2'); },
            undo: (ctx) => { ctx.items.pop(); },
        });
    },
    { label: '批量插入图层' },
);

await history.undo(); // 按逆序一次性撤销 图层 2 -> 图层 1
await history.redo(); // 按正序重做 图层 1 -> 图层 2
```

### 3. 强类型事件总线（`EventEmitter`）与环形队列（`Queue`）

```ts
import { EventEmitter, Queue } from '@itharbors/structures';

const bus = new EventEmitter<{
    'job:done': (jobId: string, durationMs: number) => void;
}>();

const unsubscribe = bus.on('job:done', (jobId, ms) => {
    console.log(`任务 ${jobId} 完成，耗时 ${ms}ms`);
});

await bus.emit('job:done', 'build-1', 42);
unsubscribe();

const queue = new Queue<string>(['first']).enqueue('second');
console.log(queue.dequeue()); // 'first'
console.log(queue.size);      // 1
```

## 设计文档（唯一设计源）

仓库的架构规范、各模块公开契约、状态机流转语义、演进路线图与架构决策记录（ADR）统一维护在 [`docs/`](./docs/README.md) 目录中，并作为本仓库的**唯一设计源（Single Source of Truth, SSOT）**。任何公开 API 或架构变更均遵循先更新 `docs/` 再变更实现的原则。

## 本地开发

```bash
npm install
npm run build
npm test
npm run coverage
```

## 开源协议

[MIT](./LICENSE)
