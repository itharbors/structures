'use strict';

import { EventEmitter } from './event';

export type TaskManagerState = 'idle' | 'running' | 'paused';

export interface TaskManagerOptions {
    /** 队列可选名称标识（默认 ''） */
    name?: string;
    /** 最大并发任务数（正整数 >= 1，默认 1；非法值抛 RangeError） */
    concurrency?: number;
    /**
     * 入队后是否自动开始调度（默认 true）。
     * 设为 false 时，队列初始处于 'paused' 状态，需显式调用 start() 后才开始消费任务（便于批量装载后统一起跑）。
     */
    autoStart?: boolean;
    /** 可选：内部事件监听器抛错时的隔离回调（透传给基类 EventEmitter） */
    onListenerError?: (error: unknown, event: string | symbol) => void;
}

export interface ManagedTaskContext {
    /** 组合了外部 signal、执行期 timeout 的综合 AbortSignal */
    readonly signal: AbortSignal;
}

export type ManagedTask<TResult = unknown> = (
    context: ManagedTaskContext,
) => TResult | Promise<TResult>;

export interface AddTaskOptions {
    /** 调度优先级（有限数字，默认 0；越大越优先，NaN / Infinity 抛 RangeError） */
    priority?: number;
    /** 单任务执行期超时毫秒数（正有限数；仅从任务进入 active 态开始计时） */
    timeout?: number;
    /** 外部取消信号 */
    signal?: AbortSignal;
    /** 可选任务业务标识，透传给生命周期事件便于追踪 */
    id?: string;
}

export interface TaskProgressSnapshot {
    readonly state: TaskManagerState;
    readonly pendingCount: number;
    readonly activeCount: number;
    readonly completedCount: number;
    readonly failedCount: number;
    readonly totalCount: number;
    /** 完成比例 0 ~ 1：totalCount 为 0 时为 0，否则为 (completedCount + failedCount) / totalCount */
    readonly progress: number;
}

/**
 * 任务在获得并发槽开始执行后，超过 timeout 毫秒仍未完成时抛出
 */
export class TaskTimeoutError extends Error {
    readonly timeout: number;
    readonly taskId?: string;

