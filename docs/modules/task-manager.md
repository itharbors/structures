# 模块设计规范：并发任务管理器（`TaskManager` v2.0）

- **规范状态**：v2.0 已定稿（Ready for Implementation）
- **关联决策**：[ADR-0004](../adr/0004-event-emitter-and-task-manager-v2.md)
- **对应源码路径**：`source/lib/task-queue.ts`
- **对应测试路径**：`source/test/task-queue.spec.ts`
- **架构层级**：L3（执行与可逆状态编排层）
- **内部依赖**：`EventEmitter`（`source/lib/event.ts`）

---

## 1. 设计目标与核心不变量

提供带**最大并发度控制（`concurrency`）**、**数值优先级调度（`priority`）**、**暂停/恢复状态机（`pause` / `resume`）**、**单任务超时与 `AbortSignal` 取消**以及**零内存泄漏进度追踪（`progress`）**的异步任务执行队列。

### 核心不变量（Invariants）
1. **并发上限不变量**：任意时刻活跃占用并发槽位的任务数 `activeCount` 恒满足 `0 <= activeCount <= concurrency`。
2. **优先级稳定 FIFO 不变量**：待执行队列出队时，严格优先选择 `priority` 数值最大的任务；相同 `priority` 的任务严格按 `add()` 入队先后顺序（FIFO）出队。
3. **零历史引用泄漏不变量**：任务执行完毕（resolve 或 reject）后，队列内部**不得继续持有该任务闭包、参数或返回值的引用**，进度计算仅依赖轻量整数计数器。
4. **执行期超时隔离不变量**：单任务 `timeout` 计时器**仅在该任务获得并发槽开始执行时启动**（排队等待时间不计入 `timeout`）；一旦超时或执行中触发 `AbortSignal`，任务专属的 `context.signal` 立即 abort，且该任务占用的并发槽位立即释放以调度下一个待执行任务。

---

## 2. 公开类型与 API 契约

### 2.1 配置、上下文与错误类型

```ts
export type TaskManagerState = 'idle' | 'running' | 'paused';

export interface TaskManagerOptions {
  /** 队列可选名称标识（默认 ''） */
  name?: string;
  /** 最大并发任务数（正整数 >= 1，默认 1；非法值抛 RangeError） */
  concurrency?: number;
  /**
   * 入队后是否自动开始调度（默认 true）。
   * 设为 false 时，队列初始处于 'paused'（或待启动 'idle'）状态，需显式调用 start() 后才开始消费任务（便于批量装载后统一起跑）。
   */
  autoStart?: boolean;
  /** 可选：内部事件监听器抛错时的隔离回调（透传给基类 EventEmitter） */
  onListenerError?: (error: unknown, event: string | symbol) => void;
}

export interface ManagedTaskContext {
  /** 组合了外部 signal、执行期 timeout 以及 clearPending 取消动作的综合 AbortSignal */
  readonly signal: AbortSignal;
}

export type ManagedTask<TResult = unknown> = (
  context: ManagedTaskContext
) => TResult | Promise<TResult>;

export interface AddTaskOptions {
  /** 调度优先级（有限数字，默认 0；越大越优先，NaN 抛 RangeError） */
  priority?: number;
  /** 单任务执行期超时毫秒数（正有限数；仅从任务进入 active 态开始计时） */
  timeout?: number;
  /** 外部取消信号 */
  signal?: AbortSignal;
  /** 可选任务业务标识，透传给生命周期事件便于追踪 */
  id?: string;
}

export interface TaskProgressSnapshot {
  readonly state: TaskManagerState;
  readonly pendingCount: number;
  readonly activeCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
  /** 完成比例 0 ~ 1：totalCount 为 0 时为 0，否则为 (completedCount + failedCount) / totalCount */
  readonly progress: number;
}
```

### 2.2 结构化错误类型

| 错误类名 | 触发条件 | 关键附加属性 |
| :--- | :--- | :--- |
| `TaskTimeoutError` | 任务在获得并发槽开始执行后，超过 `timeout` 毫秒仍未完成 | `timeout: number`, `taskId?: string` |
| `TaskAbortError` | 任务因外部 `AbortSignal` 或调用 `clearPending()` 被取消 | `taskId?: string`, `cause?: unknown` |

### 2.3 事件映射契约（`TaskManagerEventMap`）

`TaskManager` 继承自 `EventEmitter<TaskManagerEventMap>`：

