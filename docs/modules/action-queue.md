# 模块设计规范：可撤销动作队列（`ActionQueue` v2.0）

- **规范状态**：v2.0 已定稿（Ready for Implementation）
- **关联决策**：[ADR-0003](../adr/0003-action-queue-v2-dual-stack-and-transactions.md)
- **对应源码路径**：`source/lib/action-queue.ts`
- **对应测试路径**：`source/test/action-queue.spec.ts`
- **架构层级**：L3（执行与可逆状态编排层）
- **内部依赖**：无

---

## 1. 设计目标与核心不变量

`ActionQueue` 基于**双栈命令模式（Dual-Stack Command Pattern）**与**嵌套复合事务（Composite Transactions）**，为可视化编辑器、画布、文档与交互式工具提供强类型、异步串行安全、支持异常自动补偿回滚与连续微操作合并的 Undo / Redo 历史引擎。

### 核心不变量（Invariants）
1. **双栈容量与时间线不变量**：
   - `0 <= undoStack.length <= maxHistory`（当 `maxHistory` 为有限非负整数时）；
   - 任何新的顶层正向命令（或非空事务提交）成功进入 `undoStack` 时，`redoStack` **必须立即清空**；
   - 若正向 `execute()`、逆向 `undo()` 或事务中途抛出异常，主栈（`undoStack` / `redoStack`）保持调用前的干净一致状态，绝不压入半成品节点。
2. **复合动作对称不变量**：
   - 包含子命令序列 `[C_1, C_2, ..., C_k]` 的复合命令，其重做（`execute`）严格按 `C_1 -> C_2 -> ... -> C_k` **正序**串行等待执行，其撤销（`undo`）严格按 `C_k -> ... -> C_2 -> C_1` **逆序**串行等待执行。
3. **FIFO 串行执行不变量**：
   - 同一 `ActionQueue` 实例上所有外部状态变更调用按发起先后顺序严格串行执行，任一时刻至多有 1 个命令（或 1 个作用域事务）处于活跃执行中。

---

## 2. 公开类型与 API 契约

### 2.1 命令契约与复合命令 `CompositeCommand`

```ts
/**
 * 单个可逆动作命令接口（同时支持纯对象字面量与 class 实现）
 */
export interface ActionCommand<TContext = void, TResult = void> {
  /** 可选人类可读标签，用于 UI 展示（如 "移动图层"、"修改字号"） */
  readonly label?: string;

  /**
   * 正向执行逻辑（首次执行及 redo 重做时调用）
   */
  execute(context: TContext): TResult | Promise<TResult>;

  /**
   * 逆向撤销逻辑（undo 撤销及事务失败回滚时调用）
   */
  undo(context: TContext): void | Promise<void>;

  /**
   * 可选：连续高频微操作原地合并钩子（Coalescing）。
   * 当新命令 next 已成功执行 execute() 后，若当前命令位于同一作用域栈顶且 merge(next) 返回 true：
   * 表示当前命令已原地吸收 next 的最终状态，队列将不再把 next 作为新节点重复压栈。
   */
  merge?(next: ActionCommand<TContext, any>): boolean;
}

/**
 * 多个子命令组成的原子复合命令（取代 v1.x 的 ActionList）
 */
export class CompositeCommand<TContext = void> implements ActionCommand<TContext, void> {
  readonly label?: string;
  readonly commands: readonly ActionCommand<TContext, any>[];

  constructor(commands: readonly ActionCommand<TContext, any>[], label?: string);

  /** 按 commands 正序（0 -> length - 1）依次 await 执行每个子命令的 execute(context) */
  execute(context: TContext): Promise<void>;

  /** 按 commands 逆序（length - 1 -> 0）依次 await 执行每个子命令的 undo(context) */
  undo(context: TContext): Promise<void>;
}
```

### 2.2 队列配置、快照与事务作用域类型

