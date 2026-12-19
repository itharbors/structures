# 模块设计规范：强类型事件总线（`EventEmitter` v2.0）

- **规范状态**：v2.0 已定稿（Ready for Implementation）
- **关联决策**：[ADR-0004](../adr/0004-event-emitter-and-task-manager-v2.md)
- **对应源码路径**：`source/lib/event.ts`
- **对应测试路径**：`source/test/event.spec.ts`
- **架构层级**：L2（通信原语层）
- **内部依赖**：无（纯标准 ECMAScript，跨 Node.js 与浏览器）

---

## 1. 设计目标与核心不变量

提供零依赖、无原型链污染、编译期强类型推导的同步/异步通用事件总线与钩子分发器，既可独立使用，也可作为上层编排器（如 `TaskManager`）的事件基类。

### 核心不变量（Invariants）
1. **快照派发不变量（Snapshot Isolation）**：单次 `emit` 或 `emitParallel` 触发的监听器集合在派发开始瞬间即确定（`once` 监听器在任何回调执行前已从活跃注册表摘除）。回调执行期间新增或移除监听器仅对**下一次**派发生效，绝不导致当前轮次出现漏触发或重复触发。
2. **去重幂等不变量**：同一事件键 `event` 下，相同的函数引用 `fn` 至多存在一条注册记录（若已作为 `once` 注册，后续以 `on` 注册同一 `fn` 则升级为持久监听；若已作为持久 `on` 注册，重复调用 `on` 或 `once` 保持现有注册位置不变）。
3. **资源零泄漏不变量**：`waitFor` 无论因事件命中、超时（`timeout`）还是外部信号取消（`signal`）而结束，其临时注册的事件监听器、定时器与 `abort` 监听器必须 100% 同步清理。

---

## 2. 公开类型与 API 契约

### 2.1 事件映射与配置类型

```ts
/**
 * 默认通用事件映射表：键支持 string | symbol，值为任意函数签名
 */
export type DefaultEventMap = Record<string | symbol, (...args: any[]) => any>;

/**
 * 监听器函数类型：
 * - 当事件声明返回 void 时，兼容简写箭头函数（如 () => arr.push(x)）与 async () => void；
 * - 当事件声明具体非 void 返回类型时，严格校验同步或异步 Promise 返回值类型。
 */
export type EventListener<F extends (...args: any[]) => any> =
  [ReturnType<F>] extends [void]
    ? ((...args: Parameters<F>) => void) | ((...args: Parameters<F>) => Promise<void>)
    : (...args: Parameters<F>) => ReturnType<F> | Promise<Awaited<ReturnType<F>>>;

export interface EventEmitterOptions {
  /**
   * 可选监听器异常处理器：
   * - 未提供（默认）时：emit / emitParallel 中监听器抛错将直接向上 reject；
   * - 提供时：捕获单个监听器异常并调用 onError(error, event)，继续执行其余监听器。
   */
  onError?: (error: unknown, event: string | symbol) => void;
}

export interface WaitForOptions<TArgs extends any[] = any[]> {
  /** 等待超时毫秒数（正有限数；超时后自动清理监听器并 reject EventTimeoutError） */
  timeout?: number;
  /** 外部取消信号（已取消或等待期间取消时自动清理监听器并 reject EventAbortError） */
  signal?: AbortSignal;
  /** 可选参数过滤谓词：仅当返回 true 时才命中并 resolve，否则继续等待下一次事件 */
  filter?: (...args: TArgs) => boolean;
}
```

### 2.2 结构化错误类型

| 错误类名 | 触发条件 | 关键附加属性 |
| :--- | :--- | :--- |
| `EventTimeoutError` | `waitFor(event, { timeout })` 在指定毫秒内未命中满足条件的事件 | `event: string \| symbol`, `timeout: number` |
| `EventAbortError` | `waitFor(event, { signal })` 被外部 `AbortSignal` 取消 | `event: string \| symbol`, `cause?: unknown`（透传 `signal.reason`） |

### 2.3 `EventEmitter` 类公开签名

```ts
export class EventEmitter<T extends Record<keyof T, (...args: any[]) => any> = DefaultEventMap> {
  constructor(options?: EventEmitterOptions);

  /**
   * 注册持久事件监听器（防重幂等，无控制台警告噪音）。
   * @returns 一键取消该监听的闭包 () => void
   */
  on<K extends keyof T & (string | symbol)>(
    event: K,
    listener: EventListener<T[K]>
  ): () => void;

  /**
   * 注册一次性事件监听器（首次被派发命中前自动摘除）。
   * @returns 一键取消该监听的闭包 () => void
   */
  once<K extends keyof T & (string | symbol)>(
    event: K,
    listener: EventListener<T[K]>
  ): () => void;

  /**
   * 移除监听器：
   * - 传入 listener 时：精确移除该事件下的对应函数引用；
   * - 未传 listener 时：移除该事件下的全部监听器。
   */
  off<K extends keyof T & (string | symbol)>(
    event: K,
    listener?: EventListener<T[K]>
  ): void;

  /**
   * 清空监听器：
   * - 传入 event 时：清空该事件的全部监听器；
   * - 不传参数时：清空所有事件的全部监听器。
   */
  clear<K extends keyof T & (string | symbol)>(event?: K): void;

  /**
   * 查询当前已注册的监听器数量：
   * - 传入 event 时：返回该事件下的监听器数；
   * - 不传参数时：返回实例中所有事件的监听器总数。
   */
  listenerCount<K extends keyof T & (string | symbol)>(event?: K): number;

  /**
   * 判断指定事件当前是否存在至少一个监听器
   */
  hasListeners<K extends keyof T & (string | symbol)>(event: K): boolean;

  /**
   * 【串行派发】按注册顺序依次执行并 await 每个监听器。
   * @returns 所有成功执行监听器的返回值数组（按注册顺序排列）
   */
  emit<K extends keyof T & (string | symbol)>(
    event: K,
    ...args: Parameters<T[K]>
  ): Promise<Awaited<ReturnType<T[K]>>[]>;

  /**
   * 【并行派发】并发启动所有监听器并通过 Promise.all 收集结果。
   * @returns 所有成功执行监听器的返回值数组（按注册顺序排列）
   */
  emitParallel<K extends keyof T & (string | symbol)>(
    event: K,
    ...args: Parameters<T[K]>
  ): Promise<Awaited<ReturnType<T[K]>>[]>;

  /**
   * 等待指定事件下一次（满足 filter 条件）触发，返回事件参数元组 Promise。
   */
  waitFor<K extends keyof T & (string | symbol)>(
    event: K,
    options?: WaitForOptions<Parameters<T[K]>>
  ): Promise<Parameters<T[K]>>;
}
```

