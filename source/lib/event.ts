'use strict';

/**
 * 默认通用事件映射表：键支持 string | symbol，值为任意函数签名
 */
export type DefaultEventMap = Record<string | symbol, (...args: any[]) => any>;

/**
 * 监听器函数类型：在兼容原函数参数列表的同时，允许同步返回或返回 Promise
 */
/**
 * 监听器函数类型：
 * - 当事件声明返回 void 时，兼容简写箭头函数（如 () => arr.push(x)）与 async () => void；
 * - 当事件声明具体非 void 返回类型时，严格校验同步或异步 Promise 返回值类型。
 */
export type EventListener<F extends (...args: any[]) => any> =
    0 extends 1 & ReturnType<F>
        ? (...args: Parameters<F>) => any
        : [ReturnType<F>] extends [void]
          ?
                | ((...args: Parameters<F>) => void)
                | ((...args: Parameters<F>) => Promise<void>)
          : (
                ...args: Parameters<F>
            ) => ReturnType<F> | Promise<Awaited<ReturnType<F>>>;

export interface EventEmitterOptions {
    /**
     * 可选监听器异常处理器：
     * - 未提供（默认）时：emit / emitParallel 中监听器抛错将直接向上 reject；
     * - 提供时：捕获单个监听器异常并调用 onError(error, event)，继续执行其余监听器。
     */
    onError?: (error: unknown, event: string | symbol) => void;
}

export interface WaitForOptions<TArgs extends any[] = any[]> {
    /** 等待超时毫秒数（正有限数；超时后自动清理监听器并 reject EventTimeoutError） */
    timeout?: number;
    /** 外部取消信号（已取消或等待期间取消时自动清理监听器并 reject EventAbortError） */
    signal?: AbortSignal;
    /** 可选参数过滤谓词：仅当返回 true 时才命中并 resolve，否则继续等待下一次事件 */
    filter?: (...args: TArgs) => boolean;
}

/**
 * waitFor(event, { timeout }) 在指定毫秒内未命中满足条件的事件时抛出
 */
export class EventTimeoutError extends Error {
    readonly event: string | symbol;
    readonly timeout: number;

