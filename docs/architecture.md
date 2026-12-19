# 总体架构与工程规范（v2.0）

## 1. 产品定位

`@itharbors/structures` 是一个**零运行时依赖（Zero-dependency）的 TypeScript 应用运行时与编辑器基础原语库（Application Runtime & Editor Primitives）**，同时支持 Node.js 与现代浏览器环境。

与偏重算法竞赛或学院派集合容器的库不同，本仓库聚焦于**客户端微内核、可视化编辑器、插件化宿主与构建工具链**中最常复用的三大底层原语层：
1. **L1 高性能基础容器与内存复用**（基于 2 的幂次环形缓冲的 `Queue` / `Deque`、非侵入式 `O(1)` 去重对象池 `ObjectRecycler`）
2. **L2 强类型异步消息与钩子通信**（快照隔离、支持返回值收集与 `waitFor` 的 `EventEmitter`）
3. **L3 并发、依赖拓扑与可逆状态编排**（优先级并发异步任务流 `TaskManager`、支持 `up`/`cascade`/`down` 逆拓扑回滚与强类型产出托管的 `TaskScheduler`、支持原子事务自动回滚与微操作合并的双栈撤销引擎 `ActionQueue`）

---

## 2. 分层架构与模块拓扑

仓库内部采用严格的**自底向上单向分层架构**，禁止任何循环依赖：

```mermaid
flowchart TB
    Entry["主导出入口 (source/index.ts) + 六大子路径导出"]

    subgraph L3["L3: 执行与可逆状态编排层 (Orchestration & Reversible State)"]
        TM["TaskManager<br/>(优先级并发异步任务流与零泄漏进度追踪)"]
        TS["TaskScheduler<br/>(强类型产出托管与逆拓扑级联回滚 DAG 调度器)"]
        AQ["ActionQueue / CompositeCommand<br/>(O(1) 双栈、原子事务回滚与 Coalescing 撤销队列)"]
    end

    subgraph L2["L2: 通信原语层 (Messaging Primitives)"]
        EE["EventEmitter<br/>(强类型快照安全事件与钩子总线)"]
    end

    subgraph L1["L1: 基础容器与内存层 (Containers & Memory Pooling)"]
        Q["Queue / Deque<br/>(2 的幂次 Ring Buffer 环形队列与双端队列)"]
        OR["ObjectRecycler<br/>(非侵入式 O(1) 幂等对象回收池)"]
    end

    Entry --> Q
    Entry --> OR
    Entry --> EE
    Entry --> TM
    Entry --> TS
    Entry --> AQ

    TM --> EE
```

### 分层职责与依赖约束
- **L1（基础容器与内存层）**：纯内存同步数据结构，不依赖任何其他内部模块，不涉及异步 I/O。
- **L2（通信原语层）**：提供解耦的事件订阅、单次等待（`waitFor`）与串/并行异步钩子派发能力，不依赖 L1 或 L3。
- **L3（执行与可逆状态编排层）**：可按需继承或组合 L1/L2（例如 `TaskManager` 继承自 `EventEmitter`），但 L3 各平级模块之间保持正交解耦。
- **零废弃空壳原则**：任何未完成设计定稿与 100% 测试覆盖的死代码或空壳文件（如原 `source/lib/producer.ts`）必须从源码树中清理移除，禁止残留在仓库内。

---

## 3. 全局架构不变量（Invariants）

所有模块的设计与实现必须遵守以下五大不变量：

1. **零运行时依赖（Zero Runtime Dependencies）**
   `package.json` 中绝不允许引入任何 `dependencies`（仅允许构建、测试与覆盖率校验所需的 `devDependencies`）。
2. **平台无关性（Platform Agnostic）**
   核心源码（`source/`）严禁直接依赖 Node.js 专属内置模块（如 `fs`、`path`、`events`、`process`）或浏览器专属宿主 DOM 对象（如 `window`、`document`），仅使用跨端标准 ECMAScript / Web 标准全局特性（`Promise`、`Map`、`Set`、`AggregateError`、`AbortController` / `AbortSignal` 等，编译目标基线 `ES2021`）。
3. **编译期强类型安全（Compile-Time Type Safety）**
   在 `"strict": true` 下提供精确的泛型推导与编译期错误拦截（并由单测中的 `@ts-expect-error` 用例持续验证）。
