# ADR-0003：`ActionQueue` 2.0 双栈模型、接口化命令与原子事务设计

- **状态**：已采纳（Accepted）
- **日期**：2026-12-19
- **关联模块**：`ActionQueue` / `CompositeCommand`（[modules/action-queue.md](../modules/action-queue.md)）

---

## 1. 背景（Context）

`1.0.x` 中的 `ActionQueue`（及 `Action` / `ActionList`）存在四项核心架构局限：
1. **单数组追加式抵消日志无法治理内存且时间复杂度劣化**：`1.x` 将正向操作、撤销生成的反向操作与重做操作全部追加到同一个 `_queue` 数组中，每次 `undo` 需要 `O(n)` 逆向扫描构建 `Set` 寻找未抵消项，且一旦做 `maxHistory` 头部截断就会破坏 `target` 指针配对关系，导致长时编辑会话内存无限膨胀。
2. **强制继承抽象类与双实例开销**：所有动作必须继承 `abstract class Action` 并通过 `revertAction()` 创建另一个反向实例，简单操作样板代码重，且异步 `undo()` / `redo()` 内部漏写了 `await`。
3. **录制模式缺乏异常回滚与嵌套保护**：`startRecording()` / `stopRecording()` 期间若某个子动作抛错，队列会永久滞留在 `record` 态，已执行的半截子动作也无法自动回滚；此外缺乏针对键盘连续输入、滑块连续拖拽的微操作原地合并（Coalescing）能力。
4. **缺少异步串行保护与 UI 响应式状态**：异步动作执行期间若用户高频连按撤销快捷键，并发调用会踩踏队列状态；同时缺少 `canUndo` / `canRedo` / `undoLabel` 及状态订阅接口。

---

## 2. 决策（Decision）

1. **采用标准双栈内核（`undoStack` + `redoStack`）替代追加式抵消数组**：
   - `undo` / `redo` / `canUndo` / `canRedo` 全部收敛至严格 `O(1)`；
   - 执行新正向动作成功后立即清空 `redoStack`；
   - 原生支持 `maxHistory` 容量上限（超限时从 `undoStack` 栈底淘汰最旧记录）。
2. **以纯接口 `ActionCommand<TContext, TResult>` 取代强制抽象基类 `Action`**：
   - 将 `execute(context)` 与 `undo(context)` 内聚在同一命令对象上（兼容对象字面量与 `class` 实现），`queue.execute(cmd)` 直接透传返回 `Promise<TResult>`；
   - 以 `CompositeCommand` 取代 `ActionList`，正向正序执行、逆向严格逆序撤销；
   - `TContext` 默认为 `void`，无共享上下文场景支持 `new ActionQueue()` 零参构造；有上下文场景在编译期强制要求传入 `{ context }`。
3. **提供原子作用域事务 `transaction(fn)`、手动嵌套批处理与 `merge` 微操作合并**：
   - `transaction(async (tx) => { ... })` 独占外层串行锁，闭包抛错时**自动将事务内已成功的子命令按逆序 `undo` 回滚**，不污染主历史栈；
   - 同时提供支持嵌套深度计数的手动批处理 `beginBatch` / `commitBatch` / `abortBatch` 以覆盖跨 DOM 事件帧（如 `pointerdown` -> `pointerup`）交互；
   - `ActionCommand` 支持可选 `merge?(next): boolean` 钩子，允许栈顶命令原地吸收连续高频微操作。
4. **内置 FIFO 异步串行锁与零依赖 `subscribe` 快照订阅**：
   - 所有外部状态变更操作（`execute`、`undo`、`redo`、`transaction`、`beginBatch`/`commitBatch`/`abortBatch`）通过内部 FIFO Promise 队列串行化，彻底消除快捷键连按竞态；
   - 暴露 `canUndo`、`canRedo`、`undoLabel`、`redoLabel`、`undoCount`、`redoCount` 及 `subscribe(listener)`（可直接对接现代前端框架如 `useSyncExternalStore`）。

---

## 3. 后果与影响（Consequences）

- **收益**：达到现代工业级编辑器（VS Code / Figma 同类双栈 + 事务 + Coalescing 模型）的内存安全性、异常原子性与开发人体工学。
- **迁移影响**：属于 `v2.0` 破坏性重构（废弃 `abstract class Action`、`ActionList`、`startRecording`/`stopRecording` 及单数组 `queue` 暴露），详见 [modules/action-queue.md](../modules/action-queue.md) 迁移对照表。
