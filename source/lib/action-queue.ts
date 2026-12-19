'use strict';

/**
 * 单个可逆动作命令接口（同时支持纯对象字面量与 class 实现）
 */
export interface ActionCommand<TContext = void, TResult = void> {
    /** 可选人类可读标签，用于 UI 展示（如 "移动图层"、"修改字号"） */
    readonly label?: string;

    /**
     * 正向执行逻辑（首次执行及 redo 重做时调用）
     */
    execute(context: TContext): TResult | Promise<TResult>;

    /**
     * 逆向撤销逻辑（undo 撤销及事务失败回滚时调用）
     */
    undo(context: TContext): void | Promise<void>;

    /**
     * 可选：连续高频微操作原地合并钩子（Coalescing）。
     * 当新命令 next 已成功执行 execute() 后，若当前命令位于同一作用域栈顶且 merge(next) 返回 true：
     * 表示当前命令已原地吸收 next 的最终状态，队列将不再把 next 作为新节点重复压栈。
     */
    merge?(next: ActionCommand<TContext, any>): boolean;
}

/**
 * 多个子命令组成的原子复合命令（取代 v1.x 的 ActionList）
 */
export class CompositeCommand<TContext = void>
    implements ActionCommand<TContext, void>
{
    readonly label?: string;
    readonly commands: readonly ActionCommand<TContext, any>[];

    constructor(
        commands: readonly ActionCommand<TContext, any>[],
        label?: string,
    ) {
        this.commands = Object.freeze([...commands]);
        if (label !== undefined) {
            this.label = label;
        }
    }

    /** 按 commands 正序（0 -> length - 1）依次 await 执行每个子命令的 execute(context) */
    async execute(context: TContext): Promise<void> {
        for (let i = 0; i < this.commands.length; i++) {
            await this.commands[i].execute(context);
        }
    }

    /** 按 commands 逆序（length - 1 -> 0）依次 await 执行每个子命令的 undo(context) */
    async undo(context: TContext): Promise<void> {
        for (let i = this.commands.length - 1; i >= 0; i--) {
            await this.commands[i].undo(context);
        }
    }
}

export interface BatchOptions {
    /** 复合事务提交后生成的 CompositeCommand 标签名 */
    label?: string;
}

export interface ActionQueueOptions<TContext = void> {
    /** 注入给所有命令 execute / undo 的共享上下文对象 */
    context?: TContext;
    /**
     * undoStack 最大保存历史步数（必须为 >= 0 的整数或 Infinity，默认 Infinity；
     * 传入负数、小数或 NaN 时抛出 RangeError）
     */
    maxHistory?: number;
}

/** 供 UI 层读取或订阅的只读状态快照 */
export interface ActionQueueSnapshot {
    readonly canUndo: boolean;
    readonly canRedo: boolean;
    readonly undoCount: number;
    readonly redoCount: number;
    readonly undoLabel: string | undefined;
    readonly redoLabel: string | undefined;
    readonly isBatching: boolean;
}

export type ActionQueueListener = (snapshot: ActionQueueSnapshot) => void;

/**
 * 注入给 transaction(fn) 闭包的隔离事务句柄。
 * 在 transaction 闭包内必须通过此句柄（而非外层 queue）执行子命令，以避免与外层串行锁死锁并隔离并发外部调用。
 */
export interface ActionTransaction<TContext = void> {
    /** 立即执行一个子命令并纳入当前事务记录（支持同事务栈顶 merge 合并） */
    execute<TResult = void>(
        command: ActionCommand<TContext, TResult>,
    ): Promise<TResult>;

    /** 开启嵌套子事务：子事务成功则作为 CompositeCommand 汇入父事务；子事务抛错则仅回滚子事务自身并向上抛错 */
    transaction<T>(
        fn: (tx: ActionTransaction<TContext>) => T | Promise<T>,
        options?: BatchOptions,
    ): Promise<T>;
}

