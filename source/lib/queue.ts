'use strict';

export interface QueueOptions {
    /**
     * 期望的初始容量提示（正整数 >= 1，默认 16）。
     * 内部自动向上取整至 >= 4 的最小 2 的幂（如 1..4 -> 4，5..8 -> 8，16 -> 16）；
     * 若传入 <= 0、小数、NaN 或 Infinity，抛出 RangeError。
     */
    initialCapacity?: number;
}

/** 标准 FIFO 队列结构契约 */
export interface QueueLike<T> extends Iterable<T> {
    /** 当前队列中的元素数量 */
    readonly size: number;
    /** 队列是否为空（size === 0） */
    readonly isEmpty: boolean;
    /** 向队尾追加元素，支持链式调用 */
    enqueue(item: T): this;
    /** 移除并返回队首元素；队列为空时返回 undefined */
    dequeue(): T | undefined;
    /** 查看队首元素但不移除；队列为空时返回 undefined */
    peek(): T | undefined;
    /** 清空所有元素并重置底层缓冲区至初始基准容量 */
    clear(): void;
    /** 按从队首到队尾顺序导出新数组 */
    toArray(): T[];
}

function normalizeCapacity(initialCapacity: number = 16): number {
    if (!Number.isInteger(initialCapacity) || initialCapacity < 1) {
        throw new RangeError(
            `Invalid initialCapacity "${initialCapacity}": expected an integer >= 1.`,
        );
    }
    let cap = 4;
    while (cap < initialCapacity) {
        cap *= 2;
    }
    return cap;
}

/**
 * 基于 2 的幂次自动扩容环形缓冲（Power-of-Two Ring Buffer）的双端队列
 */
export class Deque<T> implements Iterable<T> {
    private readonly baseCapacity: number;
    private buffer: Array<T | undefined>;
    private mask: number;
    private head: number = 0;
    private _size: number = 0;

    /**
     * @param iterable 可选初始元素可迭代对象（按迭代顺序依次从队尾入队；传 null/undefined 等价于空队列）
     * @param options 可选容量配置
     */
    constructor(iterable?: Iterable<T> | null, options?: QueueOptions) {
        this.baseCapacity = normalizeCapacity(options?.initialCapacity);
        this.buffer = new Array<T | undefined>(this.baseCapacity);
        this.mask = this.baseCapacity - 1;

        if (iterable != null) {
            for (const item of iterable) {
                this.pushBack(item);
            }
        }
    }

    /** 当前元素数量 */
    get size(): number {
        return this._size;
    }

    /** 是否为空（size === 0） */
    get isEmpty(): boolean {
        return this._size === 0;
    }

    /** 当前底层环形数组物理容量（恒为 >= 4 的 2 的幂） */
    get capacity(): number {
        return this.buffer.length;
    }

    /** 向队尾追加元素（均摊 O(1)），返回 this */
    pushBack(item: T): this {
        if (this._size === this.buffer.length) {
            this.grow();
        }
        const tailIdx = (this.head + this._size) & this.mask;
        this.buffer[tailIdx] = item;
        this._size++;
        return this;
    }

    /** 向队首前置插入元素（均摊 O(1)），返回 this */
    pushFront(item: T): this {
        if (this._size === this.buffer.length) {
            this.grow();
        }
        this.head = (this.head - 1) & this.mask;
        this.buffer[this.head] = item;
        this._size++;
        return this;
    }

    /** 移除并返回队首元素（O(1)）；为空时返回 undefined */
    popFront(): T | undefined {
        if (this._size === 0) {
            return undefined;
        }
        const item = this.buffer[this.head];
        this.buffer[this.head] = undefined;
        this.head = (this.head + 1) & this.mask;
        this._size--;
        return item;
    }

    /** 移除并返回队尾元素（O(1)）；为空时返回 undefined */
    popBack(): T | undefined {
        if (this._size === 0) {
            return undefined;
        }
        this._size--;
        const tailIdx = (this.head + this._size) & this.mask;
        const item = this.buffer[tailIdx];
        this.buffer[tailIdx] = undefined;
        return item;
    }

