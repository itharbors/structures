# ADR-0001：确立 `docs/` 为唯一设计源（SSOT）并明确产品边界

- **状态**：已采纳（Accepted）
- **日期**：2026-12-19
- **决策影响范围**：全仓库研发流程、模块契约管理与后续演进方向

---

## 1. 背景（Context）

随着 `@itharbors/structures` 演进至 `1.0.x` 并包含六大核心模块（`ObjectQueue` / `ArrayQueue`、`ObjectRecycler`、`EventEmitter`、`TaskManager`、`TaskScheduler`、`ActionQueue`），仓库面临两个核心问题：

1. **缺乏统一的设计权威源**：
   模块行为仅散落在源码注释、测试用例和简短的根目录 `README` 中，甚至已出现文档与源码漂移（例如英文 `README.md` 曾将 `ObjectRecycler` 的方法误写为 `alloc/free/clear`，而真实实现为 `acquireObject/recycleObject`），部分边界时序（如 `TaskScheduler.revert` 的回滚顺序、级联异步等待语义）缺少明确书面契约。
2. **包名与真实优势的认知偏差**：
   包名 `structures` 容易让外部贡献者误以为目标是复刻 C++ STL 或通用算法容器集，从而忽视本项目真正具备生态差异化的核心资产——**零依赖的可逆生命周期拓扑调度（`TaskScheduler`）与支持宏录制的命令撤销队列（`ActionQueue`）**。

---

## 2. 决策（Decision）

1. **建立 `docs/` 目录作为仓库唯一设计源（Single Source of Truth, SSOT）**：
   - 所有公开接口定义、状态机语义、复杂度约束、已知限制与演进目标统一收口至 `docs/`。
   - 确立 **Docs-First（设计先行）** 研发规范：任何涉及公开契约、状态流转或架构结构的变更，必须先更新 `docs/`（重大取舍新增 ADR），随后再变更源码与单测。
   - 根目录 `README.md` / `README.zh-CN.md` 降级为轻量入门导航，其 API 描述严格从属于 `docs/`。
2. **明确产品定位为“零依赖应用运行时与编辑器基础原语”**：
   - 优先打磨现有六大模块的异步严密性、拓扑回滚正确性、环形缓冲性能与现代 ESM Tree-shaking 打包体验（见 [roadmap.md](../roadmap.md)）。
   - 后续新增原语须服务于“应用微内核 / 编辑器运行时”主线（如生命周期销毁管理、优先级调度、LRU 缓存），不盲目堆砌低频学院派算法结构。

---

## 3. 后果与影响（Consequences）

### 正面影响
- 消除文档、测试与源码之间的契约漂移，降低跨模块协作与 AI 辅助开发时的上下文歧义。
- 通过在模块设计文档中显式区分「当前基线契约」与「目标收敛设计」，既保护了现有 `1.0.x` 用户的行为预期，又为后续 `1.1.x` / `2.0.x` 重构提供了清晰的验收标准。
- npm 发布包通过忽略 `docs/` 保持零体积负担。

### 维护成本
- 每次功能迭代需同步维护对应的 `docs/modules/*.md` 文档，通过 PR Checklist（见 [docs/README.md](../README.md)）予以制度化保障。

---

## 附录：后续 ADR 编写模板

后续重大架构决策请在 `docs/adr/` 下按 `NNNN-short-title.md` 命名创建，建议包含以下章节：
1. **状态**（提议中 Proposed / 已采纳 Accepted / 已废弃 Superseded）与 **日期**
2. **背景（Context）**：要解决什么问题或面临什么约束？
3. **备选方案与决策（Decision）**：选择了什么方案，为什么放弃其他备选方案？
4. **后果与影响（Consequences）**：带来的收益、破坏性变更评估及后续行动项。