interface ManualBatchFrame<TContext> {
    label?: string;
    commands: ActionCommand<TContext, any>[];
}

export class ActionQueue<TContext = void> {
    /** 当前绑定的共享上下文 */
    readonly context: TContext;

    /** 配置的最大历史容量（默认 Infinity） */
    readonly maxHistory: number;

    private readonly undoStack: ActionCommand<TContext, any>[] = [];
    private readonly redoStack: ActionCommand<TContext, any>[] = [];
    private readonly manualBatches: ManualBatchFrame<TContext>[] = [];
    private readonly listeners: Set<ActionQueueListener> = new Set();

    private activeTransactionDepth: number = 0;
    private serialTail: Promise<void> = Promise.resolve();
    private cachedSnapshot: ActionQueueSnapshot;

    /**
     * 当 TContext 允许 undefined / void 时，options 可省略；
     * 当 TContext 为具体非空类型时，编译期强制要求传入包含 context 的 options。
     */
    constructor(
        ...args: undefined extends TContext
            ? [options?: ActionQueueOptions<TContext>]
            : [options: ActionQueueOptions<TContext> & { context: TContext }]
    ) {
        const options = args[0];
        const rawMaxHistory = options?.maxHistory ?? Infinity;
        if (
            !(
                rawMaxHistory === Infinity ||
                (Number.isInteger(rawMaxHistory) && rawMaxHistory >= 0)
            )
        ) {
            throw new RangeError(
                `Invalid maxHistory "${rawMaxHistory}": expected a non-negative integer or Infinity.`,
            );
        }

        this.context = (options?.context as TContext)!;
        this.maxHistory = rawMaxHistory === 0 ? 0 : rawMaxHistory;
        this.cachedSnapshot = this.createSnapshot();
    }

    /** 是否存在可撤销的历史动作（undoStack.length > 0） */
    get canUndo(): boolean {
        return this.undoStack.length > 0;
    }

    /** 是否存在可重做的历史动作（redoStack.length > 0） */
    get canRedo(): boolean {
        return this.redoStack.length > 0;
    }

    /** 当前可撤销步数 */
    get undoCount(): number {
        return this.undoStack.length;
    }

    /** 当前可重做步数 */
    get redoCount(): number {
        return this.redoStack.length;
    }

    /** 栈顶待撤销命令的 label（无则为 undefined） */
    get undoLabel(): string | undefined {
        return this.undoStack.length > 0
            ? this.undoStack[this.undoStack.length - 1].label
            : undefined;
    }

    /** 栈顶待重做命令的 label（无则为 undefined） */
    get redoLabel(): string | undefined {
        return this.redoStack.length > 0
            ? this.redoStack[this.redoStack.length - 1].label
            : undefined;
    }

    /** 当前是否处于活跃事务或手动批处理录制中 */
    get isBatching(): boolean {
        return (
            this.activeTransactionDepth > 0 || this.manualBatches.length > 0
        );
    }

    /** 获取当前不可变状态快照（未变更时保持引用稳定，兼容 useSyncExternalStore） */
    getSnapshot(): ActionQueueSnapshot {
        return this.cachedSnapshot;
    }

