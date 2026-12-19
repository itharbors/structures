# 模块设计规范：对象回收池（`ObjectRecycler` v2.0）

- **规范状态**：v2.0 已定稿（Ready for Implementation）
- **关联决策**：[ADR-0005](../adr/0005-l1-containers-and-v2-packaging.md)
- **对应源码路径**：`source/lib/object-recycler.ts`
- **对应测试路径**：`source/test/object-recycler.spec.ts`
- **子路径导出**：`@itharbors/structures/object-recycler`
- **架构层级**：L1（基础容器与内存层）
- **内部依赖**：无

---

## 1. 设计目标与核心不变量

通过非侵入式工厂与生命周期钩子复用高频短生命周期对象（如几何向量、矩阵、渲染命令节点、事件上下文），消除重复内存分配与 GC 抖动，同时防止空闲池无限膨胀与重复归还引发的脏引用事故。

### 核心不变量（Invariants）
1. **在池唯一性与 `O(1)` 幂等归还不变量**：
   - 空闲池内部同时维护后进先出栈（`pool: T[]`，保证热缓存局部性）与哈希集合（`pooledSet: Set<T>`）；
   - 任意时刻 `pool.length === pooledSet.size <= maxSize`；
   - 对当前已在 `pooledSet` 中的对象再次调用 `release(item)` 时，**必须在 `O(1)` 时间内直接幂等返回 `false`**，严禁重复入栈，也严禁再次触发 `reset` 或 `dispose` 钩子。
2. **即时清理与上限淘汰不变量**：
   - 活跃对象首次调用 `release(item)` 时，**立即**执行 `reset?.(item)` 剥离业务外部引用（避免外部大对象被空闲池间接持有）；
   - 若归还时 `availableCount >= maxSize`（池已满，或 `maxSize === 0`），该对象不进入空闲池，立即执行 `dispose?.(item)` 并返回 `false` 交由 GC 回收。

---

## 2. 公开类型与 API 契约

### 2.1 配置选项类型

```ts
export interface ObjectRecyclerOptions<T extends object> {
  /**
   * 必选：空闲池为空（或预热）时创建新对象实例的工厂函数。
   * 若未提供函数，构造时抛出 TypeError。
   */
  create(): T;

  /**
   * 可选：活跃对象通过 release(item) 归还时触发的重置钩子（用于清理脏字段与外部引用）。
   */
  reset?(item: T): void;

  /**
   * 可选：对象被池彻底放弃（归还时超出 maxSize 淘汰，或调用 clear() 清空池）时触发的销毁钩子。
   */
  dispose?(item: T): void;

  /**
   * 空闲池允许缓存的最大对象数（>= 0 的整数或 Infinity，默认 Infinity）。
   * 若传入负数、小数或 NaN，构造时抛出 RangeError。
   */
  maxSize?: number;

  /**
   * 构造期立即预创建并放入空闲池的对象数量（>= 0 的整数，默认 0）。
   * - 若传入负数、小数、NaN、Infinity，或 preallocate > maxSize，构造时抛出 RangeError；
   * - 注意：预热阶段调用 create() 创建的全新对象直接入池，不触发 reset。
   */
  preallocate?: number;
}
```

### 2.2 `ObjectRecycler` 类公开签名

```ts
export class ObjectRecycler<T extends object> {
  constructor(options: ObjectRecyclerOptions<T>);

  /** 当前空闲池中可立即复用的对象数量 */
  readonly availableCount: number;

  /** 空闲池最大缓存容量上限 */
  readonly maxSize: number;

  /** 自实例创建以来累计调用 create() 生成的对象总数（单调递增，clear 不归零，用于观测命中率） */
  readonly totalCreated: number;

  /**
   * 获取一个可用对象：
   * - 若 availableCount > 0：按 LIFO 顺序弹出最近归还的空闲对象并从在池集合移除后返回；
   * - 若 availableCount === 0：调用 create() 创建新对象（totalCreated + 1）并返回。
   */
  acquire(): T;

  /**
   * 归还对象至空闲池：
   * - 若该对象当前已在空闲池中：O(1) 幂等忽略并返回 false（不触发 reset / dispose）；
   * - 否则先调用 reset?.(item)：
   *   - 若 availableCount < maxSize：压入空闲池并返回 true；
   *   - 若 availableCount >= maxSize：不入池，调用 dispose?.(item) 并返回 false。
   */
  release(item: T): boolean;

  /**
   * 按需向空闲池预热补充至多 count 个新对象（受剩余可用容量 maxSize - availableCount 封顶）：
   * - count 必须为 >= 0 的整数（否则抛 RangeError）；
   * - 若工厂 create() 返回了已存在于池中的同一对象引用（异常工厂防护），不重复入池；
   * @returns 本次实际新入池的对象数量
   */
  preallocate(count: number): number;

  /**
   * 清空空闲池：对当前池内所有空闲对象依次调用 dispose?.(item)，并清空内部栈与在池集合（availableCount 归 0）。
   */
  clear(): void;
}
```