    constructor(event: string | symbol, timeout: number) {
        super(
            `Timed out waiting for event "${String(event)}" after ${timeout}ms.`,
        );
        this.name = 'EventTimeoutError';
        this.event = event;
        this.timeout = timeout;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * waitFor(event, { signal }) 被外部 AbortSignal 取消时抛出
 */
export class EventAbortError extends Error {
    readonly event: string | symbol;
    readonly cause?: unknown;

    constructor(event: string | symbol, cause?: unknown) {
        super(`Waiting for event "${String(event)}" was aborted.`);
        this.name = 'EventAbortError';
        this.event = event;
        if (cause !== undefined) {
            this.cause = cause;
        }
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

interface ListenerRecord {
    fn: (...args: any[]) => any;
    once: boolean;
}

export class EventEmitter<
    T extends Record<keyof T, (...args: any[]) => any> = DefaultEventMap,
> {
    private readonly events: Map<string | symbol, ListenerRecord[]> = new Map();
    private readonly onError?: (error: unknown, event: string | symbol) => void;

    constructor(options?: EventEmitterOptions) {
        this.onError = options?.onError;
    }

    /**
     * 注册持久事件监听器（防重幂等，无控制台警告噪音）。
     * @returns 一键取消该监听的闭包 () => void
     */
    on<K extends keyof T & (string | symbol)>(
        event: K,
        listener: EventListener<T[K]>,
    ): () => void {
        let list = this.events.get(event);
        if (!list) {
            list = [];
            this.events.set(event, list);
            list.push({ fn: listener, once: false });
        } else {
            let found = false;
            for (let i = 0; i < list.length; i++) {
                if (list[i].fn === listener) {
                    // 若原先以 once 注册，则原地升级为持久监听并保留注册顺序
                    if (list[i].once) {
                        list[i].once = false;
                    }
                    found = true;
                    break;
                }
            }
            if (!found) {
                list.push({ fn: listener, once: false });
            }
        }

        return () => {
            this.off(event, listener);
        };
    }

    /**
     * 注册一次性事件监听器（首次被派发命中前自动摘除）。
     * @returns 一键取消该监听的闭包 () => void
     */
    once<K extends keyof T & (string | symbol)>(
        event: K,
        listener: EventListener<T[K]>,
    ): () => void {
        let list = this.events.get(event);
        if (!list) {
            list = [];
            this.events.set(event, list);
            list.push({ fn: listener, once: true });
        } else {
            let found = false;
            for (let i = 0; i < list.length; i++) {
                if (list[i].fn === listener) {
                    // 无论是已注册为 on 还是 once，均保持现有注册位置与持久度不变
                    found = true;
                    break;
                }
            }
            if (!found) {
                list.push({ fn: listener, once: true });
            }
        }

        return () => {
            this.off(event, listener);
        };
    }

    /**
     * 移除监听器：
     * - 传入 listener 时：精确移除该事件下的对应函数引用；
     * - 未传 listener 时：移除该事件下的全部监听器。
     */
    off<K extends keyof T & (string | symbol)>(
        event: K,
        listener?: EventListener<T[K]>,
    ): void {
        if (listener === undefined) {
            this.events.delete(event);
            return;
        }

        const list = this.events.get(event);
        if (!list) {
            return;
        }

        for (let i = 0; i < list.length; i++) {
            if (list[i].fn === listener) {
                list.splice(i, 1);
                if (list.length === 0) {
                    this.events.delete(event);
                }
                break;
            }
        }
    }

    /**
     * 清空监听器：
     * - 传入 event 时：清空该事件的全部监听器；
     * - 不传参数时：清空所有事件的全部监听器。
     */
    clear<K extends keyof T & (string | symbol)>(event?: K): void {
        if (arguments.length > 0 && event !== undefined) {
            this.events.delete(event);
            return;
        }
        this.events.clear();
    }

    /**
     * 查询当前已注册的监听器数量：
     * - 传入 event 时：返回该事件下的监听器数；
     * - 不传参数时：返回实例中所有事件的监听器总数。
     */
    listenerCount<K extends keyof T & (string | symbol)>(event?: K): number {
        if (arguments.length > 0 && event !== undefined) {
            return this.events.get(event)?.length ?? 0;
        }
        let total = 0;
        for (const list of this.events.values()) {
            total += list.length;
        }
        return total;
    }

    /**
     * 判断指定事件当前是否存在至少一个监听器
     */
    hasListeners<K extends keyof T & (string | symbol)>(event: K): boolean {
        const list = this.events.get(event);
        return list !== undefined && list.length > 0;
    }

    /**
     * 【串行派发】按注册顺序依次执行并 await 每个监听器。
     * @returns 所有成功执行监听器的返回值数组（按注册顺序排列）
     */
    async emit<K extends keyof T & (string | symbol)>(
        event: K,
        ...args: Parameters<T[K]>
    ): Promise<Awaited<ReturnType<T[K]>>[]> {
        const snapshot = this.prepareDispatchSnapshot(event);
        if (snapshot.length === 0) {
            return [];
        }

        const results: Awaited<ReturnType<T[K]>>[] = [];
        const onError = this.onError;

        for (let i = 0; i < snapshot.length; i++) {
            const fn = snapshot[i];
            if (onError) {
                try {
                    const value = await fn.apply(this, args);
                    results.push(value);
                } catch (err) {
                    onError(err, event);
                }
            } else {
                const value = await fn.apply(this, args);
                results.push(value);
            }
        }

        return results;
    }

    /**
     * 【并行派发】并发启动所有监听器并通过 Promise.all 收集结果。
     * @returns 所有成功执行监听器的返回值数组（按注册顺序排列）
     */
    async emitParallel<K extends keyof T & (string | symbol)>(
        event: K,
        ...args: Parameters<T[K]>
    ): Promise<Awaited<ReturnType<T[K]>>[]> {
        const snapshot = this.prepareDispatchSnapshot(event);
        if (snapshot.length === 0) {
            return [];
        }

        const onError = this.onError;
        if (!onError) {
            return await Promise.all(
                snapshot.map(async (fn) => await fn.apply(this, args)),
            );
        }

        const outcomes = await Promise.all(
            snapshot.map(async (fn) => {
                try {
                    const value = await fn.apply(this, args);
                    return { ok: true as const, value };
                } catch (err) {
                    onError(err, event);
                    return { ok: false as const };
                }
            }),
        );

        const results: Awaited<ReturnType<T[K]>>[] = [];
        for (let i = 0; i < outcomes.length; i++) {
            const outcome = outcomes[i];
            if (outcome.ok) {
                results.push(outcome.value);
            }
        }
        return results;
    }

    /**
     * 等待指定事件下一次（满足 filter 条件）触发，返回事件参数元组 Promise。
     */
    waitFor<K extends keyof T & (string | symbol)>(
        event: K,
        options?: WaitForOptions<Parameters<T[K]>>,
    ): Promise<Parameters<T[K]>> {
        const timeout = options?.timeout;
        if (
            timeout !== undefined &&
            !(timeout > 0 && Number.isFinite(timeout))
        ) {
            return Promise.reject(
                new RangeError(
                    `Invalid waitFor timeout "${timeout}": expected a positive finite number.`,
                ),
            );
        }

        const signal = options?.signal;
        if (signal?.aborted) {
            return Promise.reject(new EventAbortError(event, signal.reason));
        }

        const filter = options?.filter;

        return new Promise<Parameters<T[K]>>((resolve, reject) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let unsubscribe: (() => void) | undefined;

            const cleanup = () => {
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                if (signal) {
                    signal.removeEventListener('abort', onAbort);
                }
                if (unsubscribe) {
                    unsubscribe();
                    unsubscribe = undefined;
                }
            };

            const onAbort = () => {
                settled = true;
                cleanup();
                reject(new EventAbortError(event, signal!.reason));
            };

            const listener = ((...args: Parameters<T[K]>) => {
                if (settled) {
                    return;
                }
                if (filter) {
                    let matched = false;
                    try {
                        matched = filter(...args);
                    } catch (err) {
                        settled = true;
                        cleanup();
                        reject(err);
                        return;
                    }
                    if (!matched) {
                        return;
                    }
                }
                settled = true;
                cleanup();
                resolve(args);
            }) as EventListener<T[K]>;

            unsubscribe = this.on(event, listener);

            if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
            }

            if (timeout !== undefined) {
                timer = setTimeout(() => {
                    settled = true;
                    cleanup();
                    reject(new EventTimeoutError(event, timeout));
                }, timeout);
            }
        });
    }

    /**
     * 锁定当前轮次派发快照，并在回调执行前同步摘除所有 once 监听器（空列表自动从 Map 删除）。
     */
    private prepareDispatchSnapshot(
        event: string | symbol,
    ): ((...args: any[]) => any)[] {
        const list = this.events.get(event);
        if (!list || list.length === 0) {
            return [];
        }

        const snapshot = new Array<(...args: any[]) => any>(list.length);
        let hasOnce = false;
        for (let i = 0; i < list.length; i++) {
            snapshot[i] = list[i].fn;
            if (list[i].once) {
                hasOnce = true;
            }
        }

        if (hasOnce) {
            const remaining: ListenerRecord[] = [];
            for (let i = 0; i < list.length; i++) {
                if (!list[i].once) {
                    remaining.push(list[i]);
                }
            }
            if (remaining.length === 0) {
                this.events.delete(event);
            } else {
                this.events.set(event, remaining);
            }
        }

        return snapshot;
    }
}