    constructor(timeout: number, taskId?: string) {
        const prefix = taskId !== undefined ? `Task "${taskId}"` : 'Task';
        super(`${prefix} timed out after ${timeout}ms.`);
        this.name = 'TaskTimeoutError';
        this.timeout = timeout;
        if (taskId !== undefined) {
            this.taskId = taskId;
        }
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * 任务因外部 AbortSignal 或调用 clearPending() 被取消时抛出
 */
export class TaskAbortError extends Error {
    readonly taskId?: string;
    readonly cause?: unknown;

    constructor(taskId?: string, cause?: unknown) {
        const prefix = taskId !== undefined ? `Task "${taskId}"` : 'Task';
        super(`${prefix} was aborted.`);
        this.name = 'TaskAbortError';
        if (taskId !== undefined) {
            this.taskId = taskId;
        }
        if (cause !== undefined) {
            this.cause = cause;
        }
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export type TaskManagerEventMap = {
    /** 队列启动开始消费（首次自动启动或手动调用 start()） */
    start: () => void;
    /** 调用 pause() 进入暂停态 */
    pause: () => void;
    /** 调用 resume() 从暂停态恢复运行 */
    resume: () => void;
    /** 单个任务成功完成 */
    taskComplete: (info: {
        id?: string;
        result: unknown;
        snapshot: TaskProgressSnapshot;
    }) => void;
    /** 单个任务失败（含业务抛错、超时或取消） */
    taskError: (
        error: unknown,
        info: { id?: string; snapshot: TaskProgressSnapshot },
    ) => void;
    /** 每次任务入队、完成、失败或清理导致进度计数变化时触发 */
    progress: (snapshot: TaskProgressSnapshot) => void;
    /** 所有待执行与执行中任务均已排空（pendingCount === 0 && activeCount === 0）且队列未暂停时触发 */
    idle: (snapshot: TaskProgressSnapshot) => void;
};

interface PendingTaskEntry {
    readonly seq: number;
    readonly priority: number;
    readonly id?: string;
    readonly timeout?: number;
    readonly externalSignal?: AbortSignal;
    task: ManagedTask<any> | null;
    readonly resolve: (value: any) => void;
    readonly reject: (reason: unknown) => void;
    onPendingAbort?: () => void;
    heapIndex: number;
}

/**
 * 支持按索引 O(log n) 定点删除的优先级最大堆（同优先级按 seq 升序保持严格稳定 FIFO）
 */
class PendingTaskHeap {
    private readonly items: PendingTaskEntry[] = [];

    get size(): number {
        return this.items.length;
    }

    push(entry: PendingTaskEntry): void {
        const idx = this.items.length;
        entry.heapIndex = idx;
        this.items.push(entry);
        this.siftUp(idx);
    }

    pop(): PendingTaskEntry {
        const top = this.items[0];
        top.heapIndex = -1;
        const last = this.items.pop()!;
        if (this.items.length > 0) {
            this.items[0] = last;
            last.heapIndex = 0;
            this.siftDown(0);
        }
        return top;
    }

    remove(entry: PendingTaskEntry): void {
        const idx = entry.heapIndex;
        entry.heapIndex = -1;
        const last = this.items.pop()!;
        if (idx < this.items.length) {
            this.items[idx] = last;
            last.heapIndex = idx;
            this.siftUp(idx);
            this.siftDown(last.heapIndex);
        }
    }

    drainAllInEnqueueOrder(): PendingTaskEntry[] {
        const all = this.items.splice(0, this.items.length);
        for (let i = 0; i < all.length; i++) {
            all[i].heapIndex = -1;
        }
        all.sort((a, b) => a.seq - b.seq);
        return all;
    }

    private isHigher(a: PendingTaskEntry, b: PendingTaskEntry): boolean {
        if (a.priority !== b.priority) {
            return a.priority > b.priority;
        }
        return a.seq < b.seq;
    }

    private siftUp(index: number): void {
        let curr = index;
        while (curr > 0) {
            const parent = (curr - 1) >> 1;
            if (!this.isHigher(this.items[curr], this.items[parent])) {
                break;
            }
            this.swap(curr, parent);
            curr = parent;
        }
    }

    private siftDown(index: number): void {
        const len = this.items.length;
        let curr = index;
        while (true) {
            const left = (curr << 1) + 1;
            const right = left + 1;
            let best = curr;

            if (left < len && this.isHigher(this.items[left], this.items[best])) {
                best = left;
            }
            if (
                right < len &&
                this.isHigher(this.items[right], this.items[best])
            ) {
                best = right;
            }
            if (best === curr) {
                break;
            }
            this.swap(curr, best);
            curr = best;
        }
    }

    private swap(i: number, j: number): void {
        const a = this.items[i];
        const b = this.items[j];
        this.items[i] = b;
        this.items[j] = a;
        b.heapIndex = i;
        a.heapIndex = j;
    }
}

function assertValidConcurrency(concurrency: number): void {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
        throw new RangeError(
            `Invalid concurrency "${concurrency}": expected an integer >= 1.`,
        );
    }
}

export class TaskManager extends EventEmitter<TaskManagerEventMap> {
    /** 队列名称 */
    readonly name: string;

    private _concurrency: number;
    private _state: TaskManagerState;
    private _activeCount: number = 0;
    private _completedCount: number = 0;
    private _failedCount: number = 0;
    private nextSeq: number = 0;

    private hasStarted: boolean = false;
    private explicitlyPaused: boolean = false;
    private isDraining: boolean = false;

    private readonly pendingHeap: PendingTaskHeap = new PendingTaskHeap();
    private idleWaiters: Array<() => void> = [];

    constructor(options?: TaskManagerOptions) {
        super({ onError: options?.onListenerError });

        const concurrency = options?.concurrency ?? 1;
        assertValidConcurrency(concurrency);

        this.name = options?.name ?? '';
        this._concurrency = concurrency;

        const autoStart = options?.autoStart ?? true;
        this._state = autoStart ? 'idle' : 'paused';
    }

    /** 当前队列状态：'idle'（未启动或已排空静默）| 'running' | 'paused' */
    get state(): TaskManagerState {
        return this._state;
    }

    /** 当前最大并发度（支持运行期动态读写调整：调大时立即补齐并发槽，调小时自然回落；赋非法值抛 RangeError） */
    get concurrency(): number {
        return this._concurrency;
    }

    set concurrency(value: number) {
        assertValidConcurrency(value);
        const prev = this._concurrency;
        this._concurrency = value;
        if (
            value > prev &&
            this._state === 'running' &&
            this.pendingHeap.size > 0
        ) {
            this.drainQueue();
        }
    }

    /** 等待出队的任务数 */
    get pendingCount(): number {
        return this.pendingHeap.size;
    }

    /** 正在占用并发槽执行的任务数 */
    get activeCount(): number {
        return this._activeCount;
    }

    /** 累计成功完成的任务数 */
    get completedCount(): number {
        return this._completedCount;
    }

    /** 累计失败/超时/取消的任务数 */
    get failedCount(): number {
        return this._failedCount;
    }

    /** 当前统计周期内的总任务数（pendingCount + activeCount + completedCount + failedCount） */
    get totalCount(): number {
        return (
            this.pendingHeap.size +
            this._activeCount +
            this._completedCount +
            this._failedCount
        );
    }

    /** 当前进度比例（0 ~ 1） */
    get progress(): number {
        const total = this.totalCount;
        if (total === 0) {
            return 0;
        }
        return (this._completedCount + this._failedCount) / total;
    }

    /** 获取不可变进度快照 */
    getSnapshot(): TaskProgressSnapshot {
        return Object.freeze({
            state: this._state,
            pendingCount: this.pendingHeap.size,
            activeCount: this._activeCount,
            completedCount: this._completedCount,
            failedCount: this._failedCount,
            totalCount: this.totalCount,
            progress: this.progress,
        });
    }

    /**
     * 向队列添加一个异步或同步任务，返回该任务自身的结果 Promise：
     * - 若传入的 options.signal 已处于 aborted 状态，立即返回 rejected TaskAbortError，不入队、不污染进度计数器；
     * - 若入队后在排队等待期间触发 signal abort，立即从 pending 队列移除，计入 failedCount，触发 taskError/progress，并以 TaskAbortError 拒绝该任务的返回 Promise。
     */
    add<TResult = unknown>(
        task: ManagedTask<TResult>,
        options?: AddTaskOptions,
    ): Promise<TResult> {
        const priority = options?.priority ?? 0;
        if (!Number.isFinite(priority)) {
            return Promise.reject(
                new RangeError(
                    `Invalid task priority "${priority}": expected a finite number.`,
                ),
            );
        }

        const timeout = options?.timeout;
        if (
            timeout !== undefined &&
            !(timeout > 0 && Number.isFinite(timeout))
        ) {
            return Promise.reject(
                new RangeError(
                    `Invalid task timeout "${timeout}": expected a positive finite number.`,
                ),
            );
        }

        const externalSignal = options?.signal;
        if (externalSignal?.aborted) {
            return Promise.reject(
                new TaskAbortError(options?.id, externalSignal.reason),
            );
        }

        return new Promise<TResult>((resolve, reject) => {
            const entry: PendingTaskEntry = {
                seq: this.nextSeq++,
                priority,
                id: options?.id,
                timeout,
                externalSignal,
                task,
                resolve,
                reject,
                heapIndex: -1,
            };

            if (externalSignal) {
                const onPendingAbort = () => {
                    this.pendingHeap.remove(entry);
                    entry.onPendingAbort = undefined;
                    entry.task = null;
                    this._failedCount++;

                    const abortErr = new TaskAbortError(
                        entry.id,
                        externalSignal.reason,
                    );
                    entry.reject(abortErr);

                    const snapshot = this.getSnapshot();
                    const errInfo: {
                        id?: string;
                        snapshot: TaskProgressSnapshot;
                    } = { snapshot };
                    if (entry.id !== undefined) {
                        errInfo.id = entry.id;
                    }
                    this.fireEvent('taskError', abortErr, errInfo);
                    this.fireEvent('progress', snapshot);
                    this.checkAndResolveIdleWaiters();
                };

                entry.onPendingAbort = onPendingAbort;
                externalSignal.addEventListener('abort', onPendingAbort, {
                    once: true,
                });
            }

            this.pendingHeap.push(entry);

            if (this._state === 'idle') {
                this._state = 'running';
                if (!this.hasStarted) {
                    this.hasStarted = true;
                    this.fireEvent('start');
                }
            }

            if (this._state === 'running') {
                this.drainQueue();
            }

            const enqueueSnapshot = this.getSnapshot();
            this.fireEvent('progress', enqueueSnapshot);
        });
    }

    /**
     * 批量添加多个同配置任务，等价于 Promise.all(tasks.map(t => this.add(t, options)))
     */
    addAll<TResult = unknown>(
        tasks: readonly ManagedTask<TResult>[],
        options?: AddTaskOptions,
    ): Promise<TResult[]> {
        return Promise.all(tasks.map((task) => this.add(task, options)));
    }

    /**
     * 启动队列（针对 autoStart: false 的初始队列，或已 pause 的队列等价恢复启动）
     */
    start(): void {
        if (this._state !== 'paused') {
            return;
        }

        const hasWork = this.pendingHeap.size > 0 || this._activeCount > 0;
        this._state = hasWork ? 'running' : 'idle';

        if (!this.hasStarted && !this.explicitlyPaused) {
            this.hasStarted = true;
            this.fireEvent('start');
        } else {
            this.hasStarted = true;
            this.fireEvent('resume');
        }

        if (this._state === 'running') {
            this.drainQueue();
        }
    }

    /**
     * 暂停后续待执行任务的出队（已在 active 执行中的任务继续执行完毕）
     */
    pause(): void {
        if (this._state === 'paused') {
            return;
        }
        this._state = 'paused';
        this.explicitlyPaused = true;
        this.fireEvent('pause');
    }

    /**
     * 从 paused 状态恢复并发出队调度
     */
    resume(): void {
        if (this._state !== 'paused') {
            return;
        }

        const hasWork = this.pendingHeap.size > 0 || this._activeCount > 0;
        this._state = hasWork ? 'running' : 'idle';
        this.hasStarted = true;
        this.fireEvent('resume');

        if (this._state === 'running') {
            this.drainQueue();
        }
    }

    /**
     * 取消并清空当前所有尚在 pending 队列中等待的任务：
     * - 每个被清空的等待任务均收到 TaskAbortError rejection（不静默悬挂 Promise！）；
     * - 不中断已在 active 执行中的任务。
     */
    clearPending(): void {
        if (this.pendingHeap.size === 0) {
            return;
        }

        const entries = this.pendingHeap.drainAllInEnqueueOrder();
        const cancelledList: Array<{
            id?: string;
            err: TaskAbortError;
        }> = [];

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (entry.externalSignal) {
                entry.externalSignal.removeEventListener(
                    'abort',
                    entry.onPendingAbort!,
                );
                entry.onPendingAbort = undefined;
            }
            entry.task = null;
            this._failedCount++;

            const err = new TaskAbortError(entry.id, 'Cleared pending tasks');
            entry.reject(err);
            cancelledList.push({ id: entry.id, err });
        }

        const snapshot = this.getSnapshot();
        for (let i = 0; i < cancelledList.length; i++) {
            const item = cancelledList[i];
            const info: { id?: string; snapshot: TaskProgressSnapshot } = {
                snapshot,
            };
            if (item.id !== undefined) {
                info.id = item.id;
            }
            this.fireEvent('taskError', item.err, info);
        }

        this.fireEvent('progress', snapshot);
        this.checkAndResolveIdleWaiters();
    }

    /**
     * 将历史统计计数器（completedCount 与 failedCount）归零，便于开启下一批次的 0 -> 1 进度统计。
     */
    resetStats(): void {
        this._completedCount = 0;
        this._failedCount = 0;
    }

    /**
     * 返回一个在队列彻底排空（pendingCount === 0 && activeCount === 0）时 resolve 的 Promise：
     * - 若当前已经满足排空条件，立即 resolve；
     * - 注意：即使队列处于 paused 状态但尚有 pending 任务未跑完，onIdle() 会继续等待直至 resume 跑完或 clearPending 清空。
     */
    onIdle(): Promise<void> {
        if (this.pendingHeap.size === 0 && this._activeCount === 0) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            this.idleWaiters.push(resolve);
        });
    }