```ts
export type TaskManagerEventMap = {
  /** 队列启动开始消费（首次自动启动或手动调用 start()） */
  start: () => void;
  /** 调用 pause() 进入暂停态 */
  pause: () => void;
  /** 调用 resume() 从暂停态恢复运行 */
  resume: () => void;
  /** 单个任务成功完成 */
  taskComplete: (info: { id?: string; result: unknown; snapshot: TaskProgressSnapshot }) => void;
  /** 单个任务失败（含业务抛错、超时或取消） */
  taskError: (error: unknown, info: { id?: string; snapshot: TaskProgressSnapshot }) => void;
  /** 每次任务入队、完成、失败或清理导致进度计数变化时触发 */
  progress: (snapshot: TaskProgressSnapshot) => void;
  /** 所有待执行与执行中任务均已排空（pendingCount === 0 && activeCount === 0）且队列未暂停时触发 */
  idle: (snapshot: TaskProgressSnapshot) => void;
};
```

### 2.4 `TaskManager` 类公开签名

```ts
export class TaskManager extends EventEmitter<TaskManagerEventMap> {
  constructor(options?: TaskManagerOptions);

  /** 队列名称 */
  readonly name: string;

  /** 当前队列状态：'idle'（未启动或已排空静默）| 'running' | 'paused' */
  readonly state: TaskManagerState;

  /** 当前最大并发度（支持运行期动态读写调整：调大时立即补齐并发槽，调小时自然回落；赋非法值抛 RangeError） */
  concurrency: number;

  /** 等待出队的任务数 */
  readonly pendingCount: number;

  /** 正在占用并发槽执行的任务数 */
  readonly activeCount: number;

  /** 累计成功完成的任务数 */
  readonly completedCount: number;

  /** 累计失败/超时/取消的任务数 */
  readonly failedCount: number;

  /** 当前统计周期内的总任务数（pendingCount + activeCount + completedCount + failedCount） */
  readonly totalCount: number;

  /** 当前进度比例（0 ~ 1） */
  readonly progress: number;

  /** 获取不可变进度快照 */
  getSnapshot(): TaskProgressSnapshot;

  /**
   * 向队列添加一个异步或同步任务，返回该任务自身的结果 Promise：
   * - 若传入的 options.signal 已处于 aborted 状态，不入队（不计入统计或直接计入 failedCount？规范约定：预先 aborted 的调用直接立即返回 rejected TaskAbortError，不入队、不污染进度计数器）；
   * - 若入队后在排队等待期间触发 signal abort，立即从 pending 队列移除，计入 failedCount，触发 taskError/progress，并以 TaskAbortError 拒绝该任务的返回 Promise。
   */
  add<TResult = unknown>(
    task: ManagedTask<TResult>,
    options?: AddTaskOptions
  ): Promise<TResult>;

  /**
   * 批量添加多个同配置任务，等价于 Promise.all(tasks.map(t => this.add(t, options)))
   */
  addAll<TResult = unknown>(
    tasks: readonly ManagedTask<TResult>[],
    options?: AddTaskOptions
  ): Promise<TResult[]>;

  /**
   * 启动队列（针对 autoStart: false 的初始队列，或已 pause 的队列等价恢复启动）
   */
  start(): void;

  /**
   * 暂停后续待执行任务的出队（已在 active 执行中的任务继续执行完毕）
   */
  pause(): void;

  /**
   * 从 paused 状态恢复并发出队调度
   */
  resume(): void;

  /**
   * 取消并清空当前所有尚在 pending 队列中等待的任务：
   * - 每个被清空的等待任务均收到 TaskAbortError rejection（不静默悬挂 Promise！）；
   * - 不中断已在 active 执行中的任务。
   */
  clearPending(): void;

  /**
   * 将历史统计计数器（completedCount 与 failedCount）归零，便于开启下一批次的 0 -> 1 进度统计。
   */
  resetStats(): void;

  /**
   * 返回一个在队列彻底排空（pendingCount === 0 && activeCount === 0）时 resolve 的 Promise：
   * - 若当前已经满足排空条件，立即 resolve；
   * - 注意：即使队列处于 paused 状态但尚有 pending 任务未跑完，onIdle() 会继续等待直至 resume 跑完或 clearPending 清空。
   */
  onIdle(): Promise<void>;
}
```

---

## 3. 核心状态机与调度细节

```mermaid
stateDiagram-v2
    [*] --> idle: new TaskManager({ autoStart: true })
    [*] --> paused: new TaskManager({ autoStart: false })

    idle --> running: add() 入队首个任务
    running --> idle: 最后一个 active 任务结束且 pending === 0 [emit 'idle']

    running --> paused: pause() [emit 'pause']
    idle --> paused: pause() [emit 'pause']
    paused --> running: start() / resume() (有 pending 或 active 任务时) [emit 'start'/'resume']
    paused --> idle: start() / resume() (队列完全为空时)
```