```ts
export interface BatchOptions {
  /** 复合事务提交后生成的 CompositeCommand 标签名 */
  label?: string;
}

export interface ActionQueueOptions<TContext = void> {
  /** 注入给所有命令 execute / undo 的共享上下文对象 */
  context?: TContext;
  /**
   * undoStack 最大保存历史步数（必须为 >= 0 的整数或 Infinity，默认 Infinity；
   * 传入负数、小数或 NaN 时抛出 RangeError）
   */
  maxHistory?: number;
}

/** 供 UI 层读取或订阅的只读状态快照 */
export interface ActionQueueSnapshot {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoCount: number;
  readonly redoCount: number;
  readonly undoLabel: string | undefined;
  readonly redoLabel: string | undefined;
  readonly isBatching: boolean;
}

export type ActionQueueListener = (snapshot: ActionQueueSnapshot) => void;

/**
 * 注入给 transaction(fn) 闭包的隔离事务句柄。
 * 在 transaction 闭包内必须通过此句柄（而非外层 queue）执行子命令，以避免与外层串行锁死锁并隔离并发外部调用。
 */
export interface ActionTransaction<TContext = void> {
  /** 立即执行一个子命令并纳入当前事务记录（支持同事务栈顶 merge 合并） */
  execute<TResult = void>(command: ActionCommand<TContext, TResult>): Promise<TResult>;

  /** 开启嵌套子事务：子事务成功则作为 CompositeCommand 汇入父事务；子事务抛错则仅回滚子事务自身并向上抛错 */
  transaction<T>(
    fn: (tx: ActionTransaction<TContext>) => T | Promise<T>,
    options?: BatchOptions
  ): Promise<T>;
}
```

### 2.3 `ActionQueue` 类公开签名

```ts
export class ActionQueue<TContext = void> {
  /**
   * 当 TContext 允许 undefined / void 时，options 可省略；
   * 当 TContext 为具体非空类型时，编译期强制要求传入包含 context 的 options。
   */
  constructor(
    ...args: undefined extends TContext
      ? [options?: ActionQueueOptions<TContext>]
      : [options: ActionQueueOptions<TContext> & { context: TContext }]
  );

  /** 当前绑定的共享上下文 */
  readonly context: TContext;

  /** 配置的最大历史容量（默认 Infinity） */
  readonly maxHistory: number;

  /** 是否存在可撤销的历史动作（undoStack.length > 0） */
  readonly canUndo: boolean;

  /** 是否存在可重做的历史动作（redoStack.length > 0） */
  readonly canRedo: boolean;

  /** 当前可撤销步数 */
  readonly undoCount: number;

  /** 当前可重做步数 */
  readonly redoCount: number;

  /** 栈顶待撤销命令的 label（无则为 undefined） */
  readonly undoLabel: string | undefined;

  /** 栈顶待重做命令的 label（无则为 undefined） */
  readonly redoLabel: string | undefined;

  /** 当前是否处于活跃事务或手动批处理录制中 */
  readonly isBatching: boolean;

  /** 获取当前不可变状态快照 */
  getSnapshot(): ActionQueueSnapshot;

  /**
   * 订阅队列状态变化（栈增删、清空、批处理状态切换时触发）。
   * @returns 取消订阅函数 () => void
   */
  subscribe(listener: ActionQueueListener): () => void;

  /**
   * 串行执行一个正向命令并记录至历史栈（若当前处于手动 beginBatch 期间，则记录至当前批次缓冲）。
   * @returns 命令 execute(context) 的返回值
   */
  execute<TResult = void>(command: ActionCommand<TContext, TResult>): Promise<TResult>;

  /**
   * 【推荐】在独占串行锁保护下执行一个原子作用域事务：
   * - 闭包内通过 tx.execute(...) 执行的多个子命令即时生效，闭包成功返回时打包为单个 CompositeCommand 入栈并清空 redoStack；
   * - 若闭包内产生 0 个有效子命令，不向 undoStack 压入空节点，也不清空原有 redoStack；
   * - 若闭包抛出异常，自动将本事务内已执行成功的子命令按逆序逐一执行 undo(context) 回滚，随后向上抛出异常（回滚自身也报错时抛出 AggregateError）。
   */
  transaction<T>(
    fn: (tx: ActionTransaction<TContext>) => T | Promise<T>,
    options?: BatchOptions
  ): Promise<T>;

  /**
   * 开启一层手动批处理（支持嵌套调用，适用于 pointerdown -> pointermove -> pointerup 跨事件帧录制）
   */
  beginBatch(options?: BatchOptions): Promise<void>;

  /**
   * 提交当前最内层手动批处理：
   * - 若嵌套深度归零且包含子命令，生成 CompositeCommand 压入 undoStack 并清空 redoStack；
   * - 若当前未处于手动批处理中，抛出 Error。
   */
  commitBatch(): Promise<void>;

  /**
   * 中止并回滚当前最内层手动批处理：
   * - 将该层批次内已执行的子命令按逆序逐一 await undo(context) 撤销副作用并丢弃，递减批次深度；
   * - 若当前未处于手动批处理中，抛出 Error。
   */
  abortBatch(): Promise<void>;

  /**
   * 撤销栈顶动作：
   * - 若存在未提交的手动批处理（beginBatch），先自动逐层 commitBatch 封包后再执行撤销；
   * - 若无动作可撤销，返回 false；成功撤销并将该命令移入 redoStack 后返回 true。
   */
  undo(): Promise<boolean>;

  /**
   * 重做栈顶动作：
   * - 若存在未提交的手动批处理（beginBatch），先自动逐层 commitBatch 封包后再执行重做；
   * - 若无动作可重做，返回 false；成功执行命令 execute(context) 并移回 undoStack 后返回 true。
   */
  redo(): Promise<boolean>;

  /**
   * 清空 undoStack 与 redoStack（若处于手动批处理中，直接丢弃未提交批次缓冲并重置批次深度，不触发逆向 undo）。
   */
  clear(): Promise<void>;
}
```

