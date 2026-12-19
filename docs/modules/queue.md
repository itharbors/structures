# 模块设计规范：环形队列与双端队列（`Queue` & `Deque` v2.0）

- **规范状态**：v2.0 已定稿（Ready for Implementation）
- **关联决策**：[ADR-0005](../adr/0005-l1-containers-and-v2-packaging.md)
- **对应源码路径**：`source/lib/queue.ts`
- **对应测试路径**：`source/test/queue.spec.ts`
- **子路径导出**：`@itharbors/structures/queue`
- **架构层级**：L1（基础容器与内存层）
- **内部依赖**：无

---

## 1. 设计目标与核心不变量

基于 **2 的幂次容量自动扩容环形数组（Power-of-Two Ring Buffer）**，提供兼具极致吞吐量、连续内存缓存友好性与零 V8 字典退化的双端队列 `Deque<T>` 与标准先进先出（FIFO）队列 `Queue<T>`。

### 核心不变量（Invariants）
1. **2 的幂次容量与位掩码寻址不变量**：
   - 底层环形数组容量 `capacity` 恒为 `>= 4` 的 2 的整数次幂（`capacity = 2^k`），掩码 `mask = capacity - 1`；
   - 逻辑下标 `i`（`0 <= i < size`）对应的物理槽位恒为 `(head + i) & mask`，避免昂贵的求模 `%` 运算与负数取余分支。
2. **零悬空引用不变量（GC Safety）**：
   - 每次元素出队（`popFront` / `popBack` / `dequeue`）时，被腾空的底层数组物理槽位**必须立即显式覆写为 `undefined`**；
   - 调用 `clear()` 时直接重新分配初始基准容量数组并归零 `head` 与 `size`，确保大流量峰值过后的旧对象引用与超大缓冲区内存均可被垃圾回收器立即回收。
3. **均摊 `O(1)` 复杂度不变量**：
   - 当 `size === capacity` 继续入队时，底层容量翻倍（`capacity * 2`）并按逻辑顺序线性重排至新数组 `[0 ... size - 1]`，重置 `head = 0`，单次入队与出队时间复杂度恒为严格均摊 `O(1)`。

---

## 2. 公开类型与 API 契约

### 2.1 配置与公共接口

```ts
export interface QueueOptions {
  /**
   * 期望的初始容量提示（正整数 >= 1，默认 16）。
   * 内部自动向上取整至 >= 4 的最小 2 的幂（如 1..4 -> 4，5..8 -> 8，16 -> 16）；
   * 若传入 <= 0、小数、NaN 或 Infinity，抛出 RangeError。
   */
  initialCapacity?: number;
}

/** 标准 FIFO 队列结构契约 */
export interface QueueLike<T> extends Iterable<T> {
  /** 当前队列中的元素数量 */
  readonly size: number;
  /** 队列是否为空（size === 0） */
  readonly isEmpty: boolean;
  /** 向队尾追加元素，支持链式调用 */
  enqueue(item: T): this;
  /** 移除并返回队首元素；队列为空时返回 undefined */
  dequeue(): T | undefined;
  /** 查看队首元素但不移除；队列为空时返回 undefined */
  peek(): T | undefined;
  /** 清空所有元素并重置底层缓冲区至初始基准容量 */
  clear(): void;
  /** 按从队首到队尾顺序导出新数组 */
  toArray(): T[];
}
```

### 2.2 双端队列 `Deque<T>` 公开签名

```ts
export class Deque<T> implements Iterable<T> {
  /**
   * @param iterable 可选初始元素可迭代对象（按迭代顺序依次从队尾入队；传 null/undefined 等价于空队列）
   * @param options 可选容量配置
   */
  constructor(iterable?: Iterable<T> | null, options?: QueueOptions);

  /** 当前元素数量 */
  readonly size: number;

  /** 是否为空（size === 0） */
  readonly isEmpty: boolean;

  /** 当前底层环形数组物理容量（恒为 >= 4 的 2 的幂） */
  readonly capacity: number;

  /** 向队尾追加元素（均摊 O(1)），返回 this */
  pushBack(item: T): this;

  /** 向队首前置插入元素（均摊 O(1)），返回 this */
  pushFront(item: T): this;

  /** 移除并返回队首元素（O(1)）；为空时返回 undefined */
  popFront(): T | undefined;

  /** 移除并返回队尾元素（O(1)）；为空时返回 undefined */
  popBack(): T | undefined;

  /** 查看队首元素但不移除（O(1)）；为空时返回 undefined */
  peekFront(): T | undefined;

  /** 查看队尾元素但不移除（O(1)）；为空时返回 undefined */
  peekBack(): T | undefined;

  /**
   * 按相对逻辑下标 O(1) 随机读取元素（对齐 Array.prototype.at 语义）：
   * - 0 <= index < size：从队首向队尾索引；
   * - -size <= index < 0：从队尾向队首反向索引（如 -1 等价于 peekBack()）；
   * - 越界或非整数（如小数、NaN、Infinity）返回 undefined。
   */
  at(index: number): T | undefined;

  /** O(1) 清空全部元素并将底层缓冲区重置回构造时的初始容量 */
  clear(): void;

  /** 按从队首到队尾顺序拷贝返回新数组 T[] */
  toArray(): T[];

  /** 按从队首到队尾顺序生成标准迭代器（支持 for...of 与 [...deque]） */
  [Symbol.iterator](): IterableIterator<T>;
}
```