    private drainQueue(): void {
        if (this.isDraining) {
            return;
        }
        this.isDraining = true;
        try {
            while (
                this._state === 'running' &&
                this._activeCount < this._concurrency &&
                this.pendingHeap.size > 0
            ) {
                const entry = this.pendingHeap.pop()!;
                this.launchActiveTask(entry);
            }
        } finally {
            this.isDraining = false;
        }
    }

    private launchActiveTask(entry: PendingTaskEntry): void {
        if (entry.externalSignal) {
            entry.externalSignal.removeEventListener(
                'abort',
                entry.onPendingAbort!,
            );
            entry.onPendingAbort = undefined;
        }

        const fn = entry.task!;
        // 立即释放堆节点对任务闭包的引用，杜绝历史引用驻留
        entry.task = null;

        const { id, timeout, externalSignal, resolve, reject } = entry;
        this._activeCount++;

        const controller = new AbortController();
        const context: ManagedTaskContext = Object.freeze({
            signal: controller.signal,
        });

        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onActiveAbort: (() => void) | undefined;

        const cleanupTimersAndSignals = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            if (externalSignal && onActiveAbort) {
                externalSignal.removeEventListener('abort', onActiveAbort);
                onActiveAbort = undefined;
            }
        };

        const finishTask = (ok: boolean, payload: unknown) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanupTimersAndSignals();

