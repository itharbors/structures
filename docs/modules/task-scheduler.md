# 模块设计规范：依赖拓扑调度器（`TaskScheduler` v2.0）

- **规范状态**：v2.0 已定稿（Ready for Implementation）
- **关联决策**：[ADR-0002](../adr/0002-v2-clean-slate-and-task-scheduler.md)
- **对应源码路径**：`source/lib/task-scheduler.ts`
- **对应测试路径**：`source/test/task-scheduler.spec.ts`
- **架构层级**：L3（执行与可逆状态编排层）
- **内部依赖**：无（纯标准 ECMAScript + TypeScript >= 5.0 严格类型）

---

## 1. 设计目标与核心不变量

`TaskScheduler` 管理一张由命名节点构成的有向无环依赖图（DAG），提供**正向拓扑启动**与**逆向级联卸载**的对称生命周期编排，并托管各节点的强类型产出数据。

### 核心拓扑不变量（Topological Invariant）
在任意稳定时刻（无正在执行的过渡态任务时），图中任意节点 `C` 及其任意前置依赖 `P ∈ depends(C)` 恒满足：

> **若 `state(C) === 'executed'`，则必有 `state(P) === 'executed'`。**

围绕这一核心不变量，调度器的全部状态变迁保持严格对偶：
- **向上拉取启动（`up`）**：欲使目标节点进入 `'executed'`，必先递归使所有未就绪的上游祖先进入 `'executed'`。
- **向下广播推进（`cascade`）**：当前置已满足的节点进入 `'executed'` 后，自动并发拉起下游所有前置均已就绪的子孙节点。
- **逆拓扑级联回退（`down`）**：欲使目标节点退回 `'idle'`，必先递归使所有依赖它的已执行下游子孙按**先子孙、后自身**的逆拓扑序退回 `'idle'`。

---

## 2. 公开类型与 API 契约

### 2.1 状态枚举与配置类型

```ts
/** 单个任务节点的生命周期状态 */
export type TaskNodeState =
  | 'idle'       // 初始未执行，或已成功回退
  | 'running'    // 正在执行正向 execute()
  | 'executed'   // 正向执行已完成，产出已就绪
  | 'reverting'  // 正在执行逆向 revert()
  | 'failed';    // 最近一次正向 execute() 抛出异常（尚未成功完成）

/** 运行期异常处理策略 */
export type ErrorPolicy =
  | 'halt'       // 【默认】立即阻断未启动的后续节点，等待飞行中并行任务收尾后抛错，保留已完成节点状态
  | 'rollback'   // 事务回滚：自动将【本次调用中新执行成功】的节点按逆拓扑序回退后再抛错
  | 'isolate';   // 故障隔离：失败节点置为 'failed' 并阻断其下游，互不依赖的并行分支继续执行，最后汇总抛错

export interface ScheduleOptions {
  /** 本次调度的异常处理策略，默认继承实例配置（实例默认为 'halt'） */
  onError?: ErrorPolicy;
}

export interface TaskSchedulerOptions {
  /** 实例级默认异常处理策略，默认为 'halt' */
  defaultOnError?: ErrorPolicy;
}
```

### 2.2 强类型任务定义与上下文

```ts
export type DefaultTaskMap = Record<string, any>;

/** 注入给 execute / revert 的只读依赖上下文 */
export interface TaskContext<
  TTaskMap extends Record<string, any>,
  TDeps extends readonly (keyof TTaskMap)[]
> {
  /** 仅包含当前节点 depends 中显式声明的上游任务产出（只读） */
  readonly deps: {
    readonly [K in TDeps[number]]: TTaskMap[K];
  };
}

/** 单个任务节点的注册契约 */
export interface TaskDefinition<
  TTaskMap extends Record<string, any>,
  TName extends keyof TTaskMap,
  TDeps extends readonly (keyof TTaskMap)[] = readonly []
> {
  /**
   * 前置依赖任务名列表（可选，默认为空数组 []）。
   * 编译期通过 Exclude 禁止节点依赖自身。
   */
  readonly depends?: TDeps;

  /**
   * 正向执行函数（支持同步返回值或 Promise）。
   * 返回值将由调度器缓存，供下游依赖节点通过 context.deps[name] 读取及自身 revert 使用。
   */
  execute(
    context: TaskContext<TTaskMap, TDeps>
  ): TTaskMap[TName] | Promise<TTaskMap[TName]>;

  /**
   * 逆向还原函数（可选，缺省时仅重置状态并清理产出缓存）。
   * @param output 当前节点最近一次 execute() 成功产出的返回值
   * @param context 当前仍存活的上游依赖只读上下文
   */
  revert?(
    output: TTaskMap[TName],
    context: TaskContext<TTaskMap, TDeps>
  ): void | Promise<void>;
}
```