### 2.3 标准先进先出队列 `Queue<T>` 公开签名

`Queue<T>` 提供专注、语义纯粹的 FIFO 接口（内部可组合委托 `Deque<T>` 以共享同一套环形缓冲引擎）：

```ts
export class Queue<T> implements QueueLike<T> {
  constructor(iterable?: Iterable<T> | null, options?: QueueOptions);

  /** 当前元素数量 */
  readonly size: number;

  /** 是否为空（size === 0） */
  readonly isEmpty: boolean;

  /** 当前底层环形数组物理容量 */
  readonly capacity: number;

  /** 向队尾追加元素（均摊 O(1)），返回 this */
  enqueue(item: T): this;

  /** 移除并返回队首元素（O(1)）；为空时返回 undefined */
  dequeue(): T | undefined;

  /** 查看队首元素但不移除（O(1)）；为空时返回 undefined */
  peek(): T | undefined;

  /** O(1) 清空全部元素并将底层缓冲区重置回构造时的初始容量 */
  clear(): void;

  /** 按从队首到队尾顺序拷贝返回新数组 T[] */
  toArray(): T[];

  /** 按从队首到队尾顺序生成标准迭代器 */
  [Symbol.iterator](): IterableIterator<T>;
}
```

---

## 3. 复杂度与 `v1.x -> v2.0` 迁移对照

### 3.1 时间复杂度汇总

| 操作 | `Queue<T>` / `Deque<T>` | `v1.x ArrayQueue` | `v1.x ObjectQueue` |
| :--- | :--- | :--- | :--- |
| 队尾入队 / 队首入队 | **均摊 `O(1)`** | 队尾 `O(1)` / 无队首 | 队尾 `O(1)` / 无队首 |
| 队首出队 / 队尾出队 | **严格 `O(1)`** | 队首 **`O(n)`** | 队首 `O(1)`（伴随字典退化） |
| 随机索引 `at(i)` | **严格 `O(1)`** | 不支持 | 不支持 |
| `clear()` | **严格 `O(1)`** | `O(1)` | `O(n)` |

### 3.2 `v1.x` 至 `v2.0` 迁移对照表

| 维度 | `v1.x` 旧契约 | `v2.0` 新契约 |
| :--- | :--- | :--- |
| **导出类名** | `ObjectQueue`, `ArrayQueue` | `Queue`（FIFO）, `Deque`（双端）, `QueueLike`（接口） |
| **长度与判空** | 方法调用 `queue.size()` / `queue.isEmpty()` | 只读属性 `queue.size` / `queue.isEmpty` |
| **入队返回值** | `void` | `this`（支持链式 `q.enqueue(1).enqueue(2)`） |
| **迭代与快照** | 不支持 | 原生 `[Symbol.iterator]`（`for...of`）与 `toArray()` |

---

## 4. 必测验收场景清单（Test Matrix for Implementation）

1. **初始容量归一化与非法参数校验**：默认 `capacity === 16`；`initialCapacity: 1 -> 4`、`5 -> 8`、`16 -> 16`；`0`、`-4`、`1.5`、`NaN`、`Infinity` 均抛 `RangeError`；支持传入数组、`Set`、生成器或 `null`/`undefined` 初始化 `Queue` 与 `Deque`。
2. **`Queue<T>` 标准 FIFO 与跨边界回绕扩容**：设置 `initialCapacity: 4`，先入队 3 个、出队 2 个（使 `head > 0`），再连续入队 6 个触发环形回绕（Wrap-around）条件下的翻倍扩容（`4 -> 8`），验证 `dequeue()`、`peek()`、`toArray()` 与 `[...queue]` 顺序 100% 严丝合缝。
3. **`Deque<T>` 双端交错操作**：交错执行 `pushFront`（触发 `head` 向左回绕至数组末尾）、`pushBack`、`popFront`、`popBack`、`peekFront`、`peekBack` 及空队列边界返回 `undefined`，验证回绕状态下双端扩容的元素顺序正确性。
4. **`Deque.at(index)` 随机访问**：覆盖正索引 `0..size-1`、负索引 `-1..-size`、越界索引（`size`、`-(size + 1)`）以及非整数（`1.2`、`NaN`、`Infinity`）返回 `undefined`。
5. **`clear()` 容量回收与复用**：扩容至大容量（如 `capacity === 64`）后调用 `clear()`，验证 `size === 0`、`isEmpty === true`、`capacity` 回落至初始基准容量，且清空后继续出入队工作正常。
6. **10 万级吞吐性能基准**：连续交替出入队 10 万次及批量入队 10 万次后全部出队，稳定在毫秒级完成。