            this._activeCount--;
            if (ok) {
                this._completedCount++;
                resolve(payload);
            } else {
                this._failedCount++;
                reject(payload);
            }

            // 立即推进并发槽位周转，不受后续外部事件监听器耗时影响
            if (this._state === 'running') {
                this.drainQueue();
            }

            let becameIdle = false;
            if (this.pendingHeap.size === 0 && this._activeCount === 0) {
                if (this._state === 'running') {
                    this._state = 'idle';
                    becameIdle = true;
                }
            }

            const snapshot = this.getSnapshot();
            if (ok) {
                const info: {
                    id?: string;
                    result: unknown;
                    snapshot: TaskProgressSnapshot;
                } = {
                    result: payload,
                    snapshot,
                };
                if (id !== undefined) {
                    info.id = id;
                }
                this.fireEvent('taskComplete', info);
            } else {
                const info: {
                    id?: string;
                    snapshot: TaskProgressSnapshot;
                } = {
                    snapshot,
                };
                if (id !== undefined) {
                    info.id = id;
                }
                this.fireEvent('taskError', payload, info);
            }

            this.fireEvent('progress', snapshot);
            if (becameIdle) {
                this.fireEvent('idle', snapshot);
            }
            this.checkAndResolveIdleWaiters();
        };

        if (externalSignal) {
            onActiveAbort = () => {
                const abortErr = new TaskAbortError(id, externalSignal.reason);
                controller.abort(externalSignal.reason);
                finishTask(false, abortErr);
            };
            externalSignal.addEventListener('abort', onActiveAbort, {
                once: true,
            });
        }

        if (timeout !== undefined) {
            timer = setTimeout(() => {
                const timeoutErr = new TaskTimeoutError(timeout, id);
                controller.abort(timeoutErr);
                finishTask(false, timeoutErr);
            }, timeout);
        }

        (async () => await fn(context))().then(
            (result) => {
                finishTask(true, result);
            },
            (err) => {
                finishTask(false, err);
            },
        );
    }

    private checkAndResolveIdleWaiters(): void {
        if (
            this.pendingHeap.size === 0 &&
            this._activeCount === 0 &&
            this.idleWaiters.length > 0
        ) {
            const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
            for (let i = 0; i < waiters.length; i++) {
                waiters[i]();
            }
        }
    }

    private fireEvent<K extends keyof TaskManagerEventMap>(
        event: K,
        ...args: Parameters<TaskManagerEventMap[K]>
    ): void {
        void this.emit(event, ...args).catch(() => {
            // 若调用方未提供 onListenerError 且外部监听器抛错，避免后台未捕获拒绝崩溃进程
        });
    }
}