---

## 3. 对象生命周期流转

```mermaid
stateDiagram-v2
    [*] --> Pooled: preallocate (create())
    [*] --> Active: acquire() [池空 -> create()]
    Pooled --> Active: acquire() [LIFO pop]
    Active --> Pooled: release(item) [availableCount < maxSize -> reset?() + return true]
    Active --> Disposed: release(item) [availableCount >= maxSize -> reset?() + dispose?() + return false]
    Pooled --> Pooled: release(同一在池实例) [O(1) 幂等跳过 -> return false]
    Pooled --> Disposed: clear() [dispose?()]
    Disposed --> [*]
```

---

## 4. `v1.x` 至 `v2.0` 迁移对照表

| 维度 | `v1.x` 旧契约 | `v2.0` 新契约 |
| :--- | :--- | :--- |
| **泛型约束** | `T extends { initialize(): void, destroy?(): void }` | `T extends object`（零侵入，支持纯数据字面量 `{ x, y }`） |
| **构造配置** | `{ generate(): T }` | `{ create, reset?, dispose?, maxSize?, preallocate? }` |
| **借出 / 归还方法** | `acquireObject()` / `recycleObject(obj)` | `acquire()` / `release(obj): boolean` |
| **重复归还行为** | `O(n)` `indexOf` 查重，但仍会重复执行 `obj.destroy()` | `O(1)` `Set` 查重，严格幂等返回 `false`，不重复执行钩子 |
| **容量治理与预热** | 无上限、无预热、无清空 | `maxSize`、`preallocate`、`clear()`、`availableCount`、`totalCreated` |

---

## 5. 必测验收场景清单（Test Matrix for Implementation）

1. **参数校验完备性**：校验非法 `create` 抛 `TypeError`；非法 `maxSize`（`-1`、`1.5`、`NaN`）与非法 `preallocate`（`-1`、`1.5`、`NaN`、`Infinity`、以及 `preallocate > maxSize`）抛 `RangeError`；`preallocate(count)` 方法传入非法参数抛 `RangeError`。
2. **非侵入式纯对象 LIFO 复用与 `totalCreated` 统计**：池化普通对象 `{ x: number, y: number }`，借出 A、B，依次归还 A、B，再次借出严格先拿到 B 再拿到 A（LIFO），验证 `totalCreated === 2` 且 `reset` 精确在每次有效 `release` 时触发。
3. **`O(1)` 重复归还严格幂等**：对同一对象连续调用两次 `release(obj)`，第一次返回 `true`（`reset` 触发 1 次），第二次返回 `false`（`availableCount` 不增加，`reset` 与 `dispose` 均不额外触发）。
4. **`maxSize` 上限淘汰与 `maxSize: 0` 退化**：配置 `maxSize: 1`，归还第 1 个对象入池返回 `true`，归还第 2 个对象触发 `reset` + `dispose` 并返回 `false`；`maxSize: 0` 时所有归还均触发 `reset` + `dispose` 并返回 `false`。
5. **构造预热与运行期 `preallocate(count)` 封顶**：构造 `{ maxSize: 5, preallocate: 2 }` 验证初始 `availableCount === 2, totalCreated === 2`；运行期再调 `preallocate(10)` 受剩余容量封顶实际仅创建并返回 `3`（`availableCount === 5`）；以及异常工厂返回重复引用时的防重保护。
6. **`clear()` 销毁释放**：池内有多个对象时调用 `clear()`，验证每个在池对象均触发 1 次 `dispose`，且 `availableCount === 0`（`totalCreated` 保持累计值不变）。