---

## 3. 核心派发与细节语义

1. **内部存储结构**：
   使用 `Map<string | symbol, ListenerRecord[]>` 存储事件表。当某事件下最后一个监听器被 `off` 或 `once` 消费后，必须从 `Map` 中 `delete(event)` 移除空数组键，保持内存紧凑。
2. **监听器调用上下文（`this`）**：
   统一以无绑定普通函数调用 `listener(...args)`（或绑定实例 `listener.apply(this, args)` 均可，推荐 `listener.apply(this, args)` 以保持与子类方法监听的兼容性）。
3. **异常隔离（`onError`）精确语义**：
   - **未配置 `onError`**：`emit` 遇到第 `i` 个监听器抛错（同步 throw 或返回 rejected Promise）时立即中止后续第 `i+1...` 个监听器并向上抛出该错误；`emitParallel` 已全部同步发起，按 `Promise.all` 语义以首个错误 reject。
   - **已配置 `onError`**：`emit` 与 `emitParallel` 为每个监听器单独捕获错误，调用 `onError(err, event)`，跳过该失败项的返回值，其余监听器照常完成并返回成功项的结果数组。
4. **`waitFor` 边界校验**：
   - 若调用 `waitFor` 时 `options.signal?.aborted === true`，无需注册监听器，立即返回 rejected `EventAbortError`；
   - 若 `options.timeout !== undefined` 且 `!(options.timeout > 0 && Number.isFinite(options.timeout))`，同步或立即以 `RangeError` 拒绝；
   - 当 `options.filter` 返回 `false` 时，内部监听器必须**保持存活**继续等待下一次 `emit`，而非像单次 `once` 一样提前失效。

---

## 4. `v1.x` 至 `v2.0` 迁移对照表

| 维度 | `v1.x` 旧契约 | `v2.0` 新契约 |
| :--- | :--- | :--- |
| **泛型事件表格式** | `{ evt: { params: [string]; result: boolean } }` | `{ evt: (a: string) => boolean }`（函数签名直写） |
| **订阅 / 一次性订阅** | `addListener` / `addOnceListener`（返回 `void`，重复时 `console.error`） | `on` / `once`（返回 `() => void` 退订函数，静默幂等去重） |
| **取消订阅** | `removeListener(action, handle)` | `off(event, listener?)` 或直接调用 `on/once` 返回的闭包 |
| **派发与返回值** | `await emit(action, ...args)`（返回 `void`） | `const results = await emit(...)`（串行）与 `await emitParallel(...)`（并行） |
| **单次事件等待** | 无 | `const [arg1] = await bus.waitFor('evt', { timeout, signal, filter })` |
| **异常处理** | 硬编码 `console.error` 静默吞错 | 默认向上抛错；支持构造注入 `{ onError }` 开启异常隔离 |

---

## 5. 必测验收场景清单（Test Matrix for Implementation）

1. **强类型订阅、退订与 `symbol` 事件键**：验证 `on` / `once` 返回闭包退订、`off(event, fn)`、`off(event)`、`clear(event)`、`clear()`、`listenerCount` / `hasListeners`、以及 `Symbol('evt')` 与 `'toString'` / `'constructor'` 键无原型冲突。
2. **重复注册幂等性**：同一函数引用重复 `on` 只触发 1 次；先 `once(e, fn)` 再 `on(e, fn)` 升级为持久监听（连续 `emit` 两次均触发）。
3. **快照派发安全性**：监听器 `L1` 在执行过程中调用 `off(e, L1)` 和 `off(e, L2)` 及 `on(e, L4)`：验证当轮 `[L1, L2, L3]` 完整按序触发且 `L4` 仅在下一轮触发；`once` 监听器内部递归 `emit` 自身事件不会二次重入。
4. **`emit`（串行）vs `emitParallel`（并行）与返回值收集**：用异步延迟监听器验证 `emit` 严格串行耗时累加、`emitParallel` 并发执行耗时取最大，且两者返回值数组均严格按注册顺序排列。
5. **异常默认上抛 vs `onError` 隔离**：未配 `onError` 时抛错阻断后续并 reject；配置 `onError` 时记录错误、后续监听器照常执行并返回成功监听器的结果子集。
6. **`waitFor` 全分支**：正常命中返回参数元组、`filter` 过滤掉不匹配事件直到命中匹配事件、`timeout` 超时抛 `EventTimeoutError`、预先 aborted 或等待中途 abort 的 `AbortSignal` 抛 `EventAbortError`，且结束后 `listenerCount(event) === 0` 无泄漏。
