# ADR-0004：`EventEmitter` 2.0 与 `TaskManager` 2.0 联动重构设计

- **状态**：已采纳（Accepted）
- **日期**：2026-12-19
- **关联模块**：`EventEmitter`（[modules/event-emitter.md](../modules/event-emitter.md)）、`TaskManager`（[modules/task-manager.md](../modules/task-manager.md)）

---

## 1. 背景（Context）

在 `1.0.x` 版本中，L2 通信层（`EventEmitter`）与基于它的 L3 并发任务流层（`TaskManager`）存在以下痛点：

1. **`EventEmitter` 类型声明繁琐且派发存在跳项与吞错隐患**：
   - `EventTable` 要求写成 `{ evt: { params: [string]; result: void } }` 双层结构，不如标准函数签名映射直观；
   - `emit` 在原数组上循环并原地 `splice`，监听器回调内若主动解绑会导致后续监听器被跳过；
   - `emit` 硬编码 `try/catch + console.error` 无条件吞掉所有异常且丢弃返回值，无法作为插件钩子收集返回值，也掩盖了业务异常；
   - 底层使用普通对象 `{}` 存事件表，存在 `Object.prototype` 原型键冲突且不支持 `symbol` 事件键。
2. **`TaskManager` 面向对象样板过重且长驻运行存在内存泄漏**：
   - 必须声明子类 `class MyTask extends Task` 才能入队，且调用方无法通过 `await` 直接获取单个任务的异步返回结果；
   - `completedQueue: Task[]` 永久保存所有历史已完成任务实例引用，无清理机制；
   - 缺乏数值优先级调度（仅靠 `unshift` 粗暴插队）、单任务执行超时（`timeout`）及标准 `AbortSignal` 取消控制。

---

## 2. 决策（Decision）

### 2.1 `EventEmitter` 2.0 核心设计
1. **函数映射类型表与 `Map` 内核**：`EventMap` 直接采用 `Record<PropertyKey, (...args: any[]) => any>` 函数签名风格；内部改用 `Map` 存储监听器列表，彻底消除原型链冲突并支持 `string | symbol` 键。
2. **标准精简 API 与 `waitFor` 异步原语**：统一采用 `on` / `once`（均返回 `() => void` 退订闭包，重复注册同一函数引用幂等去重且不输出控制台噪音）、`off`、`clear`、`listenerCount`，并新增支持 `timeout`、`signal` 与 `filter` 谓词的 `waitFor(event, options?)`。
3. **快照安全派发、返回值收集与可配置异常隔离**：
   - 提供串行 `emit(event, ...args)` 与并行 `emitParallel(event, ...args)`，均在派发前锁定监听器快照并预先摘除 `once` 项，均返回类型化的监听器结果数组 `Promise<Awaited<ReturnType<T[K]>>[]>`；
   - 默认不吞错（异常直接向 `emit` 调用方抛出）；构造时若传入 `{ onError }` 钩子，则启用单点异常隔离模式（捕获异常交给 `onError` 并继续执行其余监听器，结果数组仅收集成功项）。

### 2.2 `TaskManager` 2.0 核心设计
1. **函数式任务入队与单任务 Promise 透传**：废弃抽象空壳类 `Task`，主入口改为 `add<TResult>(fn: (ctx: { signal: AbortSignal }) => TResult | Promise<TResult>, options?): Promise<TResult>`。
2. **优先级队列、执行期超时与 `AbortSignal` 深度集成**：
   - 支持数值 `priority`（默认 `0`，越大越优先，同优先级严格保持 FIFO 稳定序）；
   - 支持执行期 `timeout`（仅在任务获得并发槽开始运行时计时，超时通过 `Promise.race` 立即释放槽位并以 `TaskTimeoutError` 拒绝，防止挂起任务卡死队列）与 `AbortSignal`（排队中取消直接 O(n)/懒标记移除，零槽位浪费）。
3. **零泄漏计数器记账与双起跑模式**：
   - 以纯数值计数器（`pendingCount` / `activeCount` / `completedCount` / `failedCount`）计算 `progress`（`0 ~ 1`），不再持有已完成任务闭包引用；
   - `autoStart` 默认 `true`（即加即跑），支持设为 `false` 满足“先批量装载任务再调 `start()` 统一起跑跟踪整批进度”的场景，并提供 `onIdle()`、`pause()`、`resume()`、`clearPending()`、`resetStats()`。

---

## 3. 后果与影响（Consequences）

- **收益**：`EventEmitter` 同时胜任轻量事件总线与带返回值的插件钩子管道；`TaskManager` 兼具 `p-queue` 的人体工学与原生批次进度条 / 生命周期事件能力，且长驻运行零内存膨胀。
- **迁移影响**：属于 `v2.0` 破坏性升级（`addListener` -> `on`、`addOnceListener` -> `once`、`removeListener` -> `off`、`TaskManager.push(new Task())` -> `TaskManager.add(fn)`），两份模块规范均附详细迁移对照表。