    /** 查看队首元素但不移除（O(1)）；为空时返回 undefined */
    peekFront(): T | undefined {
        if (this._size === 0) {
            return undefined;
        }
        return this.buffer[this.head];
    }

    /** 查看队尾元素但不移除（O(1)）；为空时返回 undefined */
    peekBack(): T | undefined {
        if (this._size === 0) {
            return undefined;
        }
        return this.buffer[(this.head + this._size - 1) & this.mask];
    }

    /**
     * 按相对逻辑下标 O(1) 随机读取元素（对齐 Array.prototype.at 语义）：
     * - 0 <= index < size：从队首向队尾索引；
     * - -size <= index < 0：从队尾向队首反向索引（如 -1 等价于 peekBack()）；
     * - 越界或非整数（如小数、NaN、Infinity）返回 undefined。
     */
    at(index: number): T | undefined {
        if (!Number.isInteger(index)) {
            return undefined;
        }
        const normalized = index < 0 ? this._size + index : index;
        if (normalized < 0 || normalized >= this._size) {
            return undefined;
        }
        return this.buffer[(this.head + normalized) & this.mask];
    }

    /** O(1) 清空全部元素并将底层缓冲区重置回构造时的初始容量 */
    clear(): void {
        this.buffer = new Array<T | undefined>(this.baseCapacity);
        this.mask = this.baseCapacity - 1;
        this.head = 0;
        this._size = 0;
    }

    /** 按从队首到队尾顺序拷贝返回新数组 T[] */
    toArray(): T[] {
        const result = new Array<T>(this._size);
        for (let i = 0; i < this._size; i++) {
            result[i] = this.buffer[(this.head + i) & this.mask] as T;
        }
        return result;
    }

    /** 按从队首到队尾顺序生成标准迭代器（支持 for...of 与 [...deque]） */
    *[Symbol.iterator](): IterableIterator<T> {
        for (let i = 0; i < this._size; i++) {
            yield this.buffer[(this.head + i) & this.mask] as T;
        }
    }

    private grow(): void {
        const nextCapacity = this.buffer.length * 2;
        const nextBuffer = new Array<T | undefined>(nextCapacity);
        for (let i = 0; i < this._size; i++) {
            nextBuffer[i] = this.buffer[(this.head + i) & this.mask];
        }
        this.buffer = nextBuffer;
        this.mask = nextCapacity - 1;
        this.head = 0;
    }
}

/**
 * 标准先进先出（FIFO）环形队列
 */
export class Queue<T> implements QueueLike<T> {
    private readonly deque: Deque<T>;

    constructor(iterable?: Iterable<T> | null, options?: QueueOptions) {
        this.deque = new Deque<T>(iterable, options);
    }

    /** 当前元素数量 */
    get size(): number {
        return this.deque.size;
    }

    /** 是否为空（size === 0） */
    get isEmpty(): boolean {
        return this.deque.isEmpty;
    }

    /** 当前底层环形数组物理容量 */
    get capacity(): number {
        return this.deque.capacity;
    }

    /** 向队尾追加元素（均摊 O(1)），返回 this */
    enqueue(item: T): this {
        this.deque.pushBack(item);
        return this;
    }

    /** 移除并返回队首元素（O(1)）；为空时返回 undefined */
    dequeue(): T | undefined {
        return this.deque.popFront();
    }

    /** 查看队首元素但不移除（O(1)）；为空时返回 undefined */
    peek(): T | undefined {
        return this.deque.peekFront();
    }

    /** O(1) 清空全部元素并将底层缓冲区重置回构造时的初始容量 */
    clear(): void {
        this.deque.clear();
    }

    /** 按从队首到队尾顺序拷贝返回新数组 T[] */
    toArray(): T[] {
        return this.deque.toArray();
    }

    /** 按从队首到队尾顺序生成标准迭代器 */
    [Symbol.iterator](): IterableIterator<T> {
        return this.deque[Symbol.iterator]();
    }
}