---

## 3. 核心状态流转与细节语义

### 3.1 双栈与合并（Coalescing）执行流水线

```mermaid
flowchart TD
    Start["调用 execute(cmd)"] --> Lock["进入 FIFO 异步串行队列"]
    Lock --> Run["await cmd.execute(context)"]
    Run -->|"抛异常"| Rethrow["保持双栈不变，向上抛错"]
    Run -->|"成功"| CheckScope{"当前在批次/事务内?"}

    CheckScope -->|"否 (顶层)"| ClearRedo["清空 redoStack"]
    ClearRedo --> TryMergeTop{"undoStack 栈顶存在且<br/>top.merge?.(cmd) === true?"}
    TryMergeTop -->|"是"| Merged["栈顶原地吸收，不新增节点"]
    TryMergeTop -->|"否"| PushStack["压入 undoStack<br/>(若超出 maxHistory 则淘汰栈底)"]
    Merged --> Notify["触发 subscribe 监听器并返回结果"]
    PushStack --> Notify

    CheckScope -->|"是 (批次缓冲)"| TryMergeBatch{"当前批次栈顶存在且<br/>batchTop.merge?.(cmd) === true?"}
    TryMergeBatch -->|"是"| BatchMerged["批次栈顶原地吸收"]
    TryMergeBatch -->|"否"| BatchPush["追加至当前层批次缓冲"]
    BatchMerged --> ReturnRes["返回结果 (待顶层提交时统一入栈与通知)"]
    BatchPush --> ReturnRes
```

> **单元素复合优化**：在 `transaction` 或 `commitBatch` 封包时，若一个批次仅包含 **1 个子命令** 且未指定自定义 `options.label`（或子命令自身已有 `label`），可直接将该子命令压栈（或包裹为 `CompositeCommand` 赋予新 `label`），行为上正逆向均等价。为保持类型可预测性，统一封装为 `CompositeCommand`（当配置了 `options.label` 或子命令数 `>= 2` 时）或当子命令数 `=== 1 && !options?.label` 时直接压入该单命令均可，推荐：**子命令数 `=== 1 && !options?.label` 直接压入原命令（保留其后续继续参与 `merge` 的能力！），否则封装为 `CompositeCommand`**。

### 3.2 异常原子性与 `undo` / `redo` 失败保护

1. **单命令 `undo()` / `redo()` 失败不丢栈**：
   - `undo()` 时先读取 `undoStack` 栈顶命令 `cmd` 执行 `await cmd.undo(context)`；**仅当 `cmd.undo` 正常完成**后，才将 `cmd` 从 `undoStack` 弹出并推入 `redoStack`。若 `cmd.undo` 抛错，`cmd` 仍留在 `undoStack` 栈顶并将错误抛出。
   - `redo()` 同理：仅当 `await cmd.execute(context)` 正常完成后，才将 `cmd` 从 `redoStack` 移回 `undoStack`。
2. **事务 `transaction` 回滚异常聚合**：
   - 若事务闭包抛出 `originalError`，队列按逆序依次对本层已成功执行的子命令调用 `await subCmd.undo(context)`；
   - 回滚期间即便某个 `subCmd.undo` 也抛错，仍应**尽力继续回滚更早的子命令**，收集所有回滚错误 `rollbackErrors`；
   - 若 `rollbackErrors.length > 0`，最终抛出 `new AggregateError([originalError, ...rollbackErrors], 'Transaction failed and encountered errors during rollback')`；否则直接抛出 `originalError`。
3. **`transaction` 闭包内误调外层 `queue` 的死锁防护**：
   - 由于 `transaction(fn)` 持有外层串行锁直至 `fn` 返回，若用户在 `fn` 内部误写了 `await queue.execute(...)`（而非规范要求的 `await tx.execute(...)`），单纯等待串行锁将导致永久死锁。
   - *防护要求*：可通过简单的说明性文档引导使用 `tx.execute`；注意不可仅用布尔值粗暴拒绝所有外部调用，因为事务异步 `await` 期间来自 UI 其他组件的真实外部并发调用确实需要正常在串行锁外排队等待。