### 关键边界约定
1. **`autoStart: false` 起跑语义**：
   构造传入 `{ autoStart: false }` 时，初始 `state` 为 `'paused'`（内部标记尚未首次 `start`）；首次调用 `start()` 时触发 `'start'` 事件并进入 `'running'`（若为空则转入 `'idle'`）；后续运行中调用 `pause()` 再调用 `resume()`（或 `start()`）时触发 `'resume'` 事件。
2. **决不悬挂调用方 Promise**：
   调用 `const p = manager.add(fn)` 返回的 Promise 在任何路径下（成功、业务异常、执行超时、排队被 `signal` 取消、被 `clearPending()` 清理）都**必须**确定性地 resolve 或 reject，绝不允许永远 pending 造成调用方死等。
3. **后台事件派发不阻塞槽位周转**：
   任务完成时更新计数器、释放并发槽位与拉起下一个 `step()` 均为同步微步操作，生命周期事件（`taskComplete` / `taskError` / `progress` / `idle`）异步触发（不应因外部某个慢速事件监听器阻塞队列内部槽位周转）。

---

## 4. `v1.x` 至 `v2.0` 迁移对照表

| 维度 | `v1.x` 旧契约 | `v2.0` 新契约 |
| :--- | :--- | :--- |
| **构造配置** | `new TaskManager({ name, maxConcurrent })`（默认不启动） | `new TaskManager({ concurrency, autoStart, name })`（默认 `concurrency: 1, autoStart: true`） |
| **任务入队** | 继承 `class MyTask extends Task` + `push(task)` / `unshift(task)` | `const res = await manager.add(async ({ signal }) => ..., { priority, timeout, signal })` |
| **队列排空监听** | 监听 `'finish'` 事件 | 监听 `'idle'` 事件或直接 `await manager.onIdle()` |
| **异常事件** | `'error'` | `'taskError'`（同时单任务 `add()` 返回的 Promise 也会精确 reject） |
| **历史内存占用** | `completedQueue: Task[]` 永久驻留 | 纯数值 `completedCount` / `failedCount` + `resetStats()` 零内存泄漏 |

---

## 5. 必测验收场景清单（Test Matrix for Implementation）

1. **并发度上限与自动启动（`autoStart: true`）**：配置 `concurrency: 2` 连续 `add` 5 个异步任务，验证同时处于运行中的任务峰值严格 `<= 2`，且每个 `add()` 精确拿到各自返回值。
2. **批量预装模式（`autoStart: false`）与进度曲线**：预装 4 个任务验证未调 `start()` 前 `activeCount === 0`、`progress === 0`；调用 `start()` 后依次验证 `0 -> 0.25 -> 0.5 -> 0.75 -> 1` 及 `progress` / `idle` 事件序列，最后 `resetStats()` 归零。
3. **优先级调度与稳定 FIFO**：暂停状态下混排入队 `priority: 0 (A1)`, `priority: 10 (H1)`, `priority: 0 (A2)`, `priority: -5 (L1)`, `priority: 10 (H2)`，`concurrency: 1` 启动后严格按 `H1 -> H2 -> A1 -> A2 -> L1` 顺序执行。
4. **`pause()` / `resume()` 与动态调整 `concurrency`**：运行中 `pause()` 验证在途任务正常完成、排队任务冻结；运行期将 `concurrency` 从 `1` 动态调大至 `3` 立即补齐并发槽。
5. **执行期 `timeout` 隔离**：`concurrency: 1`，任务 1 耗时 80ms，任务 2 设 `timeout: 50` 且自身耗时 200ms：验证任务 2 在排队等待任务 1 的 80ms 期间**不会**提前超时，仅在开始执行 50ms 后抛 `TaskTimeoutError`、触发 `context.signal.aborted === true` 并立即释放槽位让任务 3 启动。
6. **`AbortSignal`（预先取消 / 排队中取消 / 执行中取消）与 `clearPending()`**：
   - 预先 aborted 的 `signal` 直接 reject `TaskAbortError` 且不污染计数器；
   - 排队中触发 `abort` 立即移出队列并 reject `TaskAbortError`，其任务函数执行次数为 `0`；
   - `clearPending()` 使所有等待任务立即 reject `TaskAbortError`，在途任务不受影响。
7. **`onIdle()` 与异常隔离**：中间某任务抛业务异常，验证该任务的 `add()` Promise reject 且触发 `taskError`，但后续任务照常全部跑完且 `await manager.onIdle()` 正常 resolve。
