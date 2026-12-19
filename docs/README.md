# `@itharbors/structures` 设计文档库（Single Source of Truth）

本目录（`docs/`）是 `@itharbors/structures` 仓库的**唯一设计源（Single Source of Truth, SSOT）**。

仓库内所有模块的职责边界、数据结构模型、公开 API 契约、状态机流转语义、构建产物规范与架构演进决策，均以本目录下的文档为唯一权威基准。

---

## 1. 唯一设计源（SSOT）治理原则

1. **设计先行（Docs-First）**：
   - 新增模块、变更公开类型签名、修改状态机/调度时序或调整构建导出结构前，**必须先在本目录更新或新增对应的设计文档**，再修改 `source/` 实现与单测。
2. **契约优先级**：
   - 当代码实现、注释或根目录 `README.md` / `README.zh-CN.md` 与 `docs/` 出现偏差时，以 `docs/` 定义的设计契约为准；若在实践中发现原设计不合理，应先通过修改 `docs/`（必要时补充 ADR）完成设计变更，禁止“只改代码不改设计源”。
3. **根目录 README 的职责分离**：
   - 根目录 `README.md` 与 `README.zh-CN.md` 仅承担面向外部使用者的**快速安装与上手概览**，不承载底层状态流转与架构细节，且其 API 描述必须严格从属于本目录。
4. **现状与演进显式分离**：
   - 每个模块规范文档均标明当前设计状态（如 `v2.0 已定稿` 或 `待 v2.0 收敛`）。已定稿模块以 `v2.0` 正式契约为唯一实现准绳，并附带 `v1.x -> v2.0` 迁移对照与必测验收矩阵；未定稿模块保留基线与目标双段描述。

---

## 2. 文档目录导航

### 总体设计与决策
- [总体架构与工程规范](./architecture.md)：产品核心定位、分层架构、模块依赖拓扑、跨平台运行时约束及构建发布规范。
- [演进路线图与收敛计划](./roadmap.md)：竞品生态边界、P0 契约修复、P1 性能与体验升级、P2 差异化原语规划。
- **架构决策记录（ADR）**：
  - [ADR-0001](./adr/0001-docs-as-single-source-of-truth.md)：确立 `docs/` 为唯一设计源及“应用运行时与编辑器基础原语”产品定位。
  - [ADR-0002](./adr/0002-v2-clean-slate-and-task-scheduler.md)：确立面向 `v2.0` 无包袱重构策略及 `TaskScheduler` 2.0 契约设计。
  - [ADR-0003](./adr/0003-action-queue-v2-dual-stack-and-transactions.md)：确立 `ActionQueue` 2.0 双栈模型、接口化命令与原子事务设计。
  - [ADR-0004](./adr/0004-event-emitter-and-task-manager-v2.md)：确立 `EventEmitter` 2.0 与 `TaskManager` 2.0 联动重构设计。
  - [ADR-0005](./adr/0005-l1-containers-and-v2-packaging.md)：确立 L1 环形队列、非侵入式对象池与 `v2.0.0` 现代化构建导出规范。

### 核心模块设计规范（`docs/modules/`）
| 模块领域 | 设计文档 | 对应源码实现 | 核心公开导出 |
| :--- | :--- | :--- | :--- |
| **环形队列与双端队列** | [queue.md](./modules/queue.md) *(v2.0 已定稿)* | `source/lib/queue.ts` | `Queue`, `Deque`, `QueueLike`, `QueueOptions` |
| **对象回收池** | [object-recycler.md](./modules/object-recycler.md) *(v2.0 已定稿)* | `source/lib/object-recycler.ts` | `ObjectRecycler`, `ObjectRecyclerOptions` |
| **强类型事件总线** | [event-emitter.md](./modules/event-emitter.md) *(v2.0 已定稿)* | `source/lib/event.ts` | `EventEmitter` 及配套类型/错误类 |
| **并发任务管理器** | [task-manager.md](./modules/task-manager.md) *(v2.0 已定稿)* | `source/lib/task-queue.ts` | `TaskManager` 及配套类型/错误类 |
| **依赖拓扑调度器** | [task-scheduler.md](./modules/task-scheduler.md) *(v2.0 已定稿)* | `source/lib/task-scheduler.ts` | `TaskScheduler` 及配套类型/错误类 |
| **可撤销动作队列** | [action-queue.md](./modules/action-queue.md) *(v2.0 已定稿)* | `source/lib/action-queue.ts` | `ActionQueue`, `CompositeCommand` 及配套接口 |

---

## 3. 设计变更检查清单（Checklist）

在提交涉及功能或架构变更的 Pull Request 时，请确认：

- [ ] 对应的 `docs/modules/*.md` 或 `docs/architecture.md` 已同步更新公开签名、复杂度说明与边界条件。
- [ ] 若涉及重大取舍（如引入新模块、废弃既有 API、改变调度拓扑策略），已在 `docs/adr/` 下新增编号递增的 ADR 文档。
- [ ] `source/test/*.spec.ts` 中的测试用例覆盖了设计文档中声明的状态转移与异常分支。
- [ ] 若公开导出名称或最简用法变化，已同步校验根目录 `README.md` 与 `README.zh-CN.md`。
