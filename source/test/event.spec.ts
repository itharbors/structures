'use strict';

import {
    strictEqual as equal,
    deepStrictEqual as deepEqual,
    ok,
    rejects,
} from 'assert';

import { EventEmitter, EventTimeoutError, EventAbortError } from '../index';

describe('EventEmitter v2.0', function () {
    describe('1. 强类型订阅、退订、查询与 symbol / 原型键隔离', function () {
        it('支持 on / once 返回退订闭包、off、clear、listenerCount、hasListeners 及 symbol / 原型属性键', async function () {
            const symEvt = Symbol('custom-symbol-event');

            type BusEvents = {
                message: (text: string, code: number) => string;
                toString: (val: number) => number;
                constructor: () => string;
                [symEvt]: (flag: boolean) => string;
            };

            const bus = new EventEmitter<BusEvents>();

            if (false as boolean) {
                // @ts-expect-error 返回值类型不匹配时应在编译期拦截
                bus.on('message', () => 123);
            }

            // 验证 Object.prototype 同名键不会误判存在监听器
            equal(bus.hasListeners('toString'), false);
            equal(bus.hasListeners('constructor'), false);
            equal(bus.listenerCount('toString'), 0);
            equal(bus.listenerCount(), 0);

            const unsubMsg1 = bus.on(
                'message',
                (text, code) => `${text}:${code}`,
            );
            const unsubMsgOnce = bus.once('message', async (text) =>
                text.toUpperCase(),
            );
            const symHandler = (flag: boolean) => (flag ? 'YES' : 'NO');
            bus.on(symEvt, symHandler);
            bus.on('toString', (v) => v * 2);

            equal(bus.listenerCount('message'), 2);
            equal(bus.listenerCount(symEvt), 1);
            equal(bus.listenerCount('toString'), 1);
            equal(bus.listenerCount(), 4);
            equal(bus.hasListeners(symEvt), true);

            // 首次触发 message：持久与 once 均触发
            const firstRes = await bus.emit('message', 'hi', 200);
            deepEqual(firstRes, ['hi:200', 'HI']);
            // once 已被摘除
            equal(bus.listenerCount('message'), 1);
            // 重复调用已触发的 once 退订闭包安全幂等
            unsubMsgOnce();
            equal(bus.listenerCount('message'), 1);

            // 调用 on 返回的退订闭包
            unsubMsg1();
            equal(bus.hasListeners('message'), false);
            equal(bus.listenerCount('message'), 0);

            // 验证 symbol 事件与原型同名事件派发
            deepEqual(await bus.emit(symEvt, true), ['YES']);
            deepEqual(await bus.emit('toString', 21), [42]);

            // off(event, fn) 与 off(event)
            bus.off(symEvt, symHandler);
            equal(bus.hasListeners(symEvt), false);

            bus.on('constructor', () => 'ctor-1');
            bus.on('constructor', () => 'ctor-2');
            equal(bus.listenerCount('constructor'), 2);
            bus.off('constructor');
            equal(bus.listenerCount('constructor'), 0);

            // clear(event) 与 clear()
            bus.on('message', () => 'm');
            bus.clear('toString');
            equal(bus.listenerCount('toString'), 0);
            equal(bus.listenerCount('message'), 1);

            bus.clear();
            equal(bus.listenerCount(), 0);
        });
    });

    describe('2. 重复注册幂等性与 once -> on 升级', function () {
        it('同一函数引用重复注册只触发 1 次；先 once 后 on 原地升级为持久监听', async function () {
            const bus = new EventEmitter<{ ping: (n: number) => string }>();
            const calls: string[] = [];

            const fnA = (n: number) => {
                calls.push(`A:${n}`);
                return `A:${n}`;
            };
            const fnB = (n: number) => {
                calls.push(`B:${n}`);
                return `B:${n}`;
            };

            // 1. 先以 once 注册 fnA，再注册 fnB，随后以 on(fnA) 升级 fnA（保持 fnA 在 fnB 之前的注册位置）
            bus.once('ping', fnA);
            bus.on('ping', fnB);
            bus.on('ping', fnA);
            // 2. 已是持久 on 状态下再次调用 on / once 均保持幂等不重复添加
            bus.on('ping', fnB);
            bus.once('ping', fnA);

            equal(bus.listenerCount('ping'), 2);

            const r1 = await bus.emit('ping', 1);
            const r2 = await bus.emit('ping', 2);

            deepEqual(r1, ['A:1', 'B:1']);
            deepEqual(r2, ['A:2', 'B:2']);
            deepEqual(calls, ['A:1', 'B:1', 'A:2', 'B:2']);
        });
    });

    describe('3. 快照派发安全性（Snapshot Isolation）', function () {
        it('派发期间动态解绑与新增监听器不影响当轮执行序列，且 once 递归 emit 不二次重入', async function () {
            const bus = new EventEmitter<{
                tick: () => string;
                recurse: () => void;
            }>();
            const order: string[] = [];

            const L1 = () => {
                order.push('L1');
                // 在回调内同时移除自身 L1、尚未执行的 L2，并新增 L4
                bus.off('tick', L1);
                bus.off('tick', L2);
                bus.on('tick', L4);
                return 'L1';
            };
            const L2 = () => {
                order.push('L2');
                return 'L2';
            };
            const L3 = () => {
                order.push('L3');
                return 'L3';
            };
            const L4 = () => {
                order.push('L4');
                return 'L4';
            };

            bus.on('tick', L1);
            bus.on('tick', L2);
            bus.on('tick', L3);

            // 第一轮：[L1, L2, L3] 快照完整触发，L4 不在当轮触发
            const round1 = await bus.emit('tick');
            deepEqual(round1, ['L1', 'L2', 'L3']);
            deepEqual(order, ['L1', 'L2', 'L3']);

            // 第二轮：L1 与 L2 已解绑，仅触发 [L3, L4]
            order.length = 0;
            const round2 = await bus.emit('tick');
            deepEqual(round2, ['L3', 'L4']);
            deepEqual(order, ['L3', 'L4']);

            // 验证 once 监听器内部递归触发同事件不会导致死循环或二次触发
            let onceCount = 0;
            bus.once('recurse', async () => {
                onceCount++;
                await bus.emit('recurse');
            });
            await bus.emit('recurse');
            equal(onceCount, 1);
            equal(bus.listenerCount('recurse'), 0);
        });
    });

    describe('4. emit（串行）vs emitParallel（并行）与返回值顺序', function () {
        it('emit 严格串行等待，emitParallel 并发执行，且两者返回值均严格按注册顺序排列', async function () {
            const bus = new EventEmitter<{ compute: (x: number) => string }>();
            const trace: string[] = [];

            // 第一个监听器较慢（30ms），第二个较快（5ms）
            bus.on('compute', async (x) => {
                trace.push('L1:start');
                await new Promise((r) => setTimeout(r, 30));
                trace.push('L1:end');
                return `slow:${x * 2}`;
            });
            bus.on('compute', async (x) => {
                trace.push('L2:start');
                await new Promise((r) => setTimeout(r, 5));
                trace.push('L2:end');
                return `fast:${x + 1}`;
            });

            // 1. 串行 emit：L1 完整结束后 L2 才开始
            const serialResults = await bus.emit('compute', 10);
            deepEqual(serialResults, ['slow:20', 'fast:11']);
            deepEqual(trace, ['L1:start', 'L1:end', 'L2:start', 'L2:end']);

            // 2. 并行 emitParallel：L1 与 L2 同时启动，L2 先结束，但返回值数组仍按注册序 [L1, L2]
            trace.length = 0;
            const parallelResults = await bus.emitParallel('compute', 10);
            deepEqual(parallelResults, ['slow:20', 'fast:11']);
            deepEqual(trace, ['L1:start', 'L2:start', 'L2:end', 'L1:end']);
        });
    });

    describe('5. 异常默认上抛 vs onError 单点隔离', function () {
        it('未配置 onError 时监听器抛错立即中断后续并向上 reject', async function () {
            const bus = new EventEmitter<{ hook: () => string }>();
            let thirdCalled = false;

            bus.on('hook', () => 'ok-1');
            bus.on('hook', () => {
                throw new Error('listener-crash');
            });
            bus.on('hook', () => {
                thirdCalled = true;
                return 'ok-3';
            });

            await rejects(() => bus.emit('hook'), /listener-crash/);
            equal(thirdCalled, false);

            await rejects(() => bus.emitParallel('hook'), /listener-crash/);
        });

        it('配置 onError 时捕获异常交由回调处理，其余监听器继续完成并仅返回成功项结果（保持注册序）', async function () {
            const captured: Array<{ err: unknown; event: string | symbol }> =
                [];
            const bus = new EventEmitter<{ hook: () => string }>({
                onError(error, event) {
                    captured.push({ err: error, event });
                },
            });

            const errMid = new Error('mid-boom');

            bus.on('hook', async () => {
                await new Promise((r) => setTimeout(r, 20));
                return 'first';
            });
            bus.on('hook', async () => {
                await new Promise((r) => setTimeout(r, 5));
                throw errMid;
            });
            bus.on('hook', async () => {
                await new Promise((r) => setTimeout(r, 10));
                return 'third';
            });

            const serialRes = await bus.emit('hook');
            deepEqual(serialRes, ['first', 'third']);
            equal(captured.length, 1);
            equal(captured[0].err, errMid);
            equal(captured[0].event, 'hook');

            const parallelRes = await bus.emitParallel('hook');
            // 尽管 third (10ms) 早于 first (20ms) 完成，结果依然严格按注册顺序 ['first', 'third']
            deepEqual(parallelRes, ['first', 'third']);
            equal(captured.length, 2);
        });
    });

    describe('6. waitFor 全分支与资源零泄漏校验', function () {
        it('支持正常命中、filter 过滤谓词、timeout 超时、预先及中途 AbortSignal 取消，且零监听器残留', async function () {
            const bus = new EventEmitter<{
                jobDone: (jobId: string, status: number) => void;
            }>();

            // 1. 基础命中与 filter 过滤
            const waitFiltered = bus.waitFor('jobDone', {
                filter: (jobId, status) => jobId === 'job-2' && status === 200,
            });
            equal(bus.listenerCount('jobDone'), 1);

            // 不满足 filter 的事件不会消费 waitFor
            await bus.emit('jobDone', 'job-1', 200);
            await bus.emit('jobDone', 'job-2', 500);
            equal(bus.listenerCount('jobDone'), 1);

            await bus.emit('jobDone', 'job-2', 200);
            const matchedArgs = await waitFiltered;
            deepEqual(matchedArgs, ['job-2', 200]);
            equal(bus.listenerCount('jobDone'), 0);

            // 2. timeout 超时抛 EventTimeoutError 并自动清理监听器
            await rejects(
                () => bus.waitFor('jobDone', { timeout: 25 }),
                (err: unknown) => {
                    ok(err instanceof EventTimeoutError);
                    equal(err.event, 'jobDone');
                    equal(err.timeout, 25);
                    return true;
                },
            );
            equal(bus.listenerCount('jobDone'), 0);

            // 非法 timeout 参数抛 RangeError
            await rejects(
                () => bus.waitFor('jobDone', { timeout: 0 }),
                RangeError,
            );
            await rejects(
                () => bus.waitFor('jobDone', { timeout: -10 }),
                RangeError,
            );
            await rejects(
                () => bus.waitFor('jobDone', { timeout: NaN }),
                RangeError,
            );

            // 3. 预先 aborted 的 AbortSignal 立即抛 EventAbortError 且不注册监听器
            const preAborted = new AbortController();
            preAborted.abort('already-cancelled');
            await rejects(
                () => bus.waitFor('jobDone', { signal: preAborted.signal }),
                (err: unknown) => {
                    ok(err instanceof EventAbortError);
                    equal(err.event, 'jobDone');
                    equal(err.cause, 'already-cancelled');
                    return true;
                },
            );
            equal(bus.listenerCount('jobDone'), 0);

            // 4. 等待中途触发 AbortSignal 取消并清理定时器与监听器
            const midAbort = new AbortController();
            const midPromise = bus.waitFor('jobDone', {
                timeout: 5000,
                signal: midAbort.signal,
            });
            equal(bus.listenerCount('jobDone'), 1);

            setTimeout(() => midAbort.abort('user-abort'), 15);
            await rejects(
                () => midPromise,
                (err: unknown) => {
                    ok(err instanceof EventAbortError);
                    equal(err.event, 'jobDone');
                    equal(err.cause, 'user-abort');
                    return true;
                },
            );
            equal(bus.listenerCount('jobDone'), 0);

            // 5. filter 谓词内部抛错时立即清理监听器并透传异常
            await rejects(
                async () => {
                    const p = bus.waitFor('jobDone', {
                        timeout: 5000,
                        filter() {
                            throw new Error('filter-crash');
                        },
                    });
                    await bus.emit('jobDone', 'any', 200);
                    await p;
                },
                /filter-crash/,
            );
            equal(bus.listenerCount('jobDone'), 0);

            // 6. 快照派发期间前序监听器触发 abort 使 waitFor 提前结算，当轮快照后续命中时安全忽略
            const inFlightAbort = new AbortController();
            const unsubFirst = bus.on('jobDone', () => {
                inFlightAbort.abort('aborted-during-emit');
            });
            const raceWait = bus.waitFor('jobDone', {
                signal: inFlightAbort.signal,
            });
            await bus.emit('jobDone', 'job-race', 200);
            await rejects(
                () => raceWait,
                (err: unknown) =>
                    err instanceof EventAbortError &&
                    err.cause === 'aborted-during-emit',
            );
            unsubFirst();

            // 7. 边界空操作覆盖：对未注册事件 off / emitParallel，以及无 cause 构造 EventAbortError
            bus.off('jobDone', () => {});
            bus.on('jobDone', () => {});
            bus.off('jobDone', () => {}); // 移除不存在的不同函数引用
            bus.clear('jobDone');
            deepEqual(await bus.emitParallel('jobDone', 'none', 0), []);
            const bareAbortErr = new EventAbortError('jobDone');
            equal(bareAbortErr.cause, undefined);

            // 8. 空字符串事件名 ""、once 触发前主动退订、once 回调内重新注册自身、this 绑定与并发双 waitFor / symbol 超时
            const extraBus = new EventEmitter();
            const symWait = Symbol('wait-sym');
            let boundThis: unknown;
            extraBus.on('', function (this: unknown, v: number) {
                boundThis = this;
                return v + 1;
            });
            equal(extraBus.listenerCount(''), 1);
            deepEqual(await extraBus.emit('', 9), [10]);
            equal(boundThis, extraBus);
            extraBus.clear('');
            equal(extraBus.listenerCount(''), 0);

            // once 触发前通过返回的闭包主动退订
            let cancelledOnceFired = 0;
            const cancelOnce = extraBus.once('pre-cancel', () => {
                cancelledOnceFired++;
            });
            cancelOnce();
            await extraBus.emit('pre-cancel');
            equal(cancelledOnceFired, 0);

            // once 回调执行期间重新注册自身为下一轮 once
            let reOnceRuns = 0;
            const selfReRegister = () => {
                reOnceRuns++;
                if (reOnceRuns === 1) {
                    extraBus.once('re-once', selfReRegister);
                }
            };
            extraBus.once('re-once', selfReRegister);
            await extraBus.emit('re-once');
            equal(reOnceRuns, 1);
            await extraBus.emit('re-once');
            equal(reOnceRuns, 2);
            await extraBus.emit('re-once');
            equal(reOnceRuns, 2);

            // 同一事件并发两个 waitFor 互不干扰，且 symbol 事件超时文案正常格式化不抛 TypeError
            const [w1, w2] = [
                extraBus.waitFor('multi-wait'),
                extraBus.waitFor('multi-wait'),
            ];
            await extraBus.emit('multi-wait', 'payload');
            deepEqual(await w1, ['payload']);
            deepEqual(await w2, ['payload']);

            await rejects(
                () => extraBus.waitFor(symWait, { timeout: 10 }),
                (err: unknown) =>
                    err instanceof EventTimeoutError &&
                    err.event === symWait &&
                    err.message.includes('Symbol(wait-sym)'),
            );
        });
    });
});