---

## 4. `v1.x` 至 `v2.0` 迁移对照表

| 维度 | `v1.x` 旧契约 | `v2.0` 新契约 |
| :--- | :--- | :--- |
| **构造方式** | `new ActionQueue(params)`（无参数也需传 `{}`） | `new ActionQueue()` 或 `new ActionQueue({ context, maxHistory })` |
| **动作定义** | 继承 `abstract class Action` 并实现 `exec` + `revertAction()` | 实现轻量接口 `ActionCommand<TContext, TResult>`（`{ label?, execute, undo, merge? }`） |
| **复合动作类** | `new ActionList({ queue: [...] })` | `new CompositeCommand([...], label?)` |
| **执行方法** | `await queue.exec(action)`（返回 `void`） | `const res = await queue.execute(cmd)`（透传命令返回值） |
| **事务/宏录制** | `startRecording()` / `stopRecording()`（无异常回滚、无嵌套） | `await queue.transaction(async (tx) => { ... })`（自动异常逆序回滚 + 嵌套）及 `beginBatch` / `commitBatch` / `abortBatch` |
| **历史存储与状态** | 单一追加数组 `queue.queue` / `queue.length`（无上限） | 标准双栈，`canUndo` / `canRedo` / `undoCount` / `redoCount` / `undoLabel` / `redoLabel` / `maxHistory` / `subscribe` |

---

## 5. 必测验收场景清单（Test Matrix for Implementation）

实施侧在编写 `source/test/action-queue.spec.ts` 时，必须完整覆盖以下 10 项场景：
1. **基础双栈生命周期**：空栈 `undo()` / `redo()` 返回 `false`；多步 `execute` -> 连续 `undo` -> 连续 `redo` -> 撤销一半后执行新 `execute` 验证 `redoStack` 立即清空（分叉时间线），以及 `execute` 返回值透传。
2. **上下文类型注入**：验证无参 `new ActionQueue()` 与带强类型上下文 `new ActionQueue<Doc>({ context: doc })` 的读写正确性。
3. **`maxHistory` 容量裁剪与参数校验**：设置 `maxHistory: 3` 连续压入 5 个动作，最多只能 `undo` 最近 3 步；`maxHistory: 0` 时动作正常执行但不入栈；非法负数/`NaN`/小数构造时抛 `RangeError`。
4. **`merge` 微操作合并（Coalescing）**：模拟滑块连续输入 `1 -> 2 -> 3`（同目标合并）后接一个异构动作 `B`：验证 `undoCount === 2`，两次 `undo` 依次回退 `B` 和直接从 `3` 回到初始 `0`。
5. **作用域事务 `transaction` 正常与空事务**：`tx.execute` 多步子动作即时生效，提交后合并为 1 步历史（`undo` 时严格逆序，`redo` 时严格正序）；空事务不污染历史也不清空既有 `redoStack`。
6. **嵌套事务与异常自动回滚**：
   - 顶层 `transaction` 第 3 步抛错，验证前 2 步自动逆序 `undo` 回滚，且原有 `undoStack`/`redoStack` 不变；
   - 父事务内嵌套子 `tx.transaction`：子事务抛错被父事务 `try/catch` 捕获时，仅子事务回滚，父事务其余步骤仍可正常提交；
   - 事务失败且回滚过程也抛错时，验证抛出 `AggregateError` 且 `errors[0]` 为原始错误。
7. **手动批处理 `beginBatch` / `commitBatch` / `abortBatch`**：验证跨步嵌套批处理、中途 `abortBatch` 逆序撤销当前层副作用、以及未 `commitBatch` 时直接调 `undo()` 自动先封包再撤销。
8. **FIFO 异步串行安全**：注入带延迟（如 `setTimeout`）的异步命令，同步连发 `[execute(A), execute(B), undo(), redo()]`（不逐个 `await` 发起，最后 `Promise.all`），验证执行时序严格串行无状态撕裂，且在 `transaction` 异步等待期间外部并发调用的 `queue.execute(C)` 会排在事务提交之后执行。
9. **单步执行/撤销抛错保护**：`execute` 抛错不清空已有 `redoStack`；`undo` 内部抛错时该命令仍保留在 `undoStack` 栈顶可重试。
10. **状态快照与 `subscribe` 订阅**：验证 `getSnapshot()` 各字段（含 `undoLabel` / `redoLabel` / `isBatching`）、状态变更触发监听回调及退订函数生效。
