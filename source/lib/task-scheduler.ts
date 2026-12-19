'use strict';

/** 单个任务节点的生命周期状态 */
export type TaskNodeState =
    | 'idle' // 初始未执行，或已成功回退
    | 'running' // 正在执行正向 execute()
    | 'executed' // 正向执行已完成，产出已就绪
    | 'reverting' // 正在执行逆向 revert()
    | 'failed'; // 最近一次正向 execute() 抛出异常（尚未成功完成）

/** 运行期异常处理策略 */
export type ErrorPolicy =
    | 'halt' // 【默认】立即阻断未启动的后续节点，等待飞行中并行任务收尾后抛错，保留已完成节点状态
    | 'rollback' // 事务回滚：自动将【本次调用中新执行成功】的节点按逆拓扑序回退后再抛错
    | 'isolate'; // 故障隔离：失败节点置为 'failed' 并阻断其下游，互不依赖的并行分支继续执行，最后汇总抛错

export interface ScheduleOptions {
    /** 本次调度的异常处理策略，默认继承实例配置（实例默认为 'halt'） */
    onError?: ErrorPolicy;
}

export interface TaskSchedulerOptions {
    /** 实例级默认异常处理策略，默认为 'halt' */
    defaultOnError?: ErrorPolicy;
}

export type DefaultTaskMap = Record<string, any>;

/** 注入给 execute / revert 的只读依赖上下文 */
export interface TaskContext<
    TTaskMap extends Record<string, any>,
    TDeps extends readonly (keyof TTaskMap)[],
> {
    /** 仅包含当前节点 depends 中显式声明的上游任务产出（只读） */
    readonly deps: {
        readonly [K in TDeps[number]]: TTaskMap[K];
    };
}

/** 单个任务节点的注册契约 */
export interface TaskDefinition<
    TTaskMap extends Record<string, any>,
    TName extends keyof TTaskMap,
    TDeps extends readonly (keyof TTaskMap)[] = readonly [],
> {
    /**
     * 前置依赖任务名列表（可选，默认为空数组 []）。
     * 编译期通过 Exclude 禁止节点依赖自身。
     */
    readonly depends?: TDeps;

    /**
     * 正向执行函数（支持同步返回值或 Promise）。
     * 返回值将由调度器缓存，供下游依赖节点通过 context.deps[name] 读取及自身 revert 使用。
     */
    execute(
        context: TaskContext<TTaskMap, TDeps>,
    ): TTaskMap[TName] | Promise<TTaskMap[TName]>;

    /**
     * 逆向还原函数（可选，缺省时仅重置状态并清理产出缓存）。
     * @param output 当前节点最近一次 execute() 成功产出的返回值
     * @param context 当前仍存活的上游依赖只读上下文
     */
    revert?(
        output: TTaskMap[TName],
        context: TaskContext<TTaskMap, TDeps>,
    ): void | Promise<void>;
}

/**
 * 操作的目标节点不存在，或执行期发现某节点的 depends 引用了未注册的节点名时抛出
 */
export class TaskNotFoundError extends Error {
    readonly taskName: string;
    readonly referencedBy?: string;