4. **对称可逆与异常原子性（Symmetric Reversibility & Failure Atomicity）**
   凡涉及拓扑状态或历史栈变更的原语（`TaskScheduler`、`ActionQueue`），正向执行与逆向回滚均须严格对称，异常路径不得留下半脏状态或悬挂 Promise。
5. **100% 代码覆盖率门禁（100% Test Coverage Gate）**
   正式源码（`source/index.ts` 与 `source/lib/*.ts`）必须通过 V8 覆盖率门禁的 **100% 语句、行、函数与分支覆盖率**，杜绝无法到达的防御性死分支。

---

## 4. 目录、双端构建与子路径导出规范（v2.0.0）

### 4.1 仓库目录结构

```text
structures/
├── docs/                      # 【唯一设计源】架构规范、模块契约、路线图与 ADR
│   ├── README.md
│   ├── architecture.md
│   ├── roadmap.md
│   ├── adr/
│   └── modules/
├── source/                    # TypeScript 源码目录
│   ├── index.ts               # 公开 API 汇总导出主入口
│   ├── lib/                   # 六大核心模块实现
│   │   ├── queue.ts
│   │   ├── object-recycler.ts
│   │   ├── event.ts
│   │   ├── task-queue.ts
│   │   ├── task-scheduler.ts
│   │   └── action-queue.ts
│   └── test/                  # Mocha 单元测试与类型断言用例（*.spec.ts）
├── scripts/                   # 构建与开发辅助脚本
├── tsconfig.json              # 包含 source/ 全量（含测试）的类型检查与测试编译配置
├── tsconfig.build.json        # 正式发布编译配置（仅编译 source/index.ts 与 source/lib/*，排除 source/test）
├── dist/                      # CommonJS 编译产物与 .d.ts 类型声明（不入库）
└── build/                     # 跨端中立 ES Module 产物（*.mjs，不入库）
```

### 4.2 双格式构建与子路径导出契约（`package.json`）

- **版本号基线**：`2.0.0`
- **Tree-shaking 声明**：`"sideEffects": false`
- **发布白名单（`"files"`）**：
  ```json
  "files": [
    "dist",
    "build",
    "README.md",
    "README.zh-CN.md",
    "LICENSE"
  ]
  ```
  配合 `tsconfig.build.json` 排除 `source/test`（构建脚本在打包前清理旧 `dist/` 与 `build/`，测试可在独立临时目录或构建校验后运行，确保发布态 `dist/` 中不含 `dist/test`）。
- **跨端 ESM 构建规范**：
  `esbuild` 必须使用 `--platform=neutral --format=esm` 生成 `build/index.mjs` 及 `build/lib/*.mjs`（使用 `--bundle` 或 `--splitting` 确保模块间相对引用如 `task-queue -> event` 在原生 Node.js ESM 与浏览器打包器中均合法可解析，不出现无后缀相对路径报错）。
- **标准 `"exports"` 映射表**：
  同时支持主入口全量导入与六大模块按需子路径导入：
  ```json
  "main": "./dist/index.js",
  "module": "./build/index.mjs",
  "types": "./dist/index.d.ts",
  "sideEffects": false,
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./build/index.mjs",
      "require": "./dist/index.js"
    },
    "./queue": {
      "types": "./dist/lib/queue.d.ts",
      "import": "./build/lib/queue.mjs",
      "require": "./dist/lib/queue.js"
    },
    "./object-recycler": {
      "types": "./dist/lib/object-recycler.d.ts",
      "import": "./build/lib/object-recycler.mjs",
      "require": "./dist/lib/object-recycler.js"
    },
    "./event": {
      "types": "./dist/lib/event.d.ts",
      "import": "./build/lib/event.mjs",
      "require": "./dist/lib/event.js"
    },
    "./task-queue": {
      "types": "./dist/lib/task-queue.d.ts",
      "import": "./build/lib/task-queue.mjs",
      "require": "./dist/lib/task-queue.js"
    },
    "./task-scheduler": {
      "types": "./dist/lib/task-scheduler.d.ts",
      "import": "./build/lib/task-scheduler.mjs",
      "require": "./dist/lib/task-scheduler.js"
    },
    "./action-queue": {
      "types": "./dist/lib/action-queue.d.ts",
      "import": "./build/lib/action-queue.mjs",
      "require": "./dist/lib/action-queue.js"
    },
    "./package.json": "./package.json"
  }
  ```