### 2.3 结构化错误类型

所有可预期的非法操作与拓扑冲突均抛出具名 `Error` 子类（并公开导出，供调用方 `instanceof` 精确捕获）：

| 错误类名 | 触发条件 | 关键附加属性 |
| :--- | :--- | :--- |
| `TaskNotFoundError` | 操作的目标节点不存在，或执行期发现某节点的 `depends` 引用了未注册的节点名 | `taskName: string`, `referencedBy?: string` |
| `CyclicDependencyError` | `add()` 注册节点时检测到与既有已注册节点形成有向环（含自环 `A -> A`） | `cycle: string[]`（例如 `['a', 'b', 'a']`） |
| `UnmetDependencyError` | 调用 `cascade(name)` 时，`name` 存在尚未处于 `'executed'` 状态的前置依赖 | `taskName: string`, `unmetDepends: string[]` |
| `TaskStateLockError` | 对处于 `'running'` / `'reverting'` / `'executed'` 的节点调用 `remove` 或同名 `add`，或在节点 `'reverting'` 时并发调用正向启动（反之亦然） | `taskName: string`, `currentState: TaskNodeState` |

> **多错误聚合**：在 `'rollback'`（正向失败且回滚过程也抛错）或 `'isolate'`（多个并行分支同时失败）场景下，统一抛出标准 `AggregateError(errors, message)`（其中 `'rollback'` 模式下 `errors[0]` 恒为原始正向执行错误，后续元素为回滚阶段错误）。

### 2.4 `TaskScheduler` 类公开签名

```ts
export class TaskScheduler<TTaskMap extends Record<string, any> = DefaultTaskMap> {
  constructor(options?: TaskSchedulerOptions);

  /** 当前已注册的任务总数 */
  readonly size: number;

  /** 判断指定任务名是否已注册 */
  has(name: keyof TTaskMap & string): boolean;

  /** 查询指定任务的当前状态；未注册时返回 undefined */
  getState(name: keyof TTaskMap & string): TaskNodeState | undefined;

  /**
   * 读取已完成任务的产出值；
   * 若任务未注册或当前状态不为 'executed'，返回 undefined。
   */
  getOutput<TName extends keyof TTaskMap & string>(
    name: TName
  ): TTaskMap[TName] | undefined;

  /**
   * 同步注册（或覆盖处于 idle/failed 态的同名）任务，支持链式调用。
   * - 若同名任务当前处于 running / reverting / executed，抛 TaskStateLockError；
   * - 允许先注册子节点再注册父节点（乱序注册），但若与当前已注册节点形成闭合环路，立即抛 CyclicDependencyError。
   */
  add<
    TName extends keyof TTaskMap & string,
    TDep extends Exclude<keyof TTaskMap & string, TName> = never
  >(
    name: TName,
    definition: TaskDefinition<TTaskMap, TName, readonly TDep[]>
  ): this;

  /**
   * 同步移除指定任务并清理内部依赖邻接索引。
   * - 若任务不存在，幂等返回 false；成功移除返回 true；
   * - 若任务处于 running / reverting / executed，抛 TaskStateLockError（须先 await down(name)）。
   */
  remove(name: keyof TTaskMap & string): boolean;

  /**
   * 【Pull 向上拉取】确保目标节点及其所有传递前置依赖均进入 'executed' 状态，并返回目标节点产出。
   * - 同层无依赖关系的祖先节点自动并发执行；
   * - 不主动触发依赖 name 的下游节点。
   */
  up<TName extends keyof TTaskMap & string>(
    name: TName,
    options?: ScheduleOptions
  ): Promise<TTaskMap[TName]>;

  /**
   * 【Push 向下广播】在目标节点前置依赖已全部满足的前提下，执行目标节点（若已 executed 则跳过自身重复执行），
   * 并沿反向依赖图自动并发推进所有前置条件已全部满足的下游节点，直至整棵可激活子树全部完成。
   * - 若目标节点自身的前置依赖未全部处于 'executed'，立即抛 UnmetDependencyError。
   */
  cascade<TName extends keyof TTaskMap & string>(
    name: TName,
    options?: ScheduleOptions
  ): Promise<TTaskMap[TName]>;

  /**
   * 【全图正向启动】按拓扑序并发执行图中所有尚未执行的节点（校验全部依赖存在性）。
   */
  upAll(options?: ScheduleOptions): Promise<void>;

  /**
   * 【逆拓扑级联回退】回退目标节点及其所有已执行的下游子孙节点：
   * - 严格按逆拓扑序：先并发回退最深层已执行子孙，待所有下游回到 'idle' 后，最后回退目标节点自身；
   * - 处于 'idle' 的节点直接幂等跳过；处于 'failed' 的节点直接重置为 'idle'（不调用 revert）；
   * - 回退完成后自动释放对应节点的产出缓存引用。
   */
  down(name: keyof TTaskMap & string): Promise<void>;

  /**
   * 【全图逆拓扑卸载】按严格逆拓扑序并发回退图中所有已执行节点，使全图回到 'idle'。
   */
  downAll(): Promise<void>;
}
```

