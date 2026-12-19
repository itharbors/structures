# ADR-0002：面向 v2.0 无包袱重构策略及 `TaskScheduler` 2.0 契约设计

- **状态**：已采纳（Accepted）
- **日期**：2026-12-19
- **关联模块**：全库版本策略、`TaskScheduler`（[modules/task-scheduler.md](../modules/task-scheduler.md)）

---

## 1. 背景（Context）

在 `ADR-0001` 确立 `docs/` 为唯一设计源后，我们需要进一步确定核心模块的改造深度。`1.0.x` 版本中存在多处命名歧义与语义缺陷，例如 `TaskScheduler` 中：
1. `execute(name)` 采用向下广播（Push）语义，但未等待子任务异步完成，且无法支持“仅按需拉起某目标节点及其前置依赖（Pull）”的高频场景；
2. `revert(name)` 回滚顺序颠倒（先父后子而非逆拓扑先子后父），且会对未执行节点误触发 `revert`；
3. 节点间无类型化产出传递，业务被迫在外部维护易泄漏的可变 `let` 闭包变量；
4. 异常与非法状态仅靠 `console.warn` + 返回 `null` 静默处理，缺乏结构化错误与事务回滚选项。

若受限于 `1.x` 向后兼容，旧有方法签名与隐式返回值语义将成为长期历史包袱。

---

## 2. 决策（Decision）

### 2.1 全库采取面向 `v2.0` 的全新理想契约设计
允许对 `1.x` 中表意不清的方法名、冗余样板接口与静默吞错行为进行破坏性重构（Breaking Changes），以**编译期强类型、严格异步闭环、对称原语命名与零心智歧义**为第一优先级。

### 2.2 `TaskScheduler` 2.0 四项核心架构定稿

1. **双轨正向原语 + 对称逆向卸载**：
   废弃语义含糊的 `execute` / `revert` 实例方法名，确立方向明确的五原语体系：
   - `up(name, options?)`（Pull 向上拉取）：自动递归补齐未完成的上游祖先依赖后启动 `name`，不主动触发无关旁路与下游。
   - `cascade(name, options?)`（Push 向下广播）：要求 `name` 前置依赖已就绪，确保 `name` 就绪后沿反向依赖图并发推进所有依赖已满足的下游节点。
   - `down(name)`（逆拓扑级联回退）：严格按**先子孙、后自身**的逆拓扑序并发回退所有依赖 `name` 且处于已执行态的节点，跳过未执行节点。
   - `upAll(options?)` / `downAll()`：全图拓扑并发启动 / 全图逆拓扑安全卸载。
2. **三档可配置错误恢复策略（`onError`）**：
   彻底移除 `console.warn` + `null` 模式，统一抛出明确类型的 `Error` 子类；运行期异常支持三种策略：
   - `'halt'`（默认）：Fail-fast 阻断后续未启动节点，等待飞行中任务收尾后抛错，保留已成功节点状态以便断点重试；
   - `'rollback'`：自动对**本次调用中新执行成功的节点**按逆拓扑序执行 `revert` 补偿回滚，恢复至调用前快照（回滚异常通过 `AggregateError` 聚合保留）；
   - `'isolate'`：故障分支隔离，失败节点标记为 `'failed'` 并阻断其下游，互不依赖的兄弟分支继续执行完毕，最终抛出汇总错误。
3. **强类型依赖产出托管 `TaskScheduler<TTaskMap>`**：
   - 节点 `execute({ deps })` 的返回值由调度器托管缓存，并按 `depends` 声明精确收窄下游可见的 `deps` 只读类型（编译期拦截漏写依赖的数据访问與自依赖）；
   - 节点 `revert(output, { deps })` 直接接收自身正向产出，回退完成后自动清除产出缓存；
   - `depends`（默认 `[]`）与 `revert`（默认无操作）均设为可选，且默认泛型 `DefaultTaskMap` 兼容无泛型简写。
4. **同步图定义、增量环检测与运行期结构锁**：
   - `add` / `remove` 保持纯同步操作；支持乱序先注册子节点再注册父节点，每次 `add` 对当前已闭合边执行增量有向环检测（发现环立即抛 `CyclicDependencyError`）；
   - 处于 `running` / `reverting` / `executed` 状态的节点受状态锁保护，禁止直接 `remove` 或同名覆盖（须先显式 `await down(name)`），同时允许对 `idle` / `failed` 节点替换以支持启动前依赖注入（Mock）；
   - 同一节点并发重入采用 Singleflight Promise 复用机制。

---

## 3. 后果与影响（Consequences）

- **收益**：一套极简内核同时覆盖“按需服务懒加载（DI 容器风格）”、“事件响应式插件广播”与“Saga 可逆事务编排”三大场景，且消除外部可变状态闭包与异步竞态。
- **迁移影响**：属于 `v2.0` 破坏性升级（`execute` -> `up` / `cascade`，`revert` -> `down`），已在 [modules/task-scheduler.md](../modules/task-scheduler.md) 附带 `1.x -> 2.0` 迁移对照表。
