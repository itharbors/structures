'use strict';

import {
    strictEqual as equal,
    deepStrictEqual as deepEqual,
    throws,
} from 'assert';

import { ObjectRecycler } from '../index';

interface Vec2 {
    x: number;
    y: number;
}

describe('ObjectRecycler v2.0', function () {
    describe('1. 参数校验完备性', function () {
        it('非法 create 抛 TypeError；非法 maxSize / preallocate 及 preallocate(count) 抛 RangeError', function () {
            throws(
                () => new ObjectRecycler(null as unknown as any),
                TypeError,
            );
            throws(
                () =>
                    new ObjectRecycler({
                        create: 'not-a-fn' as unknown as () => Vec2,
                    }),
                TypeError,
            );

            for (const badMax of [-1, 1.5, NaN, -Infinity]) {
                throws(
                    () =>
                        new ObjectRecycler({
                            create: () => ({ x: 0, y: 0 }),
                            maxSize: badMax,
                        }),
                    RangeError,
                );
            }

            for (const badPre of [-1, 1.5, NaN, Infinity, -Infinity]) {
                throws(
                    () =>
                        new ObjectRecycler({
                            create: () => ({ x: 0, y: 0 }),
                            preallocate: badPre,
                        }),
                    RangeError,
                );
            }

            // preallocate > maxSize 抛 RangeError
            throws(
                () =>
                    new ObjectRecycler({
                        create: () => ({ x: 0, y: 0 }),
                        maxSize: 2,
                        preallocate: 3,
                    }),
                RangeError,
            );

            const pool = new ObjectRecycler({
                create: () => ({ x: 0, y: 0 }),
            });
            for (const badCount of [-1, 2.5, NaN, Infinity, -Infinity]) {
                throws(() => pool.preallocate(badCount), RangeError);
            }
        });
    });

    describe('2. 非侵入式纯对象 LIFO 复用与 totalCreated 统计', function () {
        it('支持纯数据字面量对象池化，按 LIFO 顺序复用并精确触发 reset', function () {
            let resetCount = 0;
            const pool = new ObjectRecycler<Vec2>({
                create: () => ({ x: 0, y: 0 }),
                reset(v) {
                    resetCount++;
                    v.x = 0;
                    v.y = 0;
                },
            });

            equal(pool.maxSize, Infinity);
            equal(pool.availableCount, 0);
            equal(pool.totalCreated, 0);

            const a = pool.acquire();
            a.x = 10;
            const b = pool.acquire();
            b.y = 20;
            equal(pool.totalCreated, 2);

            equal(pool.release(a), true);
            equal(pool.release(b), true);
            equal(resetCount, 2);
            equal(pool.availableCount, 2);
            deepEqual(a, { x: 0, y: 0 });
            deepEqual(b, { x: 0, y: 0 });

            // LIFO：先拿到最近归还的 b，再拿到 a，不新增 create 调用
            const firstReused = pool.acquire();
            const secondReused = pool.acquire();
            equal(firstReused, b);
            equal(secondReused, a);
            equal(pool.totalCreated, 2);
            equal(pool.availableCount, 0);
        });
    });

    describe('3. O(1) 重复归还严格幂等', function () {
        it('对已在池对象重复调用 release 立即返回 false，不重复入栈也不重复触发 reset / dispose', function () {
            let resetCalls = 0;
            let disposeCalls = 0;

            const pool = new ObjectRecycler<Vec2>({
                create: () => ({ x: 1, y: 1 }),
                reset() {
                    resetCalls++;
                },
                dispose() {
                    disposeCalls++;
                },
            });

            const item = pool.acquire();
            equal(pool.release(item), true);
            equal(pool.availableCount, 1);
            equal(resetCalls, 1);
            equal(disposeCalls, 0);

            // 第二次重复归还同一实例：严格幂等无副作用
            equal(pool.release(item), false);
            equal(pool.availableCount, 1);
            equal(resetCalls, 1);
            equal(disposeCalls, 0);
        });
    });

    describe('4. maxSize 上限淘汰与 maxSize: 0 退化', function () {
        it('达到 maxSize 后归还对象触发 reset + dispose 并返回 false；未配钩子时同样安全工作', function () {
            const events: string[] = [];
            const pool = new ObjectRecycler<{ id: string }>({
                maxSize: 1,
                create: () => ({ id: 'new' }),
                reset(obj) {
                    events.push(`reset:${obj.id}`);
                },
                dispose(obj) {
                    events.push(`dispose:${obj.id}`);
                },
            });

            const o1 = pool.acquire();
            o1.id = '1';
            const o2 = pool.acquire();
            o2.id = '2';

            equal(pool.release(o1), true);
            equal(pool.availableCount, 1);
            equal(pool.release(o2), false);
            equal(pool.availableCount, 1);
            deepEqual(events, ['reset:1', 'reset:2', 'dispose:2']);

            // maxSize: -0 归一化为 0，且无 reset / dispose 钩子时安全退化
            const zeroPool = new ObjectRecycler<Vec2>({
                maxSize: -0,
                create: () => ({ x: 0, y: 0 }),
            });
            equal(zeroPool.maxSize, 0);
            const tmp = zeroPool.acquire();
            equal(zeroPool.release(tmp), false);
            equal(zeroPool.availableCount, 0);
        });
    });

    describe('5. 构造预热与运行期 preallocate(count) 容量封顶', function () {
        it('构造预热不触发 reset，运行期 preallocate 受剩余容量封顶并防护重复引用工厂', function () {
            let resetCalled = false;
            const pool = new ObjectRecycler<Vec2>({
                maxSize: 5,
                preallocate: 2,
                create: () => ({ x: 0, y: 0 }),
                reset() {
                    resetCalled = true;
                },
            });

            equal(resetCalled, false);
            equal(pool.availableCount, 2);
            equal(pool.totalCreated, 2);

            // 请求预热 10 个，受剩余容量 5 - 2 = 3 封顶
            const added = pool.preallocate(10);
            equal(added, 3);
            equal(pool.availableCount, 5);
            equal(pool.totalCreated, 5);

            // 无限容量下运行期 preallocate(2)
            const infPool = new ObjectRecycler<Vec2>({
                create: () => ({ x: 0, y: 0 }),
            });
            equal(infPool.preallocate(2), 2);
            equal(infPool.availableCount, 2);

            // 异常工厂返回同一单例引用时不重复压入池中
            const singleton: Vec2 = { x: 7, y: 7 };
            const dupFactoryPool = new ObjectRecycler<Vec2>({
                create: () => singleton,
            });
            equal(dupFactoryPool.preallocate(3), 1);
            equal(dupFactoryPool.availableCount, 1);
        });
    });

    describe('6. clear() 销毁释放', function () {
        it('清空池内所有对象并逐一调用 dispose，totalCreated 保持累计值不变', function () {
            const disposed: number[] = [];
            let seq = 0;
            const pool = new ObjectRecycler<{ id: number }>({
                preallocate: 3,
                create: () => ({ id: ++seq }),
                dispose(item) {
                    disposed.push(item.id);
                },
            });

            equal(pool.availableCount, 3);
            equal(pool.totalCreated, 3);

            pool.clear();
            equal(pool.availableCount, 0);
            equal(pool.totalCreated, 3);
            deepEqual(disposed, [1, 2, 3]);

            // 空池重复调用 clear() 及无 dispose 钩子的池调用 clear() 均安全无误
            pool.clear();
            equal(disposed.length, 3);

            const noDisposePool = new ObjectRecycler<Vec2>({
                preallocate: 1,
                create: () => ({ x: 0, y: 0 }),
            });
            noDisposePool.clear();
            equal(noDisposePool.availableCount, 0);
        });
    });
});
