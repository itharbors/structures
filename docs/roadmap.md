# 演进路线图与设计收敛计划

本文档作为 `@itharbors/structures` 面向 **`v2.0` 全面升级**的架构演进与迭代排期权威规划源（参见 [ADR-0002](./adr/0002-v2-clean-slate-and-task-scheduler.md)），明确产品能力边界及各核心模块的设计定稿进度。

---

## 1. 生态边界（有所为，有所不为）

- **核心聚焦（有所为）**：围绕编辑器、客户端微内核、游戏与构建工具链所需的**状态回滚、依赖编排、并发任务进度、事件总线、高频对象复用与轻量队列**持续深耕，做到零依赖、极小体积、语义严密。
- **非目标（有所不为）**：
  - 不追求大而全的学院派图论/几何/字符串检索算法集合（如 KD 树、后缀数组、斐波那契堆等，此类需求推荐使用 `mnemonist` 或 `js-sdsl`）。
  - 不引入持久化存储、分布式队列或宿主 I/O 绑定（如 Redis 队列、IndexedDB 快照）。

---

## 2. 分阶段改进计划

### 第一阶段（v2.0.0 核心契约严密化与打包重构 — 已完成设计与实施闭环）

1. **`TaskScheduler` v2.0 拓扑调度引擎重构** — **【设计已定稿：[modules/task-scheduler.md](./modules/task-scheduler.md)】**
   - 确立 `up`（Pull 向上拉取）/ `cascade`（Push 向下广播）/ `down`（逆拓扑级联回退）/ `upAll` / `downAll` 五原语体系。
   - 支持 `TaskScheduler<TTaskMap>` 强类型依赖产出托管、`onError: 'halt' | 'rollback' | 'isolate'` 三档错误恢复策略、增量环检测、运行期状态锁与 Singleflight 并发合并。
2. **`ActionQueue` v2.0 双栈命令与事务历史引擎重构** — **【设计已定稿：[modules/action-queue.md](./modules/action-queue.md)】**
   - 切换为标准 `O(1)` 双栈内核（`undoStack` / `redoStack`），原生支持 `maxHistory` 容量淘汰、`canUndo` / `canRedo` / `undoLabel` 与 `subscribe` 快照订阅。
   - 采用轻量接口 `ActionCommand<TContext, TResult>` 与 `CompositeCommand`，内置 FIFO 异步串行锁、支持异常自动逆序回滚的作用域事务 `transaction(fn)`、手动嵌套批处理及 `merge` 微操作合并。
3. **`EventEmitter` v2.0 强类型事件与钩子总线重构** — **【设计已定稿：[modules/event-emitter.md](./modules/event-emitter.md)】**
   - 升级为函数签名式 `EventMap` 与 `Map` 无污染存储内核，提供 `on` / `once`（返回退订闭包）、`off`、`clear`、`listenerCount`、`hasListeners` 及支持 `timeout`/`signal`/`filter` 的 `waitFor`。
   - 支持快照安全串行 `emit` 与并行 `emitParallel` 返回值数组收集，以及可选 `onError` 异常隔离策略。
4. **发布产物纯净度、子路径导出与 100% 覆盖率门禁** — **【设计已定稿：[architecture.md](./architecture.md)】**
   - 移除废弃空壳 `source/lib/producer.ts`，通过 `tsconfig.build.json` 与 `package.json` `"files"` 白名单确保发布包不含测试与构建脚本。
   - `esbuild` 升级为 `--platform=neutral` 跨端中立多入口 ESM 输出，`package.json` 版本升级为 `2.0.0` 并补齐主入口及六大模块子路径 `"exports"`、`"sideEffects": false` 与 100% V8 覆盖率门禁。

---

### 第二阶段（v2.0.0 底层性能升级与人体工学增强 — 已完成设计与实施闭环）

1. **`Queue` & `Deque` v2.0 环形缓冲队列重构** — **【设计已定稿：[modules/queue.md](./modules/queue.md)】**
   - 基于 2 的幂次容量自动扩容环形数组（Ring Buffer）与位掩码寻址，提供双端队列 `Deque<T>`、标准 FIFO 队列 `Queue<T>` 及公共接口 `QueueLike<T>`。
   - 实现严格均摊 `O(1)` 出入队、随机访问 `at(index)`、`O(1)` `clear()` 容量回收与标准 `[Symbol.iterator]` 迭代协议。
2. **`TaskManager` v2.0 函数式并发与优先级任务流重构** — **【设计已定稿：[modules/task-manager.md](./modules/task-manager.md)】**
   - 支持函数式任务 `add(fn, { priority, timeout, signal, id })` 并透传单任务 Promise 返回值，内置稳定优先级调度、执行期超时隔离与 `AbortSignal` 取消。
   - 采用零泄漏数值计数器追踪 `progress`，支持 `autoStart` 双模式、动态修改 `concurrency`、`clearPending()`、`resetStats()` 与 `onIdle()`。
3. **`ObjectRecycler` v2.0 非侵入式 `O(1)` 对象池重构** — **【设计已定稿：[modules/object-recycler.md](./modules/object-recycler.md)】**
   - 使用 `Set<T>` 追踪在池实例，将 `release(item)` 重复归还拦截降至严格 `O(1)` 且完全幂等。
   - 采用非侵入配置 `{ create, reset?, dispose?, maxSize?, preallocate? }`，提供 `acquire()`、`release(item)`、`preallocate(count)`、`clear()` 及 `availableCount` / `totalCreated` 观测属性。

---

### 第三阶段（v2.1+ 后续可选演进：差异化微内核原语扩展）

围绕“编辑器与应用运行时底座”定位，按需孵化高协同价值的轻量原语（新增前须先在 `docs/modules/` 建立设计规范）：

1. **`DisposableStore`**：资源与事件句柄统一销毁容器，配合 `EventEmitter` 与 `TaskScheduler` 实现模块卸载零泄漏。
2. **`PriorityQueue`（二叉堆）**：既可独立作为 `O(log n)` 优先队列容器使用，又可作为 `TaskManager` 优先级调度的底层引擎。
3. **`LRUCache`**：零依赖最近最少使用缓存，与 `ObjectRecycler` 共同构成内存与缓存管理双支柱。
