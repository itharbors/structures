'use strict';

import {
    strictEqual as equal,
    deepStrictEqual as deepEqual,
    ok,
    throws,
} from 'assert';

import { Queue, Deque } from '../index';

describe('Queue & Deque v2.0 (Ring Buffer)', function () {
    describe('1. 初始容量归一化、可迭代初始化与非法参数校验', function () {
        it('默认容量为 16，自动向上取整至 >= 4 的最小 2 的幂，非法容量抛 RangeError', function () {
            const qDefault = new Queue<number>();
            equal(qDefault.capacity, 16);
            equal(qDefault.size, 0);
            equal(qDefault.isEmpty, true);

            equal(new Queue(null, { initialCapacity: 1 }).capacity, 4);
            equal(new Queue(undefined, { initialCapacity: 4 }).capacity, 4);
            equal(new Queue(null, { initialCapacity: 5 }).capacity, 8);
            equal(new Deque(null, { initialCapacity: 9 }).capacity, 16);

            for (const bad of [0, -4, 1.5, NaN, Infinity, -Infinity]) {
                throws(
                    () => new Queue(null, { initialCapacity: bad }),
                    RangeError,
                );
                throws(
                    () => new Deque(null, { initialCapacity: bad }),
                    RangeError,
                );
            }
        });

        it('支持传入数组、Set、生成器及超初始容量的可迭代对象初始化', function () {
            function* gen() {
                yield 'x';
                yield 'y';
                yield 'z';
            }

            const qFromArr = new Queue([1, 2, 3, 4, 5], {
                initialCapacity: 4,
            });
            equal(qFromArr.size, 5);
            equal(qFromArr.capacity, 8);
            deepEqual(qFromArr.toArray(), [1, 2, 3, 4, 5]);

            const dFromSet = new Deque(new Set(['a', 'b']));
            deepEqual([...dFromSet], ['a', 'b']);

            const qFromGen = new Queue(gen());
            deepEqual([...qFromGen], ['x', 'y', 'z']);
        });
    });

    describe('2. Queue<T> 标准 FIFO、链式入队、假值存储与跨边界回绕扩容', function () {
        it('在环形回绕（head > 0）状态下触发翻倍扩容，元素顺序与假值存储 100% 准确', function () {
            const q = new Queue<number>(null, {
                initialCapacity: 4,
            });
            // 空队列 peek / dequeue 返回 undefined
            equal(q.peek(), undefined);
            equal(q.dequeue(), undefined);

            // 先入队 3 个、出队 2 个，使 head 推进至索引 2
            q.enqueue(10).enqueue(20).enqueue(30);
            equal(q.dequeue(), 10);
            equal(q.dequeue(), 20);
            equal(q.size, 1);
            equal(q.peek(), 30);

            // 再连续入队 6 个，跨越物理末尾回绕并触发 4 -> 8 扩容
            q.enqueue(40)
                .enqueue(50)
                .enqueue(60)
                .enqueue(70)
                .enqueue(80)
                .enqueue(90);

            equal(q.capacity, 8);
            equal(q.size, 7);
            equal(q.isEmpty, false);
            deepEqual(q.toArray(), [30, 40, 50, 60, 70, 80, 90]);
            deepEqual([...q], [30, 40, 50, 60, 70, 80, 90]);

            const drained: number[] = [];
            while (!q.isEmpty) {
                drained.push(q.dequeue()!);
            }
            deepEqual(drained, [30, 40, 50, 60, 70, 80, 90]);
            equal(q.dequeue(), undefined);

            // 验证 0 / false / '' / null / undefined 等假值存储安全
            const falsyQ = new Queue<any>([0, false, '', null, undefined]);
            equal(falsyQ.size, 5);
            equal(falsyQ.dequeue(), 0);
            equal(falsyQ.dequeue(), false);
            equal(falsyQ.dequeue(), '');
            equal(falsyQ.dequeue(), null);
            equal(falsyQ.dequeue(), undefined);
            equal(falsyQ.isEmpty, true);
        });
    });

    describe('3. Deque<T> 双端交错操作与回绕扩容', function () {
        it('交错执行 pushFront / pushBack / popFront / popBack / peekFront / peekBack 严格保持双端序', function () {
            const d = new Deque<string>(null, { initialCapacity: 4 });
            equal(d.popFront(), undefined);
            equal(d.popBack(), undefined);
            equal(d.peekFront(), undefined);
            equal(d.peekBack(), undefined);

            // pushFront 使 head 从 0 向左回绕至物理末尾 3 -> 2
            d.pushFront('b').pushFront('a').pushBack('c').pushBack('d');
            equal(d.size, 4);
            equal(d.capacity, 4);
            equal(d.peekFront(), 'a');
            equal(d.peekBack(), 'd');
            deepEqual(d.toArray(), ['a', 'b', 'c', 'd']);

            // 在 head > 0 满载状态下继续 pushFront 触发 4 -> 8 扩容
            d.pushFront('0').pushBack('e');
            equal(d.capacity, 8);
            deepEqual([...d], ['0', 'a', 'b', 'c', 'd', 'e']);

            equal(d.popFront(), '0');
            equal(d.popBack(), 'e');
            equal(d.popBack(), 'd');
            equal(d.popFront(), 'a');
            deepEqual(d.toArray(), ['b', 'c']);
        });
    });

    describe('4. Deque.at(index) 随机访问', function () {
        it('支持正负相对下标 O(1) 读取，越界及非整数返回 undefined', function () {
            const d = new Deque<number>(null, { initialCapacity: 4 });
            // 构造跨物理边界回绕布局
            d.pushBack(99);
            d.popFront();
            d.pushBack(10).pushBack(20).pushBack(30).pushBack(40);

            equal(d.at(0), 10);
            equal(d.at(1), 20);
            equal(d.at(2), 30);
            equal(d.at(3), 40);

            equal(d.at(-1), 40);
            equal(d.at(-2), 30);
            equal(d.at(-4), 10);

            equal(d.at(4), undefined);
            equal(d.at(-5), undefined);
            equal(d.at(1.2), undefined);
            equal(d.at(NaN), undefined);
            equal(d.at(Infinity), undefined);
            equal(d.at(-Infinity), undefined);
        });
    });

    describe('5. clear() 容量回收与复用', function () {
        it('扩容至大容量后调用 clear() 立即回落至初始基准容量并可正常复用', function () {
            const q = new Queue<number>(null, { initialCapacity: 4 });
            for (let i = 0; i < 50; i++) {
                q.enqueue(i);
            }
            equal(q.capacity, 64);
            equal(q.size, 50);

            q.clear();
            equal(q.size, 0);
            equal(q.isEmpty, true);
            equal(q.capacity, 4);

            q.enqueue(1).enqueue(2);
            deepEqual(q.toArray(), [1, 2]);
        });
    });

    describe('6. 10 万级吞吐性能基准', function () {
        it('10 万次交替出入队与 10 万次批量出入队均在毫秒级完成', function () {
            const t0 = Date.now();

            const q1 = new Queue<number>();
            for (let i = 0; i < 100_000; i++) {
                q1.enqueue(i);
                equal(q1.dequeue(), i);
            }

            const q2 = new Queue<number>();
            for (let i = 0; i < 100_000; i++) {
                q2.enqueue(i);
            }
            equal(q2.size, 100_000);
            for (let i = 0; i < 100_000; i++) {
                if (q2.dequeue() !== i) {
                    throw new Error(`FIFO mismatch at ${i}`);
                }
            }
            equal(q2.isEmpty, true);

            const elapsedMs = Date.now() - t0;
            ok(
                elapsedMs < 1000,
                `Expected 200k ring-buffer ops to finish well under 1000ms, actual=${elapsedMs}ms`,
            );
        });
    });
});