    /**
     * 订阅队列状态变化（栈增删、清空、批处理状态切换时触发）。
     * @returns 取消订阅函数 () => void
     */
    subscribe(listener: ActionQueueListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * 串行执行一个正向命令并记录至历史栈（若当前处于手动 beginBatch 期间，则记录至当前批次缓冲）。
     * @returns 命令 execute(context) 的返回值
     */
    execute<TResult = void>(
        command: ActionCommand<TContext, TResult>,
    ): Promise<TResult> {
        return this.enqueueSerial(async () => {
            const result = await command.execute(this.context);

            if (this.manualBatches.length > 0) {
                const currentBatch =
                    this.manualBatches[this.manualBatches.length - 1];
                this.recordIntoBuffer(currentBatch.commands, command);
                return result;
            }

            const hadRedo = this.redoStack.length > 0;
            this.redoStack.length = 0;

            const changed = this.pushOrMergeTopLevel(command) || hadRedo;
            if (changed) {
                this.notifyListeners();
            }

            return result;
        });
    }

    /**
     * 【推荐】在独占串行锁保护下执行一个原子作用域事务：
     * - 闭包内通过 tx.execute(...) 执行的多个子命令即时生效，闭包成功返回时打包为单个 CompositeCommand 入栈并清空 redoStack；
     * - 若闭包内产生 0 个有效子命令，不向 undoStack 压入空节点，也不清空原有 redoStack；
     * - 若闭包抛出异常，自动将本事务内已执行成功的子命令按逆序逐一执行 undo(context) 回滚，随后向上抛出异常（回滚自身也报错时抛出 AggregateError）。
     */
    transaction<T>(
        fn: (tx: ActionTransaction<TContext>) => T | Promise<T>,
        options?: BatchOptions,
    ): Promise<T> {
        return this.enqueueSerial(async () => {
            const wasBatching = this.isBatching;
            this.activeTransactionDepth++;
            if (!wasBatching) {
                this.notifyListeners();
            }

            try {
                const result = await this.runTransactionScope(
                    fn,
                    options,
                    (packaged) => {
                        if (this.manualBatches.length > 0) {
                            const currentBatch =
                                this.manualBatches[
                                    this.manualBatches.length - 1
                                ];
                            currentBatch.commands.push(packaged);
                        } else {
                            this.redoStack.length = 0;
                            if (this.maxHistory > 0) {
                                this.undoStack.push(packaged);
                                if (this.undoStack.length > this.maxHistory) {
                                    this.undoStack.shift();
                                }
                            }
                        }
                    },
                );
                return result;
            } finally {
                this.activeTransactionDepth--;
                if (!this.isBatching) {
                    this.notifyListeners();
                }
            }
        });
    }

    /**
     * 开启一层手动批处理（支持嵌套调用，适用于 pointerdown -> pointermove -> pointerup 跨事件帧录制）
     */
    beginBatch(options?: BatchOptions): Promise<void> {
        return this.enqueueSerial(async () => {
            const wasBatching = this.isBatching;
            this.manualBatches.push({
                label: options?.label,
                commands: [],
            });
            if (!wasBatching) {
                this.notifyListeners();
            }
        });
    }

    /**
     * 提交当前最内层手动批处理：
     * - 若嵌套深度归零且包含子命令，生成 CompositeCommand 压入 undoStack 并清空 redoStack；
     * - 若当前未处于手动批处理中，抛出 Error。
     */
    commitBatch(): Promise<void> {
        return this.enqueueSerial(async () => {
            if (this.manualBatches.length === 0) {
                throw new Error('Cannot commitBatch: no active batch.');
            }

            this.commitInnermostManualBatch();
            if (!this.isBatching) {
                this.notifyListeners();
            }
        });
    }

    /**
     * 中止并回滚当前最内层手动批处理：
     * - 将该层批次内已执行的子命令按逆序逐一 await undo(context) 撤销副作用并丢弃，递减批次深度；
     * - 若当前未处于手动批处理中，抛出 Error。
     */
    abortBatch(): Promise<void> {
        return this.enqueueSerial(async () => {
            if (this.manualBatches.length === 0) {
                throw new Error('Cannot abortBatch: no active batch.');
            }

            const frame = this.manualBatches.pop()!;
            let rollbackErrors: unknown[] = [];
            try {
                rollbackErrors = await this.rollbackCommands(frame.commands);
            } finally {
                if (!this.isBatching) {
                    this.notifyListeners();
                }
            }

            if (rollbackErrors.length === 1) {
                throw rollbackErrors[0];
            }
            if (rollbackErrors.length > 1) {
                throw new AggregateError(
                    rollbackErrors,
                    `Abort batch encountered ${rollbackErrors.length} errors during rollback.`,
                );
            }
        });
    }

    /**
     * 撤销栈顶动作：
     * - 若存在未提交的手动批处理（beginBatch），先自动逐层 commitBatch 封包后再执行撤销；
     * - 若无动作可撤销，返回 false；成功撤销并将该命令移入 redoStack 后返回 true。
     */
    undo(): Promise<boolean> {
        return this.enqueueSerial(async () => {
            let batchStateChanged = false;
            if (this.manualBatches.length > 0) {
                batchStateChanged = true;
                while (this.manualBatches.length > 0) {
                    this.commitInnermostManualBatch();
                }
            }

            if (this.undoStack.length === 0) {
                if (batchStateChanged) {
                    this.notifyListeners();
                }
                return false;
            }

            const top = this.undoStack[this.undoStack.length - 1];
            try {
                await top.undo(this.context);
            } catch (err) {
                if (batchStateChanged) {
                    this.notifyListeners();
                }
                throw err;
            }

            this.undoStack.pop();
            this.redoStack.push(top);
            this.notifyListeners();
            return true;
        });
    }

    /**
     * 重做栈顶动作：
     * - 若存在未提交的手动批处理（beginBatch），先自动逐层 commitBatch 封包后再执行重做；
     * - 若无动作可重做，返回 false；成功执行命令 execute(context) 并移回 undoStack 后返回 true。
     */
    redo(): Promise<boolean> {
        return this.enqueueSerial(async () => {
            let batchStateChanged = false;
            if (this.manualBatches.length > 0) {
                batchStateChanged = true;
                while (this.manualBatches.length > 0) {
                    this.commitInnermostManualBatch();
                }
            }

            if (this.redoStack.length === 0) {
                if (batchStateChanged) {
                    this.notifyListeners();
                }
                return false;
            }

            const top = this.redoStack[this.redoStack.length - 1];
            try {
                await top.execute(this.context);
            } catch (err) {
                if (batchStateChanged) {
                    this.notifyListeners();
                }
                throw err;
            }

            this.redoStack.pop();
            this.undoStack.push(top);
            this.notifyListeners();
            return true;
        });
    }

    /**
     * 清空 undoStack 与 redoStack（若处于手动批处理中，直接丢弃未提交批次缓冲并重置批次深度，不触发逆向 undo）。
     */
    clear(): Promise<void> {
        return this.enqueueSerial(async () => {
            const hadState =
                this.undoStack.length > 0 ||
                this.redoStack.length > 0 ||
                this.manualBatches.length > 0;

            this.undoStack.length = 0;
            this.redoStack.length = 0;
            this.manualBatches.length = 0;

            if (hadState) {
                this.notifyListeners();
            }
        });
    }

    private enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
        const resultPromise = this.serialTail.then(task, task);
        this.serialTail = resultPromise.then(
            () => undefined,
            () => undefined,
        );
        return resultPromise;
    }

