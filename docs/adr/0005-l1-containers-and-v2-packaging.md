# ADR-0005：L1 环形队列、非侵入式对象池与 v2.0 现代化构建导出规范

- **状态**：已采纳（Accepted）
- **日期**：2026-12-19
- **关联模块**：`Queue` / `Deque`（[modules/queue.md](../modules/queue.md)）、`ObjectRecycler`（[modules/object-recycler.md](../modules/object-recycler.md)）、构建与导出规范（[architecture.md](../architecture.md)）

---

## 1. 背景（Context）

完成 L2（`EventEmitter`）与 L3（`TaskScheduler`、`ActionQueue`、`TaskManager`）的 `v2.0` 重构后，仓库剩余两个 L1 基础容器模块与工程发布链路亟待收口：
1. **L1 队列存在性能与选型陷阱**：`1.x` 同时暴露了 `ArrayQueue`（`Array.shift()` 导致 `O(n)` 出队，10 万条基准易超时）与 `ObjectQueue`（在普通对象上频繁新增并 `delete` 数字属性，触发 V8 慢速字典模式退化且游标永不归零），且未实现 `Iterable` 迭代协议。
2. **L1 对象池侵入性过强且回收复杂度劣化**：`1.x` 的 `ObjectRecycler` 要求被池化类型必须携带 `initialize(): void` 方法，无法池化纯数据字面量或第三方结构；`recycleObject` 使用 `Array.indexOf` 做 `O(n)` 查重，重复归还已入池对象仍会误触发 `destroy()`，且缺乏 `maxSize` 容量上限导致内存峰值常驻。
3. **打包产物污染与缺乏子路径导出**：`1.x` 将 `source/test` 编译进了 `dist/test`、留有未实现的空壳 `source/lib/producer.ts`、`esbuild` 硬编码了 `--platform=node`，且 `package.json` 缺少 `"files"` 白名单、`"sideEffects": false` 与 `"exports"` 子路径按需导出。

---

## 2. 决策（Decision）

1. **以 2 的幂次环形缓冲（Ring Buffer）统一重构队列模块（`Queue<T>` & `Deque<T>`）**：
   - 废弃 `ObjectQueue` 与 `ArrayQueue`，统一提供基于自动翻倍环形数组与位掩码寻址 `(head + i) & mask` 的双端队列 `Deque<T>` 与标准 FIFO 队列 `Queue<T>`（及公共接口 `QueueLike<T>`）；
   - 实现严格均摊 `O(1)` 出入队、出队槽位即时置 `undefined` 释放 GC 引用、`O(1)` `clear()` 容量重置，以及标准 `[Symbol.iterator]()` 迭代协议。
2. **重构 `ObjectRecycler<T>` 为非侵入式、`O(1)` 幂等去重对象池**：
   - 采用配置式外部钩子 `{ create, reset?, dispose?, maxSize?, preallocate? }`，解除对目标对象方法的侵入式类型约束（仅约束 `T extends object`）；
   - 引入 `Set<T>` 维护在池空闲集合，将 `release(item)` 重复归还拦截降至严格 `O(1)` 且完全幂等（不重复触发钩子）；
   - 支持 `maxSize` 上限淘汰与 `preallocate` 预热，提供简洁的 `acquire()`、`release(item)`、`preallocate(count)`、`clear()` 及 `availableCount` / `totalCreated` 可观测指标。
3. **确立 `v2.0.0` 现代化双格式构建、子路径导出与 100% 覆盖率门禁**：
   - 删除废弃空壳 `source/lib/producer.ts`；通过独立 `tsconfig.build.json` 隔离测试编译产物；
   - `package.json` 版本定为 `2.0.0`，启用 `"files"` 严格白名单、`"sideEffects": false` 及覆盖主入口 `"."` 与六大模块子路径（`./queue`、`./object-recycler`、`./event`、`./task-queue`、`./task-scheduler`、`./action-queue`）的双格式 `"exports"`（ESM 采用 `--platform=neutral` 打包确保原生 Node ESM 与浏览器打包器双端零扩展名报错）；
   - CI 与本地验收启用 `source/` 正式源码 **100% V8 行 / 函数 / 语句 / 分支覆盖率门禁**。

---

## 3. 后果与影响（Consequences）

- **收益**：全库 L1～L3 六大模块全部达成 `v2.0` 设计闭环，兼具极低内存开销、跨端 Tree-shaking 友好性与 100% 分支测试保障。
- **迁移影响**：`ObjectQueue` / `ArrayQueue` 统一迁移至 `Queue` / `Deque`；`ObjectRecycler` 方法由 `acquireObject` / `recycleObject` 升级为 `acquire` / `release`，构造参数由 `{ generate }` 升级为 `{ create, reset, dispose, maxSize, preallocate }`。
