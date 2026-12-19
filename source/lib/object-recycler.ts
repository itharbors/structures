'use strict';

export interface ObjectRecyclerOptions<T extends object> {
    /**
     * 必选：空闲池为空（或预热）时创建新对象实例的工厂函数。
     * 若未提供函数，构造时抛出 TypeError。
     */
    create(): T;

    /**
     * 可选：活跃对象通过 release(item) 归还时触发的重置钩子（用于清理脏字段与外部引用）。
     */
    reset?(item: T): void;

    /**
     * 可选：对象被池彻底放弃（归还时超出 maxSize 淘汰，或调用 clear() 清空池）时触发的销毁钩子。
     */
    dispose?(item: T): void;

    /**
     * 空闲池允许缓存的最大对象数（>= 0 的整数或 Infinity，默认 Infinity）。
     * 若传入负数、小数或 NaN，构造时抛出 RangeError。
     */
    maxSize?: number;

    /**
     * 构造期立即预创建并放入空闲池的对象数量（>= 0 的整数，默认 0）。
     * - 若传入负数、小数、NaN、Infinity，或 preallocate > maxSize，构造时抛出 RangeError；
     * - 注意：预热阶段调用 create() 创建的全新对象直接入池，不触发 reset。
     */
    preallocate?: number;
}

/**
 * 非侵入式、O(1) 幂等去重对象回收池
 */
export class ObjectRecycler<T extends object> {
    /** 空闲池最大缓存容量上限 */
    readonly maxSize: number;

    private readonly createFn: () => T;
    private readonly resetFn?: (item: T) => void;
    private readonly disposeFn?: (item: T) => void;

    private readonly pool: T[] = [];
    private readonly pooledSet: Set<T> = new Set();
    private _totalCreated: number = 0;

    constructor(options: ObjectRecyclerOptions<T>) {
        if (!options || typeof options.create !== 'function') {
            throw new TypeError(
                'ObjectRecycler requires options.create to be a function.',
            );
        }

        const rawMaxSize = options.maxSize ?? Infinity;
        if (
            !(
                rawMaxSize === Infinity ||
                (Number.isInteger(rawMaxSize) && rawMaxSize >= 0)
            )
        ) {
            throw new RangeError(
                `Invalid maxSize "${rawMaxSize}": expected a non-negative integer or Infinity.`,
            );
        }

        const normalizedMaxSize = rawMaxSize === 0 ? 0 : rawMaxSize;
        const initialPrealloc = options.preallocate ?? 0;
        if (
            !Number.isInteger(initialPrealloc) ||
            initialPrealloc < 0 ||
            initialPrealloc > normalizedMaxSize
        ) {
            throw new RangeError(
                `Invalid preallocate "${initialPrealloc}": expected an integer between 0 and maxSize (${normalizedMaxSize}).`,
            );
        }

        this.createFn = options.create;
        this.resetFn = options.reset;
        this.disposeFn = options.dispose;
        this.maxSize = normalizedMaxSize;

        if (initialPrealloc > 0) {
            this.preallocate(initialPrealloc);
        }
    }

    /** 当前空闲池中可立即复用的对象数量 */
    get availableCount(): number {
        return this.pool.length;
    }

    /** 自实例创建以来累计调用 create() 生成的对象总数（单调递增，clear 不归零，用于观测命中率） */
    get totalCreated(): number {
        return this._totalCreated;
    }

    /**
     * 获取一个可用对象：
     * - 若 availableCount > 0：按 LIFO 顺序弹出最近归还的空闲对象并从在池集合移除后返回；
     * - 若 availableCount === 0：调用 create() 创建新对象（totalCreated + 1）并返回。
     */
    acquire(): T {
        if (this.pool.length > 0) {
            const item = this.pool.pop()!;
            this.pooledSet.delete(item);
            return item;
        }
        const created = this.createFn();
        this._totalCreated++;
        return created;
    }

    /**
     * 归还对象至空闲池：
     * - 若该对象当前已在空闲池中：O(1) 幂等忽略并返回 false（不触发 reset / dispose）；
     * - 否则先调用 reset?.(item)：
     *   - 若 availableCount < maxSize：压入空闲池并返回 true；
     *   - 若 availableCount >= maxSize：不入池，调用 dispose?.(item) 并返回 false。
     */
    release(item: T): boolean {
        if (this.pooledSet.has(item)) {
            return false;
        }

        this.resetFn?.(item);

        if (this.pool.length < this.maxSize) {
            this.pool.push(item);
            this.pooledSet.add(item);
            return true;
        }

        this.disposeFn?.(item);
        return false;
    }

    /**
     * 按需向空闲池预热补充至多 count 个新对象（受剩余可用容量 maxSize - availableCount 封顶）：
     * - count 必须为 >= 0 的整数（否则抛 RangeError）；
     * - 若工厂 create() 返回了已存在于池中的同一对象引用（异常工厂防护），不重复入池；
     * @returns 本次实际新入池的对象数量
     */
    preallocate(count: number): number {
        if (!Number.isInteger(count) || count < 0) {
            throw new RangeError(
                `Invalid preallocate count "${count}": expected a non-negative integer.`,
            );
        }

        const remaining = this.maxSize - this.pool.length;
        const target = count < remaining ? count : remaining;
        let added = 0;

        for (let i = 0; i < target; i++) {
            const item = this.createFn();
            this._totalCreated++;
            if (!this.pooledSet.has(item)) {
                this.pool.push(item);
                this.pooledSet.add(item);
                added++;
            }
        }

        return added;
    }

    /**
     * 清空空闲池：对当前池内所有空闲对象依次调用 dispose?.(item)，并清空内部栈与在池集合（availableCount 归 0）。
     */
    clear(): void {
        if (this.pool.length === 0) {
            return;
        }

        const items = this.pool.splice(0, this.pool.length);
        this.pooledSet.clear();

        if (this.disposeFn) {
            for (let i = 0; i < items.length; i++) {
                this.disposeFn(items[i]);
            }
        }
    }
}
