'use strict';

import {
    strictEqual as equal,
    deepStrictEqual as deepEqual,
    ok,
    rejects,
    throws,
} from 'assert';

import {
    TaskScheduler,
    TaskNotFoundError,
    CyclicDependencyError,
    UnmetDependencyError,
    TaskStateLockError,
} from '../index';

interface Deferred<T = void> {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('TaskScheduler v2.0', function () {
    describe('1. 基础生命周期与可选配置', function () {
        it('支持无 depends / 无 revert 节点的链式注册与状态查询', async function () {
            const scheduler = new TaskScheduler();
            equal(scheduler.size, 0);
            equal(scheduler.has('a'), false);
            equal(scheduler.getState('a'), undefined);
            equal(scheduler.getOutput('a'), undefined);

            const chained = scheduler
                .add('a', {
                    execute() {
                        return 42;
                    },
                })
                .add('b', {
                    depends: ['a'],
                    execute({ deps }) {
                        return deps.a + 8;
                    },
                });

            equal(chained, scheduler);
            equal(scheduler.size, 2);
            equal(scheduler.has('a'), true);
            equal(scheduler.has('b'), true);
            equal(scheduler.getState('a'), 'idle');
            equal(scheduler.getState('b'), 'idle');
            equal(scheduler.getOutput('a'), undefined);

            const outB = await scheduler.up('b');
            equal(outB, 50);
            equal(scheduler.getState('a'), 'executed');
            equal(scheduler.getState('b'), 'executed');
            equal(scheduler.getOutput('a'), 42);
            equal(scheduler.getOutput('b'), 50);

            // 无 revert 配置的节点也可正常回退并清理产出缓存
            await scheduler.down('a');
            equal(scheduler.getState('a'), 'idle');
            equal(scheduler.getState('b'), 'idle');
            equal(scheduler.getOutput('a'), undefined);
            equal(scheduler.getOutput('b'), undefined);
        });

        it('支持正向返回 undefined 的无返回值任务并保持已执行幂等', async function () {
            const scheduler = new TaskScheduler<{ init: void }>();
            let execCount = 0;

            scheduler.add('init', {
                execute() {
                    execCount++;
                },
            });

            await scheduler.up('init');
            equal(execCount, 1);
            equal(scheduler.getState('init'), 'executed');
            equal(scheduler.getOutput('init'), undefined);

            // 再次 up 不应因 output === undefined 而重复执行
            await scheduler.up('init');
            equal(execCount, 1);
        });

        it('remove 对不存在的任务幂等返回 false，成功移除返回 true', function () {
            const scheduler = new TaskScheduler();
            equal(scheduler.remove('missing'), false);

            scheduler.add('temp', { execute() {} });
            equal(scheduler.size, 1);
            equal(scheduler.remove('temp'), true);
            equal(scheduler.size, 0);
            equal(scheduler.has('temp'), false);
            equal(scheduler.remove('temp'), false);
        });
    });

    describe('2. up（Pull 向上拉取）语义', function () {
        it('菱形依赖（A -> B, C -> D）自动向上并发补齐，A 只执行一次，不触发旁路与下游', async function () {
            const scheduler = new TaskScheduler<{
                A: string;
                B: string;
                C: string;
                D: string;
                E_bypass: string;
                F_downstream: string;
            }>();

            const events: string[] = [];
            let countA = 0;
            const gateB = createDeferred<void>();
            const gateC = createDeferred<void>();

            scheduler
                .add('A', {
                    execute() {
                        countA++;
                        events.push('A');
                        return 'a';
                    },
                })
                .add('B', {
                    depends: ['A'],
                    async execute({ deps }) {
                        events.push('B:start');
                        await gateB.promise;
                        events.push('B:end');
                        return `${deps.A}->b`;
                    },
                })
                .add('C', {
                    depends: ['A'],
                    async execute({ deps }) {
                        events.push('C:start');
                        await gateC.promise;
                        events.push('C:end');
                        return `${deps.A}->c`;
                    },
                })
                .add('D', {
                    depends: ['B', 'C'],
                    execute({ deps }) {
                        events.push('D');
                        return `${deps.B}+${deps.C}->d`;
                    },
                })
                .add('E_bypass', {
                    depends: ['A'],
                    execute() {
                        events.push('E_bypass');
                        return 'e';
                    },
                })
                .add('F_downstream', {
                    depends: ['D'],
                    execute() {
                        events.push('F_downstream');
                        return 'f';
                    },
                });

            const upPromise = scheduler.up('D');

            // 等待微任务推进，A 完成后 B 与 C 应当同时处于 running
            await new Promise((r) => setTimeout(r, 0));
            equal(scheduler.getState('A'), 'executed');
            equal(scheduler.getState('B'), 'running');
            equal(scheduler.getState('C'), 'running');
            equal(scheduler.getState('D'), 'idle');

            gateC.resolve();
            await new Promise((r) => setTimeout(r, 0));
            // B 尚未完成，D 仍不能启动
            equal(scheduler.getState('D'), 'idle');

            gateB.resolve();
            const resultD = await upPromise;

            equal(resultD, 'a->b+a->c->d');
            equal(countA, 1);
            deepEqual(events.slice(0, 3), ['A', 'B:start', 'C:start']);
            equal(events[events.length - 1], 'D');

            // 旁路节点与 D 的下游节点均未被触发
            equal(scheduler.getState('E_bypass'), 'idle');
            equal(scheduler.getState('F_downstream'), 'idle');

            // 已就绪节点再次调用 up 直接返回缓存产出，不重复执行
            const cachedD = await scheduler.up('D');
            equal(cachedD, 'a->b+a->c->d');
            equal(events.filter((e) => e === 'D').length, 1);
        });
    });

    describe('3. cascade（Push 向下广播）语义', function () {
        it('目标节点前置依赖未就绪时立即抛 UnmetDependencyError', async function () {
            const scheduler = new TaskScheduler();
            let executed = false;

            scheduler
                .add('db', { execute: () => 'db-ok' })
                .add('cache', { execute: () => 'cache-ok' })
                .add('app', {
                    depends: ['db', 'cache'],
                    execute() {
                        executed = true;
                    },
                });

            await scheduler.up('db');

            await rejects(
                () => scheduler.cascade('app'),
                (err: unknown) => {
                    ok(err instanceof UnmetDependencyError);
                    equal(err.taskName, 'app');
                    deepEqual(err.unmetDepends, ['cache']);
                    return true;
                },
            );
            equal(executed, false);
            equal(scheduler.getState('app'), 'idle');
        });

        it('前置就绪时并发推进可激活子树，多父依赖节点须等待全部父节点就绪，且 await 返回时全子树已完成', async function () {
            const scheduler = new TaskScheduler<{
                root: string;
                left: string;
                right: string;
                join: string;
                extRoot: string;
                multiRootChild: string;
            }>();

            const order: string[] = [];

            scheduler
                .add('root', {
                    async execute() {
                        order.push('root');
                        return 'R';
                    },
                })
                .add('left', {
                    depends: ['root'],
                    async execute({ deps }) {
                        await new Promise((r) => setTimeout(r, 20));
                        order.push('left');
                        return `${deps.root}-L`;
                    },
                })
                .add('right', {
                    depends: ['root'],
                    async execute({ deps }) {
                        await new Promise((r) => setTimeout(r, 5));
                        order.push('right');
                        return `${deps.root}-R`;
                    },
                })
                .add('join', {
                    depends: ['left', 'right'],
                    async execute({ deps }) {
                        order.push('join');
                        return `${deps.left}&${deps.right}`;
                    },
                })
                .add('extRoot', {
                    execute() {
                        order.push('extRoot');
                        return 'EXT';
                    },
                })
                .add('multiRootChild', {
                    depends: ['join', 'extRoot'],
                    execute({ deps }) {
                        order.push('multiRootChild');
                        return `${deps.join}+${deps.extRoot}`;
                    },
                });

            const rootOut = await scheduler.cascade('root');
            equal(rootOut, 'R');

            // await cascade 返回时，所有可激活下游子孙均已 executed
            equal(scheduler.getState('root'), 'executed');
            equal(scheduler.getState('left'), 'executed');
            equal(scheduler.getState('right'), 'executed');
            equal(scheduler.getState('join'), 'executed');
            equal(scheduler.getOutput('join'), 'R-L&R-R');
            deepEqual(order, ['root', 'right', 'left', 'join']);

            // extRoot 尚未执行，因此 multiRootChild 保持 idle
            equal(scheduler.getState('extRoot'), 'idle');
            equal(scheduler.getState('multiRootChild'), 'idle');

            // 当再次对已 executed 的 join 之前完成 extRoot 并 cascade('extRoot')，multiRootChild 自动被激活
            await scheduler.cascade('extRoot');
            equal(scheduler.getState('multiRootChild'), 'executed');
            equal(scheduler.getOutput('multiRootChild'), 'R-L&R-R+EXT');
        });

        it('对已处于 executed 的节点调用 cascade，不重复执行自身但仍拉起未执行的下游', async function () {
            const scheduler = new TaskScheduler();
            let rootExecCount = 0;
            let childExecCount = 0;

            scheduler.add('root', {
                execute() {
                    rootExecCount++;
                    return 'root-val';
                },
            });

            // 仅通过 up 执行 root
            await scheduler.up('root');
            equal(rootExecCount, 1);

            // 动态注册下游节点后调用 cascade('root')
            scheduler.add('child', {
                depends: ['root'],
                execute({ deps }) {
                    childExecCount++;
                    return `${deps.root}-child`;
                },
            });

            const res = await scheduler.cascade('root');
            equal(res, 'root-val');
            equal(rootExecCount, 1);
            equal(childExecCount, 1);
            equal(scheduler.getState('child'), 'executed');
            equal(scheduler.getOutput('child'), 'root-val-child');
        });
    });

    describe('4. down / downAll 逆拓扑级联回退', function () {
        it('菱形图严格按 [D] -> [B, C 并发] -> [A] 逆拓扑序回退，跳过 idle 节点，清理 output 缓存', async function () {
            const scheduler = new TaskScheduler<{
                A: string;
                B: string;
                C: string;
                D: string;
                IdleBypass: string;
            }>();

            const revertEvents: string[] = [];
            let idleRevertCount = 0;
            const gateRevertB = createDeferred<void>();
            const gateRevertC = createDeferred<void>();

            scheduler
                .add('A', {
                    execute: () => 'outA',
                    revert(out) {
                        revertEvents.push(`A:${out}`);
                    },
                })
                .add('B', {
                    depends: ['A'],
                    execute: () => 'outB',
                    async revert(out, { deps }) {
                        // 回退 B 时，上游 A 必须仍处于 executed 且产出可读
                        equal(scheduler.getState('A'), 'executed');
                        equal(deps.A, 'outA');
                        revertEvents.push(`B:start:${out}`);
                        await gateRevertB.promise;
                        revertEvents.push('B:end');
                    },
                })
                .add('C', {
                    depends: ['A'],
                    execute: () => 'outC',
                    async revert(out, { deps }) {
                        equal(scheduler.getState('A'), 'executed');
                        equal(deps.A, 'outA');
                        revertEvents.push(`C:start:${out}`);
                        await gateRevertC.promise;
                        revertEvents.push('C:end');
                    },
                })
                .add('D', {
                    depends: ['B', 'C'],
                    execute: () => 'outD',
                    revert(out, { deps }) {
                        equal(deps.B, 'outB');
                        equal(deps.C, 'outC');
                        revertEvents.push(`D:${out}`);
                    },
                })
                .add('IdleBypass', {
                    depends: ['A'],
                    execute: () => 'outIdle',
                    revert() {
                        idleRevertCount++;
                    },
                });

            await scheduler.up('D');
            equal(scheduler.getState('IdleBypass'), 'idle');

            const downPromise = scheduler.down('A');

            // D 先回退完毕后，B 和 C 应当并发进入 reverting，而 A 仍处于 executed
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            equal(scheduler.getState('D'), 'idle');
            equal(scheduler.getOutput('D'), undefined);
            equal(scheduler.getState('B'), 'reverting');
            equal(scheduler.getState('C'), 'reverting');
            equal(scheduler.getState('A'), 'executed');

            gateRevertC.resolve();
            await Promise.resolve();
            // B 尚未回退完毕，A 绝不能提前回退
            equal(scheduler.getState('A'), 'executed');

            gateRevertB.resolve();
            await downPromise;

            equal(idleRevertCount, 0);
            equal( revertEvents[0], 'D:outD');
            deepEqual(revertEvents.slice(1, 3), [
                'B:start:outB',
                'C:start:outC',
            ]);
            equal(revertEvents[revertEvents.length - 1], 'A:outA');

            for (const key of ['A', 'B', 'C', 'D', 'IdleBypass'] as const) {
                equal(scheduler.getState(key), 'idle');
                equal(scheduler.getOutput(key), undefined);
            }
        });

        it('down 与 downAll 对 failed 节点直接重置为 idle 且不误调 revert', async function () {
            const scheduler = new TaskScheduler();
            let revertCalled = false;

            scheduler
                .add('okRoot', {
                    execute: () => 'ok',
                    revert() {},
                })
                .add('broken', {
                    depends: ['okRoot'],
                    execute() {
                        throw new Error('boom');
                    },
                    revert() {
                        revertCalled = true;
                    },
                });

            await rejects(() => scheduler.up('broken'), /boom/);
            equal(scheduler.getState('okRoot'), 'executed');
            equal(scheduler.getState('broken'), 'failed');

            await scheduler.downAll();
            equal(revertCalled, false);
            equal(scheduler.getState('broken'), 'idle');
            equal(scheduler.getState('okRoot'), 'idle');
        });
    });

    describe('5. 强类型产出托管与 revert(output, { deps }) 上下文只读隔离', function () {
        it('仅注入显式声明的 depends 产出（冻结只读），并在编译期拦截未声明依赖与自依赖', async function () {
            interface AppTasks {
                config: { host: string; port: number };
                secret: string;
                db: { uri: string; connected: boolean };
                server: { listening: string };
            }

            const closedResources: string[] = [];
            const scheduler = new TaskScheduler<AppTasks>();

            scheduler
                .add('config', {
                    execute({ deps }) {
                        // @ts-expect-error 未声明 depends 时，deps 上不应暴露其他任务键
                        void deps.secret;
                        deepEqual(Object.keys(deps), []);
                        return { host: '127.0.0.1', port: 5432 };
                    },
                })
                .add('secret', {
                    execute() {
                        return 's3cr3t';
                    },
                })
                .add('db', {
                    depends: ['config'],
                    execute({ deps }) {
                        // @ts-expect-error secret 未在 depends 中声明，编译期应报错
                        void deps.secret;
                        // 运行期也严禁泄漏未声明的上游产出，且 deps 对象只读冻结
                        deepEqual(Object.keys(deps), ['config']);
                        ok(Object.isFrozen(deps));
                        return {
                            uri: `postgres://${deps.config.host}:${deps.config.port}`,
                            connected: true,
                        };
                    },
                    revert(output, { deps }) {
                        closedResources.push(
                            `db:${output.uri}@${deps.config.port}`,
                        );
                    },
                })
                .add('server', {
                    depends: ['db'],
                    execute({ deps }) {
                        return { listening: deps.db.uri };
                    },
                    revert(output, { deps }) {
                        closedResources.push(
                            `server:${output.listening}:dbConnected=${deps.db.connected}`,
                        );
                    },
                });

            if (false as boolean) {
                // 编译期禁止自依赖
                scheduler.add('secret', {
                    // @ts-expect-error 禁止节点在 depends 中依赖自身
                    depends: ['secret'],
                    execute: () => 'invalid',
                });
            }

            await scheduler.up('secret');
            const serverOut = await scheduler.up('server');
            deepEqual(serverOut, {
                listening: 'postgres://127.0.0.1:5432',
            });

            await scheduler.down('config');
            deepEqual(closedResources, [
                'server:postgres://127.0.0.1:5432:dbConnected=true',
                'db:postgres://127.0.0.1:5432@5432',
            ]);
        });
    });

    describe('6. 乱序注册、存在性预检与增量有向环检测', function () {
        it('支持先注册子节点再注册父节点（乱序注册）并正常调度', async function () {
            const scheduler = new TaskScheduler<{
                http: string;
                service: string;
                db: string;
            }>();

            scheduler
                .add('http', {
                    depends: ['service'],
                    execute: ({ deps }) => `http(${deps.service})`,
                })
                .add('service', {
                    depends: ['db'],
                    execute: ({ deps }) => `svc(${deps.db})`,
                })
                .add('db', {
                    execute: () => 'pg',
                });

            const res = await scheduler.up('http');
            equal(res, 'http(svc(pg))');

            await scheduler.down('db');
            equal(scheduler.getState('http'), 'idle');
            equal(scheduler.getState('db'), 'idle');

            await scheduler.cascade('db');
            equal(scheduler.getOutput('http'), 'http(svc(pg))');
        });

        it('目标不存在或缺少依赖节点时抛 TaskNotFoundError（零副作用失败）', async function () {
            const scheduler = new TaskScheduler();
            let sideEffect = false;

            scheduler
                .add('valid', {
                    execute() {
                        sideEffect = true;
                    },
                })
                .add('orphan', {
                    depends: ['valid', 'missingDep'],
                    execute() {
                        sideEffect = true;
                    },
                });

            // 目标不存在
            await rejects(
                () => scheduler.up('noSuchTask'),
                (err: unknown) => {
                    ok(err instanceof TaskNotFoundError);
                    equal(err.taskName, 'noSuchTask');
                    equal(err.referencedBy, undefined);
                    return true;
                },
            );
            await rejects(
                () => scheduler.cascade('noSuchTask'),
                (err: unknown) =>
                    err instanceof TaskNotFoundError &&
                    err.taskName === 'noSuchTask',
            );
            await rejects(
                () => scheduler.down('noSuchTask'),
                (err: unknown) =>
                    err instanceof TaskNotFoundError &&
                    err.taskName === 'noSuchTask',
            );

            // 依赖未注册（预检阶段立即失败，valid 不应被执行）
            await rejects(
                () => scheduler.up('orphan'),
                (err: unknown) => {
                    ok(err instanceof TaskNotFoundError);
                    equal(err.taskName, 'missingDep');
                    equal(err.referencedBy, 'orphan');
                    return true;
                },
            );
            equal(sideEffect, false);
            equal(scheduler.getState('valid'), 'idle');

            await rejects(
                () => scheduler.upAll(),
                (err: unknown) =>
                    err instanceof TaskNotFoundError &&
                    err.taskName === 'missingDep' &&
                    err.referencedBy === 'orphan',
            );
            equal(sideEffect, false);

            await rejects(
                () => scheduler.cascade('valid'),
                (err: unknown) =>
                    err instanceof TaskNotFoundError &&
                    err.taskName === 'missingDep' &&
                    err.referencedBy === 'orphan',
            );
            equal(sideEffect, false);
        });

        it('自环、二元环与多元环在闭合 add 时立即同步抛 CyclicDependencyError 且不污染图状态', function () {
            // 1. 自环 A -> A
            const s1 = new TaskScheduler();
            throws(
                () =>
                    s1.add('a', {
                        depends: ['a'],
                        execute() {},
                    }),
                (err: unknown) => {
                    ok(err instanceof CyclicDependencyError);
                    deepEqual(err.cycle, ['a', 'a']);
                    return true;
                },
            );
            equal(s1.size, 0);

            // 2. 二元环 A <-> B
            const s2 = new TaskScheduler();
            s2.add('a', { depends: ['b'], execute() {} });
            throws(
                () => s2.add('b', { depends: ['a'], execute() {} }),
                (err: unknown) => {
                    ok(err instanceof CyclicDependencyError);
                    deepEqual(err.cycle, ['b', 'a', 'b']);
                    return true;
                },
            );
            equal(s2.has('b'), false);

            // 3. 多元环 A -> B -> C -> A（含覆盖既有 idle 节点触发成环时的原子保护）
            const s3 = new TaskScheduler();
            s3.add('a', { execute: () => 'safe-a' });
            s3.add('b', { depends: ['a'], execute: () => 'b' });
            s3.add('c', { depends: ['b'], execute: () => 'c' });

            throws(
                () => s3.add('a', { depends: ['c'], execute: () => 'bad-a' }),
                (err: unknown) => {
                    ok(err instanceof CyclicDependencyError);
                    deepEqual(err.cycle, ['a', 'c', 'b', 'a']);
                    return true;
                },
            );
            // 原有合法的 'a' 节点未被破坏
            equal(s3.has('a'), true);
        });
    });

    describe('7. 状态锁保护与启动前替换（DI Mock）', function () {
        it('允许对 idle 与 failed 状态的节点执行同名 add 覆盖或 remove（保留下游反向索引）', async function () {
            const scheduler = new TaskScheduler<{
                db: string;
                api: string;
            }>();

            scheduler
                .add('db', {
                    execute() {
                        throw new Error('real-db-offline');
                    },
                })
                .add('api', {
                    depends: ['db'],
                    execute: ({ deps }) => `api-on-${deps.db}`,
                });

            // 1. idle 状态下允许直接同名覆盖或 remove + add
            scheduler.remove('db');
            scheduler.add('db', {
                execute() {
                    throw new Error('still-offline');
                },
            });

            // 2. 执行失败进入 failed 状态后，允许同名替换为 Mock 实现
            await rejects(() => scheduler.up('api'), /still-offline/);
            equal(scheduler.getState('db'), 'failed');

            scheduler.add('db', {
                execute: () => 'mock-sqlite',
            });
            equal(scheduler.getState('db'), 'idle');

            // 确认下游 api 对 db 的反向依赖仍然生效
            await scheduler.cascade('db');
            equal(scheduler.getOutput('api'), 'api-on-mock-sqlite');
        });

        it('对 running / reverting / executed 节点执行 add 或 remove 抛 TaskStateLockError，且正逆向并发互斥', async function () {
            const scheduler = new TaskScheduler<{
                a: string;
                b: string;
            }>();

            const runGate = createDeferred<string>();
            const revertGate = createDeferred<void>();

            scheduler
                .add('a', {
                    async execute() {
                        return await runGate.promise;
                    },
                    async revert() {
                        await revertGate.promise;
                    },
                })
                .add('b', {
                    depends: ['a'],
                    execute: ({ deps }) => `${deps.a}-b`,
                });

            // 1. running 状态锁测试
            const upPromise = scheduler.up('b');
            await Promise.resolve();
            equal(scheduler.getState('a'), 'running');

            throws(
                () => scheduler.remove('a'),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'running',
            );
            throws(
                () => scheduler.add('a', { execute: () => 'override' }),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'running',
            );
            // 正向 running 期间并发调用 down / downAll 立即抛 TaskStateLockError
            await rejects(
                () => scheduler.down('a'),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'running',
            );
            await rejects(
                () => scheduler.downAll(),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'running',
            );

            // 2. executed 状态锁测试
            runGate.resolve('ok');
            await upPromise;
            equal(scheduler.getState('a'), 'executed');

            throws(
                () => scheduler.remove('a'),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'executed',
            );
            throws(
                () => scheduler.add('a', { execute: () => 'override' }),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'executed',
            );

            // 3. reverting 状态锁测试
            const downPromise = scheduler.down('a');
            await Promise.resolve();
            await Promise.resolve();
            equal(scheduler.getState('a'), 'reverting');

            throws(
                () => scheduler.remove('a'),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'reverting',
            );
            // 逆向 reverting 期间并发调用 up / cascade / upAll 立即抛 TaskStateLockError
            await rejects(
                () => scheduler.up('b'),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'reverting',
            );
            await rejects(
                () => scheduler.cascade('a'),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'reverting',
            );
            await rejects(
                () => scheduler.upAll(),
                (err: unknown) =>
                    err instanceof TaskStateLockError &&
                    err.taskName === 'a' &&
                    err.currentState === 'reverting',
            );

            revertGate.resolve();
            await downPromise;
            equal(scheduler.getState('a'), 'idle');
            equal(scheduler.remove('b'), true);
            equal(scheduler.remove('a'), true);
        });
    });

    describe('8. Singleflight 同向并发重入合并', function () {
        it('并发调用多个 up / upAll 及并发调用多个 down 时，共享节点严格只执行/回退 1 次', async function () {
            const scheduler = new TaskScheduler<{
                A: number;
                B: number;
                C: number;
                D: number;
            }>();

            const execCounts = { A: 0, B: 0, C: 0, D: 0 };
            const revertCounts = { A: 0, B: 0, C: 0, D: 0 };

            scheduler
                .add('A', {
                    async execute() {
                        execCounts.A++;
                        await new Promise((r) => setTimeout(r, 15));
                        return 10;
                    },
                    async revert() {
                        revertCounts.A++;
                        await new Promise((r) => setTimeout(r, 15));
                    },
                })
                .add('B', {
                    depends: ['A'],
                    async execute({ deps }) {
                        execCounts.B++;
                        await new Promise((r) => setTimeout(r, 10));
                        return deps.A + 1;
                    },
                    async revert() {
                        revertCounts.B++;
                        await new Promise((r) => setTimeout(r, 10));
                    },
                })
                .add('C', {
                    depends: ['A'],
                    async execute({ deps }) {
                        execCounts.C++;
                        await new Promise((r) => setTimeout(r, 10));
                        return deps.A + 2;
                    },
                    async revert() {
                        revertCounts.C++;
                        await new Promise((r) => setTimeout(r, 10));
                    },
                })
                .add('D', {
                    depends: ['B', 'C'],
                    async execute({ deps }) {
                        execCounts.D++;
                        await new Promise((r) => setTimeout(r, 10));
                        return deps.B * deps.C;
                    },
                    async revert() {
                        revertCounts.D++;
                        await new Promise((r) => setTimeout(r, 10));
                    },
                });

            const [r1, r2, r3] = await Promise.all([
                scheduler.up('D'),
                scheduler.up('D'),
                scheduler.up('B'),
                scheduler.upAll(),
            ]);

            equal(r1, 11 * 12);
            equal(r2, 11 * 12);
            equal(r3, 11);
            deepEqual(execCounts, { A: 1, B: 1, C: 1, D: 1 });

            await Promise.all([
                scheduler.down('B'),
                scheduler.down('A'),
                scheduler.downAll(),
            ]);

            deepEqual(revertCounts, { A: 1, B: 1, C: 1, D: 1 });
        });
    });

    describe('9. 三档 onError 错误恢复策略（halt / rollback / isolate）', function () {
        it("onError: 'halt'（默认）阻断后续节点、等待飞行中兄弟收尾、保留已完成现场并支持断点重试", async function () {
            const scheduler = new TaskScheduler();
            let shouldFailC = true;
            let siblingFinished = false;
            let execCountB = 0;

            scheduler
                .add('A', { execute: () => 'A' })
                .add('B', {
                    depends: ['A'],
                    execute() {
                        execCountB++;
                        return 'B';
                    },
                })
                .add('C', {
                    depends: ['B'],
                    async execute() {
                        await new Promise((r) => setTimeout(r, 5));
                        if (shouldFailC) {
                            throw new Error('errC');
                        }
                        return 'C';
                    },
                })
                .add('E_sibling', {
                    depends: ['B'],
                    async execute() {
                        await new Promise((r) => setTimeout(r, 25));
                        siblingFinished = true;
                        return 'E';
                    },
                })
                .add('D', {
                    depends: ['C', 'E_sibling'],
                    execute: () => 'D',
                });

            await rejects(() => scheduler.up('D'), /errC/);

            // 飞行中并行任务 E_sibling 已经收尾完成
            equal(siblingFinished, true);
            equal(scheduler.getState('A'), 'executed');
            equal(scheduler.getState('B'), 'executed');
            equal(scheduler.getState('E_sibling'), 'executed');
            equal(scheduler.getState('C'), 'failed');
            equal(scheduler.getState('D'), 'idle');

            // 修复 C 后断点重试：A / B / E_sibling 不重复执行
            shouldFailC = false;
            const resD = await scheduler.up('D');
            equal(resD, 'D');
            equal(execCountB, 1);
            equal(scheduler.getState('C'), 'executed');
            equal(scheduler.getState('D'), 'executed');
        });

        it("onError: 'rollback' 仅按逆拓扑序回滚本次新执行节点（含飞行中兄弟），保留历史已完成节点，重置失败节点为 idle", async function () {
            const scheduler = new TaskScheduler({ defaultOnError: 'rollback' });
            const reverted: string[] = [];

            scheduler
                .add('A_historic', {
                    execute: () => 'A',
                    revert: () => {
                        reverted.push('A_historic');
                    },
                })
                .add('B1', {
                    depends: ['A_historic'],
                    execute: () => 'B1',
                    revert: () => {
                        reverted.push('B1');
                    },
                })
                .add('B2', {
                    depends: ['B1'],
                    execute: () => 'B2',
                    revert: () => {
                        reverted.push('B2');
                    },
                })
                .add('E_inflight', {
                    depends: ['B1'],
                    async execute() {
                        await new Promise((r) => setTimeout(r, 25));
                        return 'E';
                    },
                    revert: () => {
                        reverted.push('E_inflight');
                    },
                })
                .add('C_fail', {
                    depends: ['B2'],
                    async execute() {
                        await new Promise((r) => setTimeout(r, 5));
                        throw new Error('errC-rollback');
                    },
                    revert: () => {
                        // C_fail 正向未成功，绝不应调用 revert
                        reverted.push('C_fail_SHOULD_NOT_REVERT');
                    },
                })
                .add('D', {
                    depends: ['C_fail', 'E_inflight'],
                    execute: () => 'D',
                });

            // A_historic 在早先调用中已完成
            await scheduler.up('A_historic');
            equal(scheduler.getState('A_historic'), 'executed');

            // 本次调用触发 B1 -> (B2 -> C_fail, E_inflight) -> D
            await rejects(() => scheduler.up('D'), /errC-rollback/);

            // 1. 历史节点 A_historic 保持 executed 不受影响
            equal(scheduler.getState('A_historic'), 'executed');
            equal(scheduler.getOutput('A_historic'), 'A');

            // 2. 本次新执行的 B1、B2、E_inflight 全部按逆拓扑序回退至 idle（B2 与 E_inflight 先于 B1）
            equal(scheduler.getState('B1'), 'idle');
            equal(scheduler.getState('B2'), 'idle');
            equal(scheduler.getState('E_inflight'), 'idle');
            // 3. C_fail 置回 idle 且不触发 revert，D 保持 idle
            equal(scheduler.getState('C_fail'), 'idle');
            equal(scheduler.getState('D'), 'idle');

            equal(reverted.includes('A_historic'), false);
            equal(reverted.includes('C_fail_SHOULD_NOT_REVERT'), false);
            equal(reverted[reverted.length - 1], 'B1');
            deepEqual([...reverted].sort(), ['B1', 'B2', 'E_inflight']);
        });

        it("onError: 'rollback' 回滚阶段也抛错时抛出 AggregateError，且 errors[0] 恒为原始正向错误", async function () {
            const scheduler = new TaskScheduler();
            const forwardErr = new Error('forward-boom');
            const revertErr = new Error('revert-boom');

            scheduler
                .add('step1', {
                    execute: () => 'ok1',
                    revert() {
                        throw revertErr;
                    },
                })
                .add('step2', {
                    depends: ['step1'],
                    execute() {
                        throw forwardErr;
                    },
                });

            await rejects(
                () => scheduler.up('step2', { onError: 'rollback' }),
                (err: unknown) => {
                    ok(err instanceof AggregateError);
                    equal(err.errors.length, 2);
                    equal(err.errors[0], forwardErr);
                    equal(err.errors[1], revertErr);
                    return true;
                },
            );
        });

        it("onError: 'isolate' 隔离故障分支并继续推进互不依赖的兄弟分支，支持单错误与多错误 AggregateError", async function () {
            const scheduler = new TaskScheduler();
            const err1 = new Error('branch1-fail');
            const err2 = new Error('branch2-fail');

            scheduler
                .add('root', { execute: () => 'root' })
                // 分支 1：失败，阻断 b1_child
                .add('b1_fail', {
                    depends: ['root'],
                    async execute() {
                        await new Promise((r) => setTimeout(r, 5));
                        throw err1;
                    },
                })
                .add('b1_child', {
                    depends: ['b1_fail'],
                    execute: () => 'never',
                })
                // 分支 2：失败
                .add('b2_fail', {
                    depends: ['root'],
                    async execute() {
                        await new Promise((r) => setTimeout(r, 10));
                        throw err2;
                    },
                })
                // 分支 3：健康独立分支，包含多级下游，必须完整执行完毕
                .add('b3_ok', {
                    depends: ['root'],
                    async execute() {
                        await new Promise((r) => setTimeout(r, 15));
                        return 'b3';
                    },
                })
                .add('b3_leaf', {
                    depends: ['b3_ok'],
                    async execute({ deps }) {
                        await new Promise((r) => setTimeout(r, 10));
                        return `${deps.b3_ok}->leaf`;
                    },
                });

            await rejects(
                () => scheduler.upAll({ onError: 'isolate' }),
                (err: unknown) => {
                    ok(err instanceof AggregateError);
                    equal(err.errors.length, 2);
                    ok(err.errors.includes(err1));
                    ok(err.errors.includes(err2));
                    return true;
                },
            );

            equal(scheduler.getState('root'), 'executed');
            equal(scheduler.getState('b1_fail'), 'failed');
            equal(scheduler.getState('b1_child'), 'idle');
            equal(scheduler.getState('b2_fail'), 'failed');
            equal(scheduler.getState('b3_ok'), 'executed');
            equal(scheduler.getState('b3_leaf'), 'executed');
            equal(scheduler.getOutput('b3_leaf'), 'b3->leaf');
        });
    });

    describe('10. 补充边界、逆向异常聚合与并发不变量全覆盖', function () {
        it('空图 upAll / downAll、idle 节点幂等 down、以及 down / downAll 回退单错误与 AggregateError 聚合', async function () {
            const empty = new TaskScheduler();
            await empty.upAll();
            await empty.downAll();

            // 对已处于 idle 的节点直接 down 幂等返回
            const idleScheduler = new TaskScheduler();
            idleScheduler.add('onlyIdle', { execute: () => 1 });
            await idleScheduler.down('onlyIdle');
            equal(idleScheduler.getState('onlyIdle'), 'idle');

            // down 单错误与多分支并行回退 AggregateError（且回退失败节点保持 executed 不破坏拓扑不变量）
            const s1 = new TaskScheduler();
            s1.add('root', { execute: () => 'r' })
                .add('c1', {
                    depends: ['root'],
                    execute: () => '1',
                    revert() {
                        throw new Error('down-err-1');
                    },
                })
                .add('c2', {
                    depends: ['root'],
                    execute: () => '2',
                    revert() {
                        throw new Error('down-err-2');
                    },
                });

            await s1.up('c1');
            await rejects(() => s1.down('c1'), /down-err-1/);
            equal(s1.getState('c1'), 'executed');
            equal(s1.getState('root'), 'executed');

            await s1.up('c2');
            await rejects(
                () => s1.down('root'),
                (err: unknown) =>
                    err instanceof AggregateError && err.errors.length === 2,
            );
            await rejects(
                () => s1.downAll(),
                (err: unknown) =>
                    err instanceof AggregateError && err.errors.length === 2,
            );

            // downAll 单错误分支
            const s2 = new TaskScheduler();
            s2.add('singleFailRevert', {
                execute: () => 'ok',
                revert() {
                    throw new Error('downAll-single-err');
                },
            });
            await s2.upAll();
            await rejects(() => s2.downAll(), /downAll-single-err/);
        });

        it('cascade 全链路 reverting 锁预检、直接依赖缺失预检、外部 running 依赖汇聚激活与 options.onError', async function () {
            // 1. cascade 目标自身直接依赖未注册 -> TaskNotFoundError
            const sMissing = new TaskScheduler();
            sMissing.add('app', { depends: ['missingDb'], execute: () => 1 });
            await rejects(
                () => sMissing.cascade('app'),
                (err: unknown) =>
                    err instanceof TaskNotFoundError &&
                    err.taskName === 'missingDb' &&
                    err.referencedBy === 'app',
            );

            // 2. up 目标自身 reverting、cascade 父节点 reverting、下游子节点 reverting、下游另一父节点 reverting
            const sLock = new TaskScheduler();
            const revP = createDeferred<void>();
            const revChild = createDeferred<void>();
            const revExt = createDeferred<void>();

            sLock
                .add('p', {
                    execute: () => 'p',
                    revert: () => revP.promise,
                })
                .add('ext', {
                    execute: () => 'ext',
                    revert: () => revExt.promise,
                })
                .add('mid', {
                    depends: ['p'],
                    execute: () => 'mid',
                })
                .add('child', {
                    depends: ['mid', 'ext'],
                    execute: () => 'child',
                    revert: () => revChild.promise,
                });

            await sLock.upAll();

            // 2a. child 处于 reverting 时：直接 up('child') 与 cascade('mid') 均抛 TaskStateLockError
            const pDownChild = sLock.down('child');
            await new Promise((r) => setTimeout(r, 0));
            equal(sLock.getState('child'), 'reverting');
            await rejects(() => sLock.up('child'), TaskStateLockError);
            await rejects(() => sLock.cascade('mid'), TaskStateLockError);
            revChild.resolve();
            await pDownChild;

            // 2b. 外部父节点 ext 处于 reverting 时：cascade('mid') 检测到下游 child 的依赖 ext 正在 reverting
            const pDownExt = sLock.down('ext');
            await new Promise((r) => setTimeout(r, 0));
            equal(sLock.getState('ext'), 'reverting');
            await rejects(() => sLock.cascade('mid'), TaskStateLockError);
            revExt.resolve();
            await pDownExt;

            // 2c. 父节点 p 处于 reverting 时：cascade('mid') 检测到自身直接依赖 p 正在 reverting
            await sLock.down('mid');
            const pDownP = sLock.down('p');
            await new Promise((r) => setTimeout(r, 0));
            equal(sLock.getState('p'), 'reverting');
            await rejects(() => sLock.cascade('mid'), TaskStateLockError);
            revP.resolve();
            await pDownP;

            // 3. cascade 下游多父节点中另一外部父节点正处于 running 时，自动汇入 Singleflight 并激活下游
            const sJoin = new TaskScheduler();
            const extRunGate = createDeferred<string>();
            sJoin
                .add('a', { execute: () => 'A' })
                .add('extRunning', { execute: () => extRunGate.promise })
                .add('joined', {
                    depends: ['a', 'extRunning'],
                    execute: ({ deps }) => `${deps.a}+${deps.extRunning}`,
                });

            const pUpExt = sJoin.up('extRunning');
            await new Promise((r) => setTimeout(r, 0));
            equal(sJoin.getState('extRunning'), 'running');

            const pCascadeA = sJoin.cascade('a', { onError: 'halt' });
            extRunGate.resolve('EXT');
            await Promise.all([pUpExt, pCascadeA]);
            equal(sJoin.getOutput('joined'), 'A+EXT');
        });

        it("isolate 单错误上抛、rollback 首节点即失败、以及外部并发依赖存在时 rollback 不越权回退父节点", async function () {
            // 1. isolate 仅 1 个错误时直接抛原错误而非 AggregateError
            const sIso = new TaskScheduler();
            sIso.add('bad', {
                execute() {
                    throw new Error('single-iso-err');
                },
            }).add('good', {
                execute: () => 'ok',
            });
            await rejects(
                () => sIso.upAll({ onError: 'isolate' }),
                (err: unknown) =>
                    err instanceof Error &&
                    !(err instanceof AggregateError) &&
                    err.message === 'single-iso-err',
            );
            equal(sIso.getState('good'), 'executed');

            // 2. rollback 首节点直接失败（newlyExecuted.size === 0）
            const sRbEmpty = new TaskScheduler();
            sRbEmpty.add('rootFail', {
                execute() {
                    throw new Error('first-step-fail');
                },
            });
            await rejects(
                () => sRbEmpty.up('rootFail', { onError: 'rollback' }),
                /first-step-fail/,
            );
            equal(sRbEmpty.getState('rootFail'), 'idle');

            // 3. 并发调用下：当本次新执行的父节点已被外部另一路调用构建出 executed 子节点时，rollback 保护拓扑不变量不越权卸载该父节点
            const sConcurrent = new TaskScheduler();
            const failGate = createDeferred<void>();

            sConcurrent
                .add('sharedParent', {
                    execute: () => 'P',
                    revert() {},
                })
                .add('slowFailBranch', {
                    depends: ['sharedParent'],
                    async execute() {
                        await failGate.promise;
                        throw new Error('branch-boom');
                    },
                })
                .add('externalConsumer', {
                    depends: ['sharedParent'],
                    execute: ({ deps }) => `used:${deps.sharedParent}`,
                });

            const rbPromise = sConcurrent.up('slowFailBranch', {
                onError: 'rollback',
            });
            await new Promise((r) => setTimeout(r, 0));
            equal(sConcurrent.getState('sharedParent'), 'executed');

            // 外部另一路逻辑此时消费了 sharedParent 并成功进入 executed
            await sConcurrent.up('externalConsumer');
            equal(sConcurrent.getState('externalConsumer'), 'executed');

            failGate.resolve();
            await rejects(() => rbPromise, /branch-boom/);

            // 因为 externalConsumer 仍处于 executed，sharedParent 被安全保留以满足核心拓扑不变量
            equal(sConcurrent.getState('externalConsumer'), 'executed');
            equal(sConcurrent.getState('sharedParent'), 'executed');
            equal(sConcurrent.getState('slowFailBranch'), 'idle');

            // 4. 计划级链路互斥锁：正向等待上游期间锁定下游节点禁止 remove/down，逆向等待兄弟回退期间锁定父节点禁止重新拉起子分支
            const sPlanLock = new TaskScheduler();
            const upRootGate = createDeferred<string>();
            const downSlowChildGate = createDeferred<void>();

            sPlanLock
                .add('p', { execute: () => upRootGate.promise })
                .add('fastChild', {
                    depends: ['p'],
                    execute: () => 'fast',
                })
                .add('slowChild', {
                    depends: ['p'],
                    execute: () => 'slow',
                    revert: () => downSlowChildGate.promise,
                });

            const pUpPlan = sPlanLock.up('fastChild');
            await new Promise((r) => setTimeout(r, 0));
            // 此时 p 正在 running，fastChild 虽为 idle 但已在正向计划锁中，禁止 remove 或 down
            throws(() => sPlanLock.remove('fastChild'), TaskStateLockError);
            await rejects(
                () => sPlanLock.down('fastChild'),
                TaskStateLockError,
            );
            upRootGate.resolve('P');
            await pUpPlan;
            await sPlanLock.up('slowChild');

            // 启动 down('p')：fastChild 立即完成回退变回 idle，slowChild 卡在 reverting，p 虽仍为 executed 但处于逆向计划锁中
            const pDownPlan = sPlanLock.down('p');
            await new Promise((r) => setTimeout(r, 0));
            equal(sPlanLock.getState('fastChild'), 'idle');
            equal(sPlanLock.getState('p'), 'executed');
            // 此时禁止并发重新拉起依赖 p 的 fastChild，或直接 cascade('p')
            await rejects(() => sPlanLock.up('fastChild'), TaskStateLockError);
            await rejects(() => sPlanLock.cascade('p'), TaskStateLockError);

            downSlowChildGate.resolve();
            await pDownPlan;
            equal(sPlanLock.getState('p'), 'idle');

            // 5. cascade 配合 onError: 'rollback'：对已就绪根节点广播下游失败时，仅回滚本次新级联完成的下游节点，保留已就绪根节点
            const sCascadeRb = new TaskScheduler();
            const cascadeReverted: string[] = [];
            sCascadeRb
                .add('rootReady', {
                    execute: () => 'R',
                    revert: () => {
                        cascadeReverted.push('rootReady');
                    },
                })
                .add('childOk', {
                    depends: ['rootReady'],
                    execute: () => 'COK',
                    revert: () => {
                        cascadeReverted.push('childOk');
                    },
                })
                .add('grandChildFail', {
                    depends: ['childOk'],
                    execute() {
                        throw new Error('cascade-grandchild-fail');
                    },
                });

            await sCascadeRb.up('rootReady');
            await rejects(
                () =>
                    sCascadeRb.cascade('rootReady', { onError: 'rollback' }),
                /cascade-grandchild-fail/,
            );
            equal(sCascadeRb.getState('rootReady'), 'executed');
            equal(sCascadeRb.getState('childOk'), 'idle');
            equal(sCascadeRb.getState('grandChildFail'), 'idle');
            deepEqual(cascadeReverted, ['childOk']);
        });
    });
});