    private recordIntoBuffer(
        buffer: ActionCommand<TContext, any>[],
        command: ActionCommand<TContext, any>,
    ): void {
        if (buffer.length > 0) {
            const top = buffer[buffer.length - 1];
            if (typeof top.merge === 'function' && top.merge(command) === true) {
                return;
            }
        }
        buffer.push(command);
    }

    private pushOrMergeTopLevel(
        command: ActionCommand<TContext, any>,
    ): boolean {
        if (this.undoStack.length > 0) {
            const top = this.undoStack[this.undoStack.length - 1];
            if (typeof top.merge === 'function' && top.merge(command) === true) {
                return true;
            }
        }

        if (this.maxHistory === 0) {
            return false;
        }

        this.undoStack.push(command);
        if (this.undoStack.length > this.maxHistory) {
            this.undoStack.shift();
        }
        return true;
    }

    private packageBatchCommands(
        commands: ActionCommand<TContext, any>[],
        label?: string,
    ): ActionCommand<TContext, any> {
        if (commands.length === 1 && label === undefined) {
            return commands[0];
        }
        return new CompositeCommand(commands, label);
    }

    private commitInnermostManualBatch(): void {
        const frame = this.manualBatches.pop()!;
        if (frame.commands.length === 0) {
            return;
        }

        const packaged = this.packageBatchCommands(frame.commands, frame.label);

        if (this.manualBatches.length > 0) {
            const parent = this.manualBatches[this.manualBatches.length - 1];
            parent.commands.push(packaged);
            return;
        }

        this.redoStack.length = 0;
        if (this.maxHistory > 0) {
            this.undoStack.push(packaged);
            if (this.undoStack.length > this.maxHistory) {
                this.undoStack.shift();
            }
        }
    }