    constructor(taskName: string, referencedBy?: string) {
        const message = referencedBy
            ? `Task "${taskName}" (referenced by "${referencedBy}") is not registered.`
            : `Task "${taskName}" is not registered.`;
        super(message);
        this.name = 'TaskNotFoundError';
        this.taskName = taskName;
        if (referencedBy !== undefined) {
            this.referencedBy = referencedBy;
        }
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * add() 注册节点时检测到与既有已注册节点形成有向环（含自环 A -> A）时抛出
 */
export class CyclicDependencyError extends Error {
    readonly cycle: string[];

    constructor(cycle: string[]) {
        super(`Cyclic dependency detected: ${cycle.join(' -> ')}.`);
        this.name = 'CyclicDependencyError';
        this.cycle = cycle;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * 调用 cascade(name) 时，name 存在尚未处于 'executed' 状态的前置依赖时抛出
 */
export class UnmetDependencyError extends Error {
    readonly taskName: string;
    readonly unmetDepends: string[];

    constructor(taskName: string, unmetDepends: string[]) {
        super(
            `Cannot cascade task "${taskName}": unmet dependencies [${unmetDepends.join(', ')}].`,
        );
        this.name = 'UnmetDependencyError';
        this.taskName = taskName;
        this.unmetDepends = unmetDepends;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * 对受状态锁保护的节点执行结构修改，或正逆向调度并发冲突时抛出
 */
export class TaskStateLockError extends Error {
    readonly taskName: string;
    readonly currentState: TaskNodeState;

    constructor(taskName: string, currentState: TaskNodeState, reason?: string) {
        super(
            reason ??
                `Task "${taskName}" is locked in state "${currentState}".`,
        );
        this.name = 'TaskStateLockError';
        this.taskName = taskName;
        this.currentState = currentState;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

interface InternalTaskNode {
    name: string;
    depends: readonly string[];
    execute: (context: { readonly deps: Record<string, any> }) => any;
    revert?: (
        output: any,
        context: { readonly deps: Record<string, any> },
    ) => void | Promise<void>;
    state: TaskNodeState;
    output: any;
    inFlightUp: Promise<any> | null;
    inFlightDown: Promise<void> | null;
    pendingUpLocks: number;
    pendingDownLocks: number;
}

type AllowedDependencyKey<
    TTaskMap extends Record<string, any>,
    TName extends keyof TTaskMap & string,
> = string extends TName
    ? keyof TTaskMap & string
    : Exclude<keyof TTaskMap & string, TName>;

export class TaskScheduler<
    TTaskMap extends Record<string, any> = DefaultTaskMap,
> {
    private readonly defaultOnError: ErrorPolicy;
    private readonly nodes: Map<string, InternalTaskNode> = new Map();
    /** 反向邻接索引：parentName -> Set<childName>（仅存储当前已注册的 childName） */
    private readonly dependents: Map<string, Set<string>> = new Map();

    constructor(options?: TaskSchedulerOptions) {
        this.defaultOnError = options?.defaultOnError ?? 'halt';
    }

    /** 当前已注册的任务总数 */
    get size(): number {
        return this.nodes.size;
    }

    /** 判断指定任务名是否已注册 */
    has(name: keyof TTaskMap & string): boolean {
        return this.nodes.has(name);
    }

    /** 查询指定任务的当前状态；未注册时返回 undefined */
    getState(name: keyof TTaskMap & string): TaskNodeState | undefined {
        return this.nodes.get(name)?.state;
    }

    /**
     * 读取已完成任务的产出值；
     * 若任务未注册或当前状态不为 'executed'，返回 undefined。
     */
    getOutput<TName extends keyof TTaskMap & string>(
        name: TName,
    ): TTaskMap[TName] | undefined {
        const node = this.nodes.get(name);
        if (!node || node.state !== 'executed') {
            return undefined;
        }
        return node.output;
    }

    /**
     * 同步注册（或覆盖处于 idle/failed 态的同名）任务，支持链式调用。
     * - 若同名任务当前处于 running / reverting / executed，抛 TaskStateLockError；
     * - 允许先注册子节点再注册父节点（乱序注册），但若与当前已注册节点形成闭合环路，立即抛 CyclicDependencyError。
     */
    add<
        TName extends keyof TTaskMap & string,
        TDep extends AllowedDependencyKey<TTaskMap, TName> = never,
    >(
        name: TName,
        definition: TaskDefinition<TTaskMap, TName, readonly TDep[]>,
    ): this {
        const existing = this.nodes.get(name);
        if (existing) {
            this.assertMutableNodeState(existing);
        }

        const rawDepends = (definition.depends ?? []) as readonly string[];
        const uniqueDepends = Array.from(new Set(rawDepends));

        // 增量环检测（修改内部图结构前同步拦截）
        const cycle = this.detectCycleOnAdd(name, uniqueDepends);
        if (cycle) {
            throw new CyclicDependencyError(cycle);
        }

        // 若覆盖既有 idle / failed 节点，先清理其旧的反向依赖索引
        if (existing) {
            this.unlinkReverseDepends(existing);
        }

        const node: InternalTaskNode = {
            name,
            depends: uniqueDepends,
            execute: definition.execute as InternalTaskNode['execute'],
            revert: definition.revert as InternalTaskNode['revert'],
            state: 'idle',
            output: undefined,
            inFlightUp: null,
            inFlightDown: null,
            pendingUpLocks: 0,
            pendingDownLocks: 0,
        };

        this.nodes.set(name, node);
        for (const dep of uniqueDepends) {
            let set = this.dependents.get(dep);
            if (!set) {
                set = new Set();
                this.dependents.set(dep, set);
            }
            set.add(name);
        }

        return this;
    }

    /**
     * 同步移除指定任务并清理内部依赖邻接索引。
     * - 若任务不存在，幂等返回 false；成功移除返回 true；
     * - 若任务处于 running / reverting / executed，抛 TaskStateLockError（须先 await down(name)）。
     */
    remove(name: keyof TTaskMap & string): boolean {
        const existing = this.nodes.get(name);
        if (!existing) {
            return false;
        }

        this.assertMutableNodeState(existing);
        this.unlinkReverseDepends(existing);
        this.nodes.delete(name);
        return true;
    }

    /**
     * 【Pull 向上拉取】确保目标节点及其所有传递前置依赖均进入 'executed' 状态，并返回目标节点产出。
     * - 同层无依赖关系的祖先节点自动并发执行；
     * - 不主动触发依赖 name 的下游节点。
     */
    async up<TName extends keyof TTaskMap & string>(
        name: TName,
        options?: ScheduleOptions,
    ): Promise<TTaskMap[TName]> {
        const target = this.nodes.get(name);
        if (!target) {
            throw new TaskNotFoundError(name);
        }

        const subgraph = this.collectUpstreamSubgraph(name);
        const policy = options?.onError ?? this.defaultOnError;

        await this.runForwardSubgraph(subgraph, policy);
        return target.output;
    }

    /**
     * 【Push 向下广播】在目标节点前置依赖已全部满足的前提下，执行目标节点（若已 executed 则跳过自身重复执行），
     * 并沿反向依赖图自动并发推进所有前置条件已全部满足的下游节点，直至整棵可激活子树全部完成。
     * - 若目标节点自身的前置依赖未全部处于 'executed'，立即抛 UnmetDependencyError。
     */
    async cascade<TName extends keyof TTaskMap & string>(
        name: TName,
        options?: ScheduleOptions,
    ): Promise<TTaskMap[TName]> {
        const target = this.nodes.get(name);
        if (!target) {
            throw new TaskNotFoundError(name);
        }

        const activatableSubgraph = this.collectCascadeSubgraph(target);
        const policy = options?.onError ?? this.defaultOnError;

        await this.runForwardSubgraph(activatableSubgraph, policy);
        return target.output;
    }

    /**
     * 【全图正向启动】按拓扑序并发执行图中所有尚未执行的节点（校验全部依赖存在性）。
     */
    async upAll(options?: ScheduleOptions): Promise<void> {
        if (this.nodes.size === 0) {
            return;
        }

        const subgraph = new Set<string>();
        for (const [name, node] of this.nodes) {
            if (node.pendingDownLocks > 0) {
                throw new TaskStateLockError(name, node.state);
            }
            for (const dep of node.depends) {
                if (!this.nodes.has(dep)) {
                    throw new TaskNotFoundError(dep, name);
                }
            }
            subgraph.add(name);
        }

        const policy = options?.onError ?? this.defaultOnError;
        await this.runForwardSubgraph(subgraph, policy);
    }

    /**
     * 【逆拓扑级联回退】回退目标节点及其所有已执行的下游子孙节点：
     * - 严格按逆拓扑序：先并发回退最深层已执行子孙，待所有下游回到 'idle' 后，最后回退目标节点自身；
     * - 处于 'idle' 的节点直接幂等跳过；处于 'failed' 的节点直接重置为 'idle'（不调用 revert）；
     * - 回退完成后自动释放对应节点的产出缓存引用。
     */
    async down(name: keyof TTaskMap & string): Promise<void> {
        if (!this.nodes.has(name)) {
            throw new TaskNotFoundError(name);
        }

        const subgraph = this.collectDownstreamSubgraph(name);
        const errors = await this.runBackwardSubgraph(subgraph);
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(
                errors,
                `Task reversion failed with ${errors.length} errors.`,
            );
        }
    }

    /**
     * 【全图逆拓扑卸载】按严格逆拓扑序并发回退图中所有已执行节点，使全图回到 'idle'。
     */
    async downAll(): Promise<void> {
        if (this.nodes.size === 0) {
            return;
        }

        const subgraph = new Set<string>();
        for (const [name, node] of this.nodes) {
            if (node.pendingUpLocks > 0) {
                throw new TaskStateLockError(name, node.state);
            }
            subgraph.add(name);
        }

        const errors = await this.runBackwardSubgraph(subgraph);
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(
                errors,
                `Task reversion failed with ${errors.length} errors.`,
            );
        }
    }

    private assertMutableNodeState(node: InternalTaskNode): void {
        if (
            node.state === 'running' ||
            node.state === 'reverting' ||
            node.state === 'executed' ||
            node.pendingUpLocks > 0 ||
            node.pendingDownLocks > 0
        ) {
            throw new TaskStateLockError(node.name, node.state);
        }
    }

    private unlinkReverseDepends(node: InternalTaskNode): void {
        for (const dep of node.depends) {
            const set = this.dependents.get(dep);
            if (set) {
                set.delete(node.name);
                if (set.size === 0) {
                    this.dependents.delete(dep);
                }
            }
        }
    }

    /**
     * 检测将 name 的依赖设为 newDepends 后是否在已注册节点子图上产生环路。
     * 若存在环路，返回如 ['a', 'b', 'a'] 的环路径；否则返回 null。
     */
    private detectCycleOnAdd(
        name: string,
        newDepends: readonly string[],
    ): string[] | null {
        for (const dep of newDepends) {
            if (dep === name) {
                return [name, name];
            }
        }

        const visited = new Set<string>();
        const path: string[] = [name];

        const dfs = (current: string): boolean => {
            path.push(current);
            const node = this.nodes.get(current);
            if (node) {
                for (const nextDep of node.depends) {
                    if (nextDep === name) {
                        path.push(name);
                        return true;
                    }
                    if (!visited.has(nextDep)) {
                        visited.add(nextDep);
                        if (dfs(nextDep)) {
                            return true;
                        }
                    }
                }
            }
            path.pop();
            return false;
        };

        for (const dep of newDepends) {
            if (!visited.has(dep)) {
                visited.add(dep);
                if (dfs(dep)) {
                    return path;
                }
            }
        }

        return null;
    }

    /**
     * 收集目标节点及其传递上游依赖子图，同时完成依赖存在性与逆向状态锁预检。
     */
    private collectUpstreamSubgraph(targetName: string): Set<string> {
        const subgraph = new Set<string>();
        const queue: string[] = [targetName];
        subgraph.add(targetName);

        while (queue.length > 0) {
            const currentName = queue.shift()!;
            const currentNode = this.nodes.get(currentName)!;

            if (currentNode.pendingDownLocks > 0) {
                throw new TaskStateLockError(currentName, currentNode.state);
            }

            for (const dep of currentNode.depends) {
                const depNode = this.nodes.get(dep);
                if (!depNode) {
                    throw new TaskNotFoundError(dep, currentName);
                }
                if (depNode.pendingDownLocks > 0) {
                    throw new TaskStateLockError(dep, depNode.state);
                }
                if (!subgraph.has(dep)) {
                    subgraph.add(dep);
                    queue.push(dep);
                }
            }
        }

        return subgraph;
    }

    /**
     * 收集并校验 cascade(target) 涉及的下游子图及可激活节点集合。
     */
    private collectCascadeSubgraph(target: InternalTaskNode): Set<string> {
        if (target.pendingDownLocks > 0) {
            throw new TaskStateLockError(target.name, target.state);
        }

        // 1. 校验目标节点自身依赖的存在性与状态锁
        for (const dep of target.depends) {
            const depNode = this.nodes.get(dep);
            if (!depNode) {
                throw new TaskNotFoundError(dep, target.name);
            }
            if (depNode.pendingDownLocks > 0) {
                throw new TaskStateLockError(dep, depNode.state);
            }
        }

        // 2. 遍历所有可达下游节点，校验下游子图依赖完整性与状态锁
        const reachable = new Set<string>([target.name]);
        const bfsQueue: string[] = [target.name];
        while (bfsQueue.length > 0) {
            const curr = bfsQueue.shift()!;
            const children = this.dependents.get(curr);
            if (!children) {
                continue;
            }
            for (const childName of children) {
                const childNode = this.nodes.get(childName)!;
                if (childNode.pendingDownLocks > 0) {
                    throw new TaskStateLockError(childName, childNode.state);
                }
                for (const dep of childNode.depends) {
                    const depNode = this.nodes.get(dep);
                    if (!depNode) {
                        throw new TaskNotFoundError(dep, childName);
                    }
                    if (depNode.pendingDownLocks > 0) {
                        throw new TaskStateLockError(dep, depNode.state);
                    }
                }
                if (!reachable.has(childName)) {
                    reachable.add(childName);
                    bfsQueue.push(childName);
                }
            }
        }

        // 3. 校验目标节点自身前置依赖是否已全部处于 'executed'
        const unmetDepends = target.depends.filter(
            (dep) => this.nodes.get(dep)!.state !== 'executed',
        );
        if (unmetDepends.length > 0) {
            throw new UnmetDependencyError(target.name, unmetDepends);
        }

        // 4. 计算可激活子树（含多父依赖节点在全部父节点可就绪时的汇聚激活）
        const activatable = new Set<string>([target.name]);
        const externalRunningDeps = new Set<string>();
        const readyQueue: string[] = [target.name];

        while (readyQueue.length > 0) {
            const curr = readyQueue.shift()!;
            const children = this.dependents.get(curr);
            if (!children) {
                continue;
            }
            for (const childName of children) {
                if (!reachable.has(childName) || activatable.has(childName)) {
                    continue;
                }
                const childNode = this.nodes.get(childName)!;
                const canActivate = childNode.depends.every((dep) => {
                    if (activatable.has(dep)) {
                        return true;
                    }
                    const depState = this.nodes.get(dep)!.state;
                    return depState === 'executed' || depState === 'running';
                });

                if (canActivate) {
                    for (const dep of childNode.depends) {
                        if (
                            !activatable.has(dep) &&
                            this.nodes.get(dep)!.state === 'running'
                        ) {
                            externalRunningDeps.add(dep);
                        }
                    }
                    activatable.add(childName);
                    readyQueue.push(childName);
                }
            }
        }

        for (const extDep of externalRunningDeps) {
            activatable.add(extDep);
        }

        return activatable;
    }

    /**
     * 收集目标节点及其所有可达下游节点，并预检是否存在正在正向运行的冲突节点。
     */
    private collectDownstreamSubgraph(targetName: string): Set<string> {
        const subgraph = new Set<string>([targetName]);
        const queue: string[] = [targetName];

        while (queue.length > 0) {
            const curr = queue.shift()!;
            const node = this.nodes.get(curr)!;
            if (node.pendingUpLocks > 0) {
                throw new TaskStateLockError(curr, node.state);
            }

            const children = this.dependents.get(curr);
            if (!children) {
                continue;
            }
            for (const childName of children) {
                if (!subgraph.has(childName)) {
                    subgraph.add(childName);
                    queue.push(childName);
                }
            }
        }

        return subgraph;
    }

    private buildContext(node: InternalTaskNode): {
        readonly deps: Record<string, any>;
    } {
        const deps: Record<string, any> = {};
        for (const depName of node.depends) {
            deps[depName] = this.nodes.get(depName)!.output;
        }
        Object.freeze(deps);
        return Object.freeze({ deps });
    }

    /**
     * 单节点正向 Singleflight 启动器：
     * 返回 [promise, startedByCaller] 元组，确保并发重入复用同一个 Promise。
     */
    private startOrJoinForwardNode(
        node: InternalTaskNode,
    ): [Promise<any>, boolean] {
        if (node.state === 'running' && node.inFlightUp) {
            return [node.inFlightUp, false];
        }

        node.state = 'running';
        const promise = (async () => {
            const context = this.buildContext(node);
            return await node.execute(context);
        })().then(
            (result) => {
                node.inFlightUp = null;
                node.output = result;
                node.state = 'executed';
                return result;
            },
            (err) => {
                node.inFlightUp = null;
                node.output = undefined;
                node.state = 'failed';
                throw err;
            },
        );

        node.inFlightUp = promise;
        return [promise, true];
    }

    /**
     * 单节点逆向 Singleflight 回退器
     */
    private startOrJoinBackwardNode(node: InternalTaskNode): Promise<void> {
        if (node.state === 'reverting' && node.inFlightDown) {
            return node.inFlightDown;
        }

        node.state = 'reverting';
        const promise = (async () => {
            if (node.revert) {
                const context = this.buildContext(node);
                await node.revert(node.output, context);
            }
        })().then(
            () => {
                node.inFlightDown = null;
                node.output = undefined;
                node.state = 'idle';
            },
            (err) => {
                node.inFlightDown = null;
                node.state = 'executed';
                throw err;
            },
        );

        node.inFlightDown = promise;
        return promise;
    }

    /**
     * 在给定子图上按拓扑序并发推进未完成节点，并执行指定的 onError 策略。
     */
    private async runForwardSubgraph(
        subgraph: Set<string>,
        policy: ErrorPolicy,
    ): Promise<void> {
        const pendingNodes = new Set<string>();
        for (const name of subgraph) {
            const node = this.nodes.get(name)!;
            if (node.state !== 'executed') {
                pendingNodes.add(name);
            }
        }

        if (pendingNodes.size === 0) {
            return;
        }

        const remainingDeps = new Map<string, number>();
        const localChildren = new Map<string, string[]>();
        const initialReady: string[] = [];

        for (const name of pendingNodes) {
            const node = this.nodes.get(name)!;
            let unmetCount = 0;
            for (const dep of node.depends) {
                const depNode = this.nodes.get(dep)!;
                if (depNode.state !== 'executed') {
                    unmetCount++;
                    let children = localChildren.get(dep);
                    if (!children) {
                        children = [];
                        localChildren.set(dep, children);
                    }
                    children.push(name);
                }
            }
            remainingDeps.set(name, unmetCount);
            if (unmetCount === 0) {
                initialReady.push(name);
            }
        }

        const lockedNodes = new Set<string>(pendingNodes);
        for (const name of lockedNodes) {
            this.nodes.get(name)!.pendingUpLocks++;
        }
        const unlockNode = (name: string) => {
            if (lockedNodes.delete(name)) {
                this.nodes.get(name)!.pendingUpLocks--;
            }
        };

        const forwardErrors: unknown[] = [];
        const newlyExecuted = new Set<string>();
        const failedInSession = new Set<string>();
        let halted = false;

        try {
            await new Promise<void>((resolveDone) => {
                let activeCount = 1; // 初始分发保护令牌

                const checkDone = () => {
                    activeCount--;
                    if (activeCount === 0) {
                        resolveDone();
                    }
                };

                const launch = (name: string) => {
                    const node = this.nodes.get(name)!;
                    const [promise, startedByThisSession] =
                        this.startOrJoinForwardNode(node);

                    activeCount++;
                    promise.then(
                        () => {
                            unlockNode(name);
                            if (startedByThisSession) {
                                newlyExecuted.add(name);
                            }
                            if (!halted) {
                                const children = localChildren.get(name);
                                if (children) {
                                    for (const childName of children) {
                                        const left =
                                            remainingDeps.get(childName)! - 1;
                                        remainingDeps.set(childName, left);
                                        if (left === 0) {
                                            launch(childName);
                                        }
                                    }
                                }
                            }
                            checkDone();
                        },
                        (err) => {
                            unlockNode(name);
                            forwardErrors.push(err);
                            if (startedByThisSession) {
                                failedInSession.add(name);
                            }
                            if (policy === 'halt' || policy === 'rollback') {
                                halted = true;
                            }
                            checkDone();
                        },
                    );
                };

                for (const readyName of initialReady) {
                    launch(readyName);
                }

                checkDone();
            });
        } finally {
            for (const name of lockedNodes) {
                this.nodes.get(name)!.pendingUpLocks--;
            }
        }

        if (forwardErrors.length === 0) {
            return;
        }

        if (policy === 'halt') {
            throw forwardErrors[0];
        }

        if (policy === 'isolate') {
            if (forwardErrors.length === 1) {
                throw forwardErrors[0];
            }
            throw new AggregateError(
                forwardErrors,
                `Task execution failed with ${forwardErrors.length} isolated errors.`,
            );
        }

        // policy === 'rollback'
        // 1. 将本次调用中正向失败的节点重置回 'idle'（未执行成功，不触发 revert）
        for (const failedName of failedInSession) {
            const failedNode = this.nodes.get(failedName);
            if (failedNode && failedNode.state === 'failed') {
                failedNode.output = undefined;
                failedNode.state = 'idle';
            }
        }

        // 2. 对本次调用中新执行成功的节点按严格逆拓扑序执行补偿回退
        const rollbackErrors =
            newlyExecuted.size > 0
                ? await this.runBackwardSubgraph(newlyExecuted, true)
                : [];

        const allErrors = [...forwardErrors, ...rollbackErrors];
        if (allErrors.length === 1) {
            throw allErrors[0];
        }
        throw new AggregateError(
            allErrors,
            'Task execution failed and encountered additional errors during rollback.',
        );
    }

    /**
     * 在给定子图上按严格逆拓扑序（先子孙、后自身）并发回退已执行节点。
     * @param subgraph 待回退的目标节点集合
     * @param restrictToSubgraph 若为 true（如 rollback 场景），仅回退集合内的节点，但若集合外有已执行子节点则不越权破坏不变量
     */
    private async runBackwardSubgraph(
        subgraph: Set<string>,
        restrictToSubgraph: boolean = false,
    ): Promise<unknown[]> {
        const activeRevertNodes = new Set<string>();

        for (const name of subgraph) {
            const node = this.nodes.get(name)!;
            if (node.state === 'failed') {
                node.output = undefined;
                node.state = 'idle';
                continue;
            }
            if (node.state === 'executed' || node.state === 'reverting') {
                activeRevertNodes.add(name);
            }
        }

        if (activeRevertNodes.size === 0) {
            return [];
        }

        const remainingChildren = new Map<string, number>();
        const localParents = new Map<string, string[]>();
        const initialLeaves: string[] = [];

        for (const name of activeRevertNodes) {
            const children = this.dependents.get(name);
            let activeChildCount = 0;

            if (children) {
                for (const childName of children) {
                    if (activeRevertNodes.has(childName)) {
                        activeChildCount++;
                        let parents = localParents.get(childName);
                        if (!parents) {
                            parents = [];
                            localParents.set(childName, parents);
                        }
                        parents.push(name);
                    } else if (restrictToSubgraph) {
                        const externalChild = this.nodes.get(childName);
                        if (
                            externalChild &&
                            (externalChild.state === 'executed' ||
                                externalChild.state === 'reverting' ||
                                externalChild.state === 'running')
                        ) {
                            // 外部并发调用依赖了该节点，不能越权回退其父节点
                            activeChildCount++;
                        }
                    }
                }
            }

            remainingChildren.set(name, activeChildCount);
            if (activeChildCount === 0) {
                initialLeaves.push(name);
            }
        }

        if (initialLeaves.length === 0) {
            return [];
        }

        const lockedNodes = new Set<string>(activeRevertNodes);
        for (const name of lockedNodes) {
            this.nodes.get(name)!.pendingDownLocks++;
        }
        const unlockNode = (name: string) => {
            if (lockedNodes.delete(name)) {
                this.nodes.get(name)!.pendingDownLocks--;
            }
        };

        const revertErrors: unknown[] = [];

        try {
            await new Promise<void>((resolveDone) => {
                let activeCount = 1;

                const checkDone = () => {
                    activeCount--;
                    if (activeCount === 0) {
                        resolveDone();
                    }
                };

                const launchRevert = (name: string) => {
                    const node = this.nodes.get(name)!;
                    const promise = this.startOrJoinBackwardNode(node);

                    activeCount++;
                    promise.then(
                        () => {
                            unlockNode(name);
                            const parents = localParents.get(name);
                            if (parents) {
                                for (const parentName of parents) {
                                    const left =
                                        remainingChildren.get(parentName)! - 1;
                                    remainingChildren.set(parentName, left);
                                    if (left === 0) {
                                        launchRevert(parentName);
                                    }
                                }
                            }
                            checkDone();
                        },
                        (err) => {
                            unlockNode(name);
                            revertErrors.push(err);
                            checkDone();
                        },
                    );
                };

                for (const leafName of initialLeaves) {
                    launchRevert(leafName);
                }

                checkDone();
            });
        } finally {
            for (const name of lockedNodes) {
                this.nodes.get(name)!.pendingDownLocks--;
            }
        }

        return revertErrors;
    }
}
