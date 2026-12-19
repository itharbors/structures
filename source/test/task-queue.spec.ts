'use strict';

import {
    strictEqual as equal,
    deepStrictEqual as deepEqual,
    ok,
    rejects,
    throws,
} from 'assert';

import {
    TaskManager,
    TaskTimeoutError,
    TaskAbortError,
    TaskProgressSnapshot,
} from '../index';

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('TaskManager v2.0', function () {
    describe('1. 并发度上限与自动启动（autoStart: true）', function () {
        it('concurrency: 2 连续添加 5 个异步任务，活跃并发峰值严格 <= 2，且单任务返回值精确透传', async function () {
            throws(() => new TaskManager({ concurrency: 0 }), RangeError);
            throws(() => new TaskManager({ concurrency: -2 }), RangeError);
            throws(() => new TaskManager({ concurrency: 1.5 }), RangeError);

            const manager = new TaskManager({
                name: 'worker-pool',
                concurrency: 2,
            });
            equal(manager.name, 'worker-pool');
            equal(manager.state, 'idle');

            let currentActive = 0;
            let peakActive = 0;

            const makeTask = (index: number, ms: number) => async () => {
                currentActive++;
                if (currentActive > peakActive) {
                    peakActive = currentActive;
                }
                ok(manager.activeCount <= 2);
                await delay(ms);
                currentActive--;
                return `res-${index}`;
            };

            const results = await Promise.all([
                manager.add(makeTask(1, 25)),
                manager.add(makeTask(2, 20)),
                manager.add(makeTask(3, 15)),
                manager.add(makeTask(4, 10)),
                manager.add(makeTask(5, 10)),
            ]);

            equal(peakActive, 2);
            deepEqual(results, ['res-1', 'res-2', 'res-3', 'res-4', 'res-5']);
            equal(manager.state, 'idle');
            equal(manager.completedCount, 5);
            equal(manager.failedCount, 0);
            equal(manager.progress, 1);
        });

        it('支持 addAll 批量入队并返回有序结果数组', async function () {
            const manager = new TaskManager({ concurrency: 3 });
            const out = await manager.addAll([
                async () => {
                    await delay(15);
                    return 'a';
                },
                async () => {
                    await delay(5);
                    return 'b';
                },
                () => 'c',
            ]);
            deepEqual(out, ['a', 'b', 'c']);
        });
    });

    describe('2. 批量预装模式（autoStart: false）与进度曲线追踪', function () {
        it('预装 4 个任务在 start() 前零执行，启动后按 0 -> 0.25 -> 0.5 -> 0.75 -> 1 演进并支持 resetStats()', async function () {
            const manager = new TaskManager({
                concurrency: 1,
                autoStart: false,
            });
            equal(manager.state, 'paused');

            let executed = 0;
            const taskPromises: Promise<number>[] = [];
            for (let i = 1; i <= 4; i++) {
                taskPromises.push(
                    manager.add(
                        async () => {
                            await delay(10);
                            executed++;
                            return i;
                        },
                        { id: `t-${i}` },
                    ),
                );
            }

            // 未调用 start() 前任务均在 pending 等待
            await delay(25);
            equal(executed, 0);
            equal(manager.activeCount, 0);
            equal(manager.pendingCount, 4);
            equal(manager.progress, 0);

            const progressCurve: number[] = [manager.progress];
            const lifecycleEvents: string[] = [];
            let idleSnap: TaskProgressSnapshot | undefined;

            manager.on('start', () => {
                lifecycleEvents.push('start');
            });
            manager.on('progress', (snap) => {
                progressCurve.push(snap.progress);
            });
            manager.on('idle', (snap) => {
                lifecycleEvents.push('idle');
                idleSnap = snap;
            });

            manager.start();
            const values = await Promise.all(taskPromises);
            await manager.onIdle();

            deepEqual(values, [1, 2, 3, 4]);
            deepEqual(progressCurve, [0, 0.25, 0.5, 0.75, 1]);
            deepEqual(lifecycleEvents, ['start', 'idle']);
            ok(idleSnap);
            equal(idleSnap.state, 'idle');
            equal(idleSnap.completedCount, 4);
            equal(idleSnap.progress, 1);

            // resetStats 归零历史计数以便开启下一批次
            manager.resetStats();
            equal(manager.completedCount, 0);
            equal(manager.failedCount, 0);
            equal(manager.totalCount, 0);
            equal(manager.progress, 0);
        });
    });

    describe('3. 优先级调度与同优先级稳定 FIFO', function () {
        it('严格按 priority 降序调度，同 priority 保持入队先后顺序（H1 -> H2 -> A1 -> A2 -> L1）', async function () {
            const manager = new TaskManager({
                concurrency: 1,
                autoStart: false,
            });

            await rejects(
                () => manager.add(() => 'bad', { priority: NaN }),
                RangeError,
            );
            await rejects(
                () => manager.add(() => 'bad', { priority: Infinity }),
                RangeError,
            );

            const order: string[] = [];
            const record = (tag: string) => () => {
                order.push(tag);
                return tag;
            };

            const pA1 = manager.add(record('A1'), { priority: 0 });
            const pH1 = manager.add(record('H1'), { priority: 10 });
            const pA2 = manager.add(record('A2'), { priority: 0 });
            const pL1 = manager.add(record('L1'), { priority: -5 });
            const pH2 = manager.add(record('H2'), { priority: 10 });

            manager.start();
            await Promise.all([pA1, pH1, pA2, pL1, pH2]);

            deepEqual(order, ['H1', 'H2', 'A1', 'A2', 'L1']);
        });
    });

    describe('4. pause() / resume() 状态切换与动态调整 concurrency', function () {
        it('运行中 pause() 冻结待出队任务且不中断在途任务；resume() 恢复调度', async function () {
            const manager = new TaskManager({ concurrency: 1 });
            const events: string[] = [];
            manager.on('pause', () => events.push('pause'));
            manager.on('resume', () => events.push('resume'));

            const completed: string[] = [];
            const p1 = manager.add(async () => {
                await delay(25);
                completed.push('T1');
            });
            const p2 = manager.add(async () => {
                await delay(10);
                completed.push('T2');
            });

            // T1 已进入 active，T2 在 pending；此时暂停队列
            equal(manager.activeCount, 1);
            equal(manager.pendingCount, 1);
            manager.pause();
            equal(manager.state, 'paused');

            await p1;
            await delay(25);
            // T1 已自然完成，但 T2 被冻结在 pending 中
            deepEqual(completed, ['T1']);
            equal(manager.activeCount, 0);
            equal(manager.pendingCount, 1);

            manager.resume();
            equal(manager.state, 'running');
            await p2;
            await manager.onIdle();

            deepEqual(completed, ['T1', 'T2']);
            deepEqual(events, ['pause', 'resume']);
            equal(manager.state, 'idle');
        });

        it('运行期动态将 concurrency 从 1 调大至 3 时立即补齐空闲并发槽位', async function () {
            const manager = new TaskManager({ concurrency: 1 });
            throws(() => {
                manager.concurrency = 0;
            }, RangeError);

            const t1 = manager.add(() => delay(40));
            const t2 = manager.add(() => delay(40));
            const t3 = manager.add(() => delay(40));
            const t4 = manager.add(() => delay(10));

            equal(manager.activeCount, 1);
            equal(manager.pendingCount, 3);

            // 动态扩容并发度至 3，应立即同步拉起 t2 和 t3
            manager.concurrency = 3;
            equal(manager.concurrency, 3);
            equal(manager.activeCount, 3);
            equal(manager.pendingCount, 1);

            await Promise.all([t1, t2, t3, t4]);
            equal(manager.activeCount, 0);
        });
    });

    describe('5. 执行期 timeout 隔离与超时槽位即时释放', function () {
        it('排队等待耗时不计入 timeout；进入 active 后超时立即 abort context.signal 并释放槽位启动下一任务', async function () {
            const manager = new TaskManager({ concurrency: 1 });

            let task2SignalAborted = false;
            let task3StartedAt = 0;
            const startAt = Date.now();

            // 任务 1：耗时 70ms 占用唯一槽位
            const p1 = manager.add(async () => {
                await delay(70);
                return 't1-done';
            });

            // 任务 2：timeout 设为 45ms，排队等了 70ms（大于 45ms！），自身慢速 250ms
            const p2 = manager.add(
                async ({ signal }) => {
                    signal.addEventListener('abort', () => {
                        task2SignalAborted = signal.aborted;
                    });
                    await delay(250);
                    return 't2-late';
                },
                { timeout: 45, id: 'slow-task-2' },
            );

            // 任务 3：验证任务 2 超时（约 70 + 45 = 115ms）后立即获得并发槽，无需等满 70 + 250 = 320ms
            const p3 = manager.add(async () => {
                task3StartedAt = Date.now() - startAt;
                return 't3-done';
            });

            equal(await p1, 't1-done');

            await rejects(
                () => p2,
                (err: unknown) => {
                    ok(err instanceof TaskTimeoutError);
                    equal(err.timeout, 45);
                    equal(err.taskId, 'slow-task-2');
                    return true;
                },
            );

            equal(task2SignalAborted, true);
            equal(await p3, 't3-done');
            // 任务 3 启动时刻远早于任务 2 的 70 + 250 = 320ms
            ok(
                task3StartedAt < 230,
                `Expected task 3 to start immediately after timeout (<230ms), actual=${task3StartedAt}ms`,
            );
            equal(manager.completedCount, 2);
            equal(manager.failedCount, 1);
        });
    });

    describe('6. AbortSignal 全阶段取消与 clearPending()', function () {
        it('支持预先 aborted 零污染拦截、排队期 abort 零执行移除、执行期 abort 中断，以及 clearPending() 清理', async function () {
            const manager = new TaskManager({ concurrency: 1 });

            // 1. 预先 aborted 的 signal：直接 reject TaskAbortError，不污染任何进度计数器
            const preCtrl = new AbortController();
            preCtrl.abort('pre-reason');
            await rejects(
                () =>
                    manager.add(() => 'never', {
                        signal: preCtrl.signal,
                        id: 'pre-task',
                    }),
                (err: unknown) => {
                    ok(err instanceof TaskAbortError);
                    equal(err.taskId, 'pre-task');
                    equal(err.cause, 'pre-reason');
                    return true;
                },
            );
            equal(manager.totalCount, 0);
            equal(manager.failedCount, 0);

            // 2. 排队期 abort 与执行期 abort
            const activeAbortCtrl = new AbortController();
            const pendingAbortCtrl = new AbortController();
            let pendingExecutedCount = 0;
            let activeContextAborted = false;

            // 占槽任务（将在执行中途被 activeAbortCtrl 取消）
            const pActive = manager.add(
                async ({ signal }) => {
                    signal.addEventListener('abort', () => {
                        activeContextAborted = true;
                    });
                    await delay(200);
                },
                { signal: activeAbortCtrl.signal, id: 'active-abort-task' },
            );

            // 排队中任务（将在排队期间被 pendingAbortCtrl 取消）
            const pQueued = manager.add(
                () => {
                    pendingExecutedCount++;
                },
                { signal: pendingAbortCtrl.signal, id: 'queued-abort-task' },
            );

            // 排队期间触发取消
            pendingAbortCtrl.abort('cancel-while-queued');
            await rejects(
                () => pQueued,
                (err: unknown) =>
                    err instanceof TaskAbortError &&
                    err.taskId === 'queued-abort-task' &&
                    err.cause === 'cancel-while-queued',
            );
            equal(pendingExecutedCount, 0);
            equal(manager.pendingCount, 0);

            // 执行期间触发取消
            setTimeout(() => activeAbortCtrl.abort('cancel-while-active'), 15);
            await rejects(
                () => pActive,
                (err: unknown) =>
                    err instanceof TaskAbortError &&
                    err.taskId === 'active-abort-task' &&
                    err.cause === 'cancel-while-active',
            );
            equal(activeContextAborted, true);
            equal(manager.activeCount, 0);

            // 3. clearPending()：清空所有等待任务并全部 reject TaskAbortError，不影响在途任务
            manager.resetStats();
            const runningPromise = manager.add(async () => {
                await delay(30);
                return 'survivor';
            });
            const wait1 = manager.add(() => 'w1', { id: 'w1' });
            const wait2 = manager.add(() => 'w2', { id: 'w2' });

            equal(manager.activeCount, 1);
            equal(manager.pendingCount, 2);

            manager.clearPending();
            equal(manager.pendingCount, 0);

            await rejects(
                () => wait1,
                (err: unknown) =>
                    err instanceof TaskAbortError && err.taskId === 'w1',
            );
            await rejects(
                () => wait2,
                (err: unknown) =>
                    err instanceof TaskAbortError && err.taskId === 'w2',
            );
            equal(await runningPromise, 'survivor');
            equal(manager.completedCount, 1);
            equal(manager.failedCount, 2);
        });
    });

    describe('7. onIdle() 等待语义与单任务业务异常隔离', function () {
        it('单任务抛错触发 taskError 并 reject 自身 Promise，但不阻断后续任务及 onIdle() 完成', async function () {
            const manager = new TaskManager({ concurrency: 2 });

            // 空队列调用 onIdle() 立即 resolve
            await manager.onIdle();

            const taskErrors: Array<{ id?: string; err: unknown }> = [];
            manager.on('taskError', (err, info) => {
                taskErrors.push({ id: info.id, err });
            });

            const p1 = manager.add(async () => {
                await delay(10);
                return 'ok-1';
            });
            const p2 = manager.add(
                async () => {
                    await delay(15);
                    throw new Error('biz-error');
                },
                { id: 'bad-job' },
            );
            const p3 = manager.add(async () => {
                await delay(20);
                return 'ok-3';
            });

            const idlePromise = manager.onIdle();

            equal(await p1, 'ok-1');
            await rejects(() => p2, /biz-error/);
            equal(await p3, 'ok-3');
            await idlePromise;

            equal(taskErrors.length, 1);
            equal(taskErrors[0].id, 'bad-job');
            equal(manager.completedCount, 2);
            equal(manager.failedCount, 1);
            equal(manager.progress, 1);
            equal(manager.state, 'idle');
        });
    });

    describe('8. 补充边界、二叉堆中间节点删除与状态机幂等分支全覆盖', function () {
        it('无参默认构造、多节点二叉堆任意位置取消删除、非法 timeout 校验、重入入队及监听器异常保护', async function () {
            // 1. 无参默认构造与状态切换幂等性
            const mgr = new TaskManager();
            equal(mgr.name, '');
            equal(mgr.concurrency, 1);
            equal(mgr.state, 'idle');
            deepEqual(mgr.getSnapshot(), {
                state: 'idle',
                pendingCount: 0,
                activeCount: 0,
                completedCount: 0,
                failedCount: 0,
                totalCount: 0,
                progress: 0,
            });

            // 非 paused 状态下调用 start / resume，以及空队列 clearPending 均幂等安全
            mgr.start();
            mgr.resume();
            mgr.clearPending();
            mgr.pause();
            mgr.pause(); // 重复 pause 幂等
            equal(mgr.state, 'paused');
            mgr.resume(); // 空队列 resume 回到 idle
            equal(mgr.state, 'idle');

            // autoStart: false 空队列调用 start() 直接转入 idle，以及 pause 后再调 start() 触发 resume
            const manualMgr = new TaskManager({ autoStart: false });
            const manualEvents: string[] = [];
            manualMgr.on('start', () => manualEvents.push('start'));
            manualMgr.on('pause', () => manualEvents.push('pause'));
            manualMgr.on('resume', () => manualEvents.push('resume'));
            manualMgr.start();
            equal(manualMgr.state, 'idle');
            manualMgr.pause();
            manualMgr.start();
            deepEqual(manualEvents, ['start', 'pause', 'resume']);

            // 2. 非法 timeout 参数拒绝 RangeError，以及无 id 任务的超时与取消错误文案
            await rejects(
                () => mgr.add(() => 1, { timeout: 0 }),
                RangeError,
            );
            await rejects(
                () => mgr.add(() => 1, { timeout: -10 }),
                RangeError,
            );
            await rejects(
                () => mgr.add(() => 1, { timeout: NaN }),
                RangeError,
            );

            await rejects(
                () => mgr.add(() => delay(60), { timeout: 15 }),
                (err: unknown) =>
                    err instanceof TaskTimeoutError &&
                    err.taskId === undefined &&
                    err.message.includes('Task timed out'),
            );
            const bareAbort = new TaskAbortError();
            equal(bareAbort.taskId, undefined);
            equal(bareAbort.cause, undefined);

            // 3. 多节点二叉堆（7 个混排优先级节点）定点取消中间节点及携带 signal 的 clearPending
            const heapMgr = new TaskManager({
                concurrency: 1,
                autoStart: false,
            });
            const cMid1 = new AbortController();
            const cMid2 = new AbortController();
            const cKeepSignal = new AbortController();
            const executedOrder: number[] = [];

            const pushPrio = (p: number, sig?: AbortSignal) =>
                heapMgr.add(
                    () => {
                        executedOrder.push(p);
                        return p;
                    },
                    { priority: p, signal: sig },
                );

            const p5 = pushPrio(5);
            const p20 = pushPrio(20, cMid1.signal);
            const p15 = pushPrio(15);
            const p30 = pushPrio(30);
            const p10 = pushPrio(10, cMid2.signal);
            const p25 = pushPrio(25, cKeepSignal.signal);
            const p1 = pushPrio(1);

            // 取消堆内部两个非末尾节点，触发 siftUp / siftDown 左右子树比较
            cMid1.abort('drop-20');
            cMid2.abort('drop-10');
            await rejects(() => p20, TaskAbortError);
            await rejects(() => p10, TaskAbortError);

            heapMgr.start();
            await Promise.all([p5, p15, p30, p25, p1]);
            deepEqual(executedOrder, [30, 25, 15, 5, 1]);

            // 验证带 signal 的等待任务在 paused 状态下被 clearPending() 清理并唤醒 onIdle()
            heapMgr.pause();
            const sigForClear = new AbortController();
            const pendingWithSig = heapMgr.add(() => 'never', {
                signal: sigForClear.signal,
            });
            const waitPausedIdle = heapMgr.onIdle();
            heapMgr.clearPending();
            await rejects(() => pendingWithSig, TaskAbortError);
            await waitPausedIdle;

            // 4. 任务同步序言内递归 add（验证 drainQueue 重入保护）及监听器无 onListenerError 抛错防护
            const reentrantMgr = new TaskManager({ concurrency: 2 });
            reentrantMgr.on('start', () => {
                throw new Error('unhandled-listener-boom');
            });
            let innerPromise!: Promise<string>;
            const outerRes = await reentrantMgr.add(() => {
                innerPromise = reentrantMgr.add(() => 'inner-ok');
                return 'outer-ok';
            });
            equal(outerRes, 'outer-ok');
            equal(await innerPromise, 'inner-ok');

            // 5. onListenerError 监听器异常隔离回调、concurrency 动态缩容自然回落，以及 onIdle() 跨 pause -> resume 等待
            const listenerErrors: Array<{
                err: unknown;
                event: string | symbol;
            }> = [];
            const scaleMgr = new TaskManager({
                concurrency: 3,
                onListenerError(err, event) {
                    listenerErrors.push({ err, event });
                },
            });
            scaleMgr.on('taskComplete', () => {
                throw new Error('listener-err');
            });

            let activeNow = 0;
            const runningHistory: number[] = [];
            const mkJob = (ms: number) => async () => {
                activeNow++;
                runningHistory.push(activeNow);
                await delay(ms);
                activeNow--;
            };

            const j1 = scaleMgr.add(mkJob(30));
            const j2 = scaleMgr.add(mkJob(30));
            const j3 = scaleMgr.add(mkJob(30));
            const j4 = scaleMgr.add(mkJob(15));
            const j5 = scaleMgr.add(mkJob(15));

            // 初始 3 个任务并发运行，此时动态将 concurrency 从 3 缩容至 1：在途 3 个任务不中断，后续退回单并发
            equal(scaleMgr.activeCount, 3);
            scaleMgr.concurrency = 1;
            equal(scaleMgr.concurrency, 1);

            await Promise.all([j1, j2, j3]);
            // 在途 3 任务完成后，j4 与 j5 仅允许以 concurrency=1 串行执行
            ok(scaleMgr.activeCount <= 1);
            scaleMgr.pause();
            let idleResolved = false;
            const waitAcrossPause = scaleMgr.onIdle().then(() => {
                idleResolved = true;
            });
            await j4;
            await delay(20);
            // 若 j5 仍在 pending 且队列处于 paused，onIdle 必须继续等待直至 resume
            if (scaleMgr.pendingCount > 0) {
                equal(idleResolved, false);
            }
            scaleMgr.resume();
            await Promise.all([j5, waitAcrossPause]);
            equal(idleResolved, true);
            ok(listenerErrors.length >= 1);
            equal(listenerErrors[0].event, 'taskComplete');
        });
    });
});