    private async runTransactionScope<T>(
        fn: (tx: ActionTransaction<TContext>) => T | Promise<T>,
        options: BatchOptions | undefined,
        onCommit: (packaged: ActionCommand<TContext, any>) => void,
    ): Promise<T> {
        const scopeCommands: ActionCommand<TContext, any>[] = [];
        let scopeTail: Promise<void> = Promise.resolve();
        let scopeClosed = false;

        const enqueueScope = <R>(op: () => Promise<R>): Promise<R> => {
            const res = scopeTail.then(op, op);
            scopeTail = res.then(
                () => undefined,
                () => undefined,
            );
            return res;
        };

        const tx: ActionTransaction<TContext> = {
            execute: <TResult = void>(
                command: ActionCommand<TContext, TResult>,
            ): Promise<TResult> => {
                return enqueueScope(async () => {
                    if (scopeClosed) {
                        throw new Error(
                            'Cannot execute command on a completed transaction.',
                        );
                    }
                    const res = await command.execute(this.context);
                    this.recordIntoBuffer(scopeCommands, command);
                    return res;
                });
            },
            transaction: <U>(
                subFn: (subTx: ActionTransaction<TContext>) => U | Promise<U>,
                subOptions?: BatchOptions,
            ): Promise<U> => {
                return enqueueScope(async () => {
                    if (scopeClosed) {
                        throw new Error(
                            'Cannot start sub-transaction on a completed transaction.',
                        );
                    }
                    return await this.runTransactionScope(
                        subFn,
                        subOptions,
                        (subPackaged) => {
                            scopeCommands.push(subPackaged);
                        },
                    );
                });
            },
        };

        let result: T;
        try {
            result = await fn(tx);
            await scopeTail;
            scopeClosed = true;
        } catch (originalError) {
            await scopeTail;
            scopeClosed = true;
            const rollbackErrors = await this.rollbackCommands(scopeCommands);
            if (rollbackErrors.length > 0) {
                throw new AggregateError(
                    [originalError, ...rollbackErrors],
                    'Transaction failed and encountered errors during rollback.',
                );
            }
            throw originalError;
        }

        if (scopeCommands.length > 0) {
            const packaged = this.packageBatchCommands(
                scopeCommands,
                options?.label,
            );
            onCommit(packaged);
        }

        return result;
    }

    private async rollbackCommands(
        commands: readonly ActionCommand<TContext, any>[],
    ): Promise<unknown[]> {
        const errors: unknown[] = [];
        for (let i = commands.length - 1; i >= 0; i--) {
            try {
                await commands[i].undo(this.context);
            } catch (err) {
                errors.push(err);
            }
        }
        return errors;
    }

    private createSnapshot(): ActionQueueSnapshot {
        return Object.freeze({
            canUndo: this.canUndo,
            canRedo: this.canRedo,
            undoCount: this.undoCount,
            redoCount: this.redoCount,
            undoLabel: this.undoLabel,
            redoLabel: this.redoLabel,
            isBatching: this.isBatching,
        });
    }

    private notifyListeners(): void {
        const snapshot = this.createSnapshot();
        this.cachedSnapshot = snapshot;
        if (this.listeners.size === 0) {
            return;
        }
        const currentListeners = Array.from(this.listeners);
        for (let i = 0; i < currentListeners.length; i++) {
            currentListeners[i](snapshot);
        }
    }
}