---

## 3. 状态机与核心并发语义

### 3.1 单节点生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> idle: add(name, def)
    idle --> running: up / cascade / upAll (前置全部 executed)
    running --> executed: execute() 成功 (缓存 output)
    running --> failed: execute() 抛错
    failed --> running: 重新调用 up / cascade / upAll 重试
    failed --> idle: down / downAll (直接重置状态，不触发 revert)
    executed --> reverting: down / downAll / rollback (所有下游均已非 executed)
    reverting --> idle: revert() 完成 (清除 output 缓存)
```

### 3.2 并发重入合并（Singleflight）与互斥规则

1. **同向并发重入合并**：
   - 若节点 `X` 处于 `'running'` 状态，此时另一路并发逻辑（如 `upAll` 中的多分支汇聚、或外部并发调用两次 `up('X')`）再次请求正向执行 `X`，**直接复用并返回 `X` 当前正在运行的同一个 in-flight Promise**，确保 `execute()` 绝不被并发重复调用，也不会像 `1.x` 那样提前返回空值。
   - 同理，若节点 `X` 处于 `'reverting'` 状态，并发的 `down('X')` 复用同一个回退 Promise。
2. **已就绪幂等**：
   - 对已处于 `'executed'` 状态的节点调用 `up(name)` 直接返回其缓存的 `output`，不重复执行 `execute()`。
   - 对已处于 `'executed'` 状态的节点调用 `cascade(name)`，自身不重复执行，但仍会扫描并并发拉起其下游中所有依赖已就绪的未执行节点。
3. **正逆向互斥**：
   - 若节点（或其受影响链路上的节点）正在 `'reverting'` 时收到正向 `up`/`cascade` 请求，或正在 `'running'` 时收到 `down` 请求，立即抛出 `TaskStateLockError`，拒绝产生未定义竞态。

### 3.3 增量环检测算法规范

- **支持乱序注册**：用户可先调用 `add('http', { depends: ['db'], ... })` 再调用 `add('db', ...)`。注册 `'http'` 时 `'db'` 尚未入图，不报错。
- **存在性校验时机**：在调用 `up`、`cascade` 或 `upAll` 进入执行计划构建阶段（执行任何 `execute()` 之前），首先对本次涉及的子图（`upAll` 为全图）做完整性预检；若发现任何未注册的依赖节点名，立即抛出 `TaskNotFoundError`（零副作用失败）。
- **环路拦截时机**：每次调用 `add(name, def)` 时，在已注册节点子图上从 `name` 的 `depends` 出发进行深度优先/广度优先可达性检测：若能回到 `name`（包括 `name` 依赖自身），**在修改内部图状态前立即同步抛出 `CyclicDependencyError`**，保证图在任意时刻恒为合法 DAG。

### 3.4 三种 `onError` 策略精确行为矩阵

假设当前图中 `A` 已在早先调用中完成（`'executed'`），本次调用 `up('D', { onError })` 需要依次经过 `B -> C -> D`（或 `B` 与 `E` 并行），其中 `B` 本次执行成功，`C` 抛出异常 `errC`：

| 策略 | 未启动的后续节点（`D`） | 已在飞行中的并行兄弟（`E`） | 本次新完成的节点（`B`） | 调用前早已完成的节点（`A`） | 最终返回值 / 抛错 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `'halt'`（默认） | 取消启动（保持 `'idle'`） | 等待其自然结束收尾 | 保持 `'executed'` | 保持 `'executed'` | `C` 置为 `'failed'`，抛出 `errC` |
| `'rollback'` | 取消启动（保持 `'idle'`） | 等待其自然结束后一并纳入回滚范围 | **按逆拓扑序自动执行 `down` 回退至 `'idle'`** | **保持 `'executed'` 不受影响** | `C` 置为 `'idle'`（因未成功无需调 `revert`），抛出 `errC`（若回滚也报错则抛 `AggregateError`） |
| `'isolate'` | 因依赖 `C` 未满足，跳过启动 | **不受影响，其独立的下游分支继续正常推进完毕** | 保持 `'executed'` | 保持 `'executed'` | `C` 置为 `'failed'`，待所有可推进分支跑完后抛出单个错误或 `AggregateError` |

---

## 4. `v1.x` 至 `v2.0` 迁移对照表

| 维度 | `v1.x` 旧契约 | `v2.0` 新契约 |
| :--- | :--- | :--- |
| **按需启动目标** | 不支持（前置未跑直接 `console.warn` 返回 `null`） | `await scheduler.up('http')`（自动向上补齐前置依赖） |
| **执行并广播下游** | `await scheduler.execute('db')`（未等待子任务完成） | `await scheduler.cascade('db')`（严格等待整棵激活子树完成） |
| **全图启停** | 无（需手动遍历所有根节点） | `await scheduler.upAll()` / `await scheduler.downAll()` |
| **逆向级联回退** | `await scheduler.revert('db')`（先父后子，且未等待子任务） | `await scheduler.down('db')`（严格先子孙后自身逆拓扑序，跳过未执行节点） |
| **任务定义缺省项** | `depends: []` 与 `revert() {}` 均必填 | `depends`（默认 `[]`）与 `revert`（默认空操作）均可选 |
| **跨节点数据传递** | 无（靠外部可变 `let` 闭包共享） | 泛型 `TaskScheduler<TaskMap>`，通过 `execute({ deps })` 与 `revert(output, { deps })` 强类型托管 |
| **异常与非法调用** | `console.warn` 并返回 `null` | 抛出具名错误类，并支持 `onError: 'halt' \| 'rollback' \| 'isolate'` |

---

## 5. 必测验收场景清单（Test Matrix for Implementation）

实施侧在编写 `source/test/task-scheduler.spec.ts` 时，必须完整覆盖以下场景：
1. **基础生命周期与可选配置**：无 `depends` / 无 `revert` 节点的注册、链式 `add`、`size`/`has`/`getState`/`getOutput` 状态变化。
2. **`up`（Pull）语义**：深层链式与菱形依赖（`A -> B, C -> D`）向上自动并发补齐，验证 `A` 只执行一次，且旁路无关节点与 `D` 的下游节点不被触发。
3. **`cascade`（Push）语义**：前置未就绪时抛 `UnmetDependencyError`；前置就绪时并发激活所有可满足下游（多父依赖节点须等全部父节点完成后才触发），且 `await cascade` 返回时所有下游子孙均已 `'executed'`。
4. **`down` / `downAll` 逆拓扑序**：验证菱形图回退时严格满足 `[D] -> [B, C 并发] -> [A]` 的先后顺序，未执行的旁路节点 `revert` 调用次数为 `0`，回退后 `getOutput` 清空为 `undefined`。
5. **强类型产出与 `revert(output)`**：验证上游返回值注入 `deps`，以及回退时 `output` 精确传回自身 `revert`。
6. **乱序注册与增量环检测**：先注册子再注册父可正常执行；缺依赖执行时抛 `TaskNotFoundError`；自环 `A -> A`、二元环 `A <-> B`、多元环 `A -> B -> C -> A` 在闭合 `add` 时立即同步抛 `CyclicDependencyError`。
7. **状态锁与启动前替换**：对 `'idle'` / `'failed'` 节点允许 `remove` 或同名 `add` 替换（DI Mock 场景）；对 `'running'` / `'reverting'` / `'executed'` 节点调用 `remove` 或同名 `add` 抛 `TaskStateLockError`。
8. **Singleflight 并发合并**：同时发起多个 `up('D')` 或 `upAll()`，共享祖先节点的 `execute` 严格只触发 1 次，且所有调用方均拿到正确返回值。
9. **三档 `onError` 策略**：分别验证 `'halt'`（保留现场 + `'failed'` 可重试）、`'rollback'`（仅回滚本次新执行节点，保留历史已完成节点；回滚抛错时抛 `AggregateError`）、`'isolate'`（故障分支阻断但独立兄弟分支全部跑完）。
