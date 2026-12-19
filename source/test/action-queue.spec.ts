'use strict';

import {
    strictEqual as equal,
    deepStrictEqual as deepEqual,
    ok,
    rejects,
    throws,
} from 'assert';

import {
    ActionQueue,
    ActionCommand,
    ActionQueueSnapshot,
    CompositeCommand,
} from '../index';

describe('ActionQueue v2.0', function () {
    describe('1. 基础双栈生命周期与返回值透传', function () {
        it('空栈 undo/redo 返回 false；多步执行、撤销、重做及分叉时间线清空 redoStack', async function () {
            const log: string[] = [];
            let state: string[] = [];

            const makeAppendCmd = (
                char: string,
            ): ActionCommand<void, number> => ({
                label: `append:${char}`,
                execute() {
                    state.push(char);
                    log.push(`+${char}`);
                    return state.length;
                },
                undo() {
                    const popped = state.pop();
                    log.push(`-${popped}`);
                },
            });

            const queue = new ActionQueue();
            equal(queue.canUndo, false);
            equal(queue.canRedo, false);
            equal(await queue.undo(), false);
            equal(await queue.redo(), false);

            // 连续执行 3 步并验证返回值透传
            equal(await queue.execute(makeAppendCmd('a')), 1);
            equal(await queue.execute(makeAppendCmd('b')), 2);
            equal(await queue.execute(makeAppendCmd('c')), 3);
            deepEqual(state, ['a', 'b', 'c']);
            equal(queue.undoCount, 3);
            equal(queue.redoCount, 0);

            // 连续撤销 2 步
            equal(await queue.undo(), true);
            equal(await queue.undo(), true);
            deepEqual(state, ['a']);
            equal(queue.undoCount, 1);
            equal(queue.redoCount, 2);
            equal(queue.undoLabel, 'append:a');
            equal(queue.redoLabel, 'append:b');

            // 重做 1 步
            equal(await queue.redo(), true);
            deepEqual(state, ['a', 'b']);
            equal(queue.undoCount, 2);
            equal(queue.redoCount, 1);
            equal(queue.redoLabel, 'append:c');

            // 分叉时间线：执行新命令 'd' 必须立即清空 redoStack 中的 'c'
            equal(await queue.execute(makeAppendCmd('d')), 3);
            deepEqual(state, ['a', 'b', 'd']);
            equal(queue.canRedo, false);
            equal(queue.redoCount, 0);
            equal(await queue.redo(), false);

            // 全部撤销直至栈空
            equal(await queue.undo(), true);
            equal(await queue.undo(), true);
            equal(await queue.undo(), true);
            equal(await queue.undo(), false);
            deepEqual(state, []);
            deepEqual(log, [
                '+a',
                '+b',
                '+c',
                '-c',
                '-b',
                '+b',
                '+d',
                '-d',
                '-b',
                '-a',
            ]);
        });

        it('支持直接构造并执行 CompositeCommand（正序 execute，逆序 undo）', async function () {
            const trace: string[] = [];
            const cmd1: ActionCommand = {
                execute: () => {
                    trace.push('1');
                },
                undo: () => {
                    trace.push('~1');
                },
            };
            const cmd2: ActionCommand = {
                execute: () => {
                    trace.push('2');
                },
                undo: () => {
                    trace.push('~2');
                },
            };

            const composite = new CompositeCommand([cmd1, cmd2], '复合操作');
            const queue = new ActionQueue();
            await queue.execute(composite);
            equal(queue.undoLabel, '复合操作');
            deepEqual(trace, ['1', '2']);

            await queue.undo();
            deepEqual(trace, ['1', '2', '~2', '~1']);

            await queue.redo();
            deepEqual(trace, ['1', '2', '~2', '~1', '1', '2']);
        });
    });

    describe('2. 上下文强类型注入', function () {
        it('无参构造与强类型上下文构造均正常工作，编译期拦截缺失 context', async function () {
            interface EditorDoc {
                text: string;
                version: number;
            }

            if (false as boolean) {
                // @ts-expect-error 非 void 上下文必须传入包含 context 的配置对象
                new ActionQueue<EditorDoc>();
                // @ts-expect-error context 字段不可省略
                new ActionQueue<EditorDoc>({ maxHistory: 10 });
            }

            const doc: EditorDoc = { text: 'hello', version: 0 };
            const queue = new ActionQueue<EditorDoc>({ context: doc });
            equal(queue.context, doc);

            class ReplaceTextCommand
                implements ActionCommand<EditorDoc, string>
            {
                readonly label = 'replace-text';
                private prevText = '';

                constructor(private readonly nextText: string) {}

                execute(ctx: EditorDoc): string {
                    this.prevText = ctx.text;
                    ctx.text = this.nextText;
                    ctx.version++;
                    return ctx.text;
                }

                undo(ctx: EditorDoc): void {
                    ctx.text = this.prevText;
                    ctx.version--;
                }
            }

            const updated = await queue.execute(
                new ReplaceTextCommand('world'),
            );
            equal(updated, 'world');
            deepEqual(doc, { text: 'world', version: 1 });

            await queue.undo();
            deepEqual(doc, { text: 'hello', version: 0 });

            await queue.redo();
            deepEqual(doc, { text: 'world', version: 1 });
        });
    });

    describe('3. maxHistory 容量裁剪与参数校验', function () {
        it('maxHistory: 3 压入 5 步后仅保留最近 3 步可撤销', async function () {
            let value = 0;
            const queue = new ActionQueue({ maxHistory: 3 });
            equal(queue.maxHistory, 3);

            for (let i = 1; i <= 5; i++) {
                const prev = value;
                const next = i;
                await queue.execute({
                    label: `set:${next}`,
                    execute() {
                        value = next;
                    },
                    undo() {
                        value = prev;
                    },
                });
            }

            equal(value, 5);
            equal(queue.undoCount, 3);

            // 最多只能退回 3 步（5 -> 4 -> 3 -> 2），最早的 0->1 和 1->2 已被淘汰
            equal(await queue.undo(), true);
            equal(value, 4);
            equal(await queue.undo(), true);
            equal(value, 3);
            equal(await queue.undo(), true);
            equal(value, 2);
            equal(await queue.undo(), false);
            equal(value, 2);
        });

        it('maxHistory: 0 时动作正常执行并返回结果，但不记录历史', async function () {
            let count = 0;
            const queue = new ActionQueue({ maxHistory: 0 });
            equal(queue.maxHistory, 0);

            const res = await queue.execute({
                execute() {
                    count += 10;
                    return count;
                },
                undo() {
                    count -= 10;
                },
            });

            equal(res, 10);
            equal(count, 10);
            equal(queue.canUndo, false);
            equal(queue.undoCount, 0);
            equal(await queue.undo(), false);
        });

        it('传入负数、小数、NaN 或 -Infinity 时抛出 RangeError', function () {
            throws(() => new ActionQueue({ maxHistory: -1 }), RangeError);
            throws(() => new ActionQueue({ maxHistory: 2.5 }), RangeError);
            throws(() => new ActionQueue({ maxHistory: NaN }), RangeError);
            throws(
                () => new ActionQueue({ maxHistory: -Infinity }),
                RangeError,
            );
        });
    });

    describe('4. merge 微操作原地合并（Coalescing）', function () {
        it('滑块连续微调 0 -> 1 -> 2 -> 3 原地合并为 1 步，异构动作不合并', async function () {
            interface CanvasState {
                opacity: number;
                title: string;
            }

            class SetOpacityCommand implements ActionCommand<CanvasState> {
                readonly label: string;
                private prevOpacity: number = 0;

                constructor(
                    readonly layerId: string,
                    public targetOpacity: number,
                ) {
                    this.label = `opacity:${targetOpacity}`;
                }

                execute(ctx: CanvasState): void {
                    this.prevOpacity = ctx.opacity;
                    ctx.opacity = this.targetOpacity;
                }

                undo(ctx: CanvasState): void {
                    ctx.opacity = this.prevOpacity;
                }

                merge(next: ActionCommand<CanvasState, any>): boolean {
                    if (
                        next instanceof SetOpacityCommand &&
                        next.layerId === this.layerId
                    ) {
                        this.targetOpacity = next.targetOpacity;
                        (this as { label: string }).label =
                            `opacity:${this.targetOpacity}`;
                        return true;
                    }
                    return false;
                }
            }

            const state: CanvasState = { opacity: 0, title: 'init' };
            const queue = new ActionQueue<CanvasState>({ context: state });

            // 连续拖动滑块 1 -> 2 -> 3
            await queue.execute(new SetOpacityCommand('layer-1', 1));
            await queue.execute(new SetOpacityCommand('layer-1', 2));
            await queue.execute(new SetOpacityCommand('layer-1', 3));

            equal(state.opacity, 3);
            equal(queue.undoCount, 1);
            equal(queue.undoLabel, 'opacity:3');

            // 接一个异构动作修改标题
            await queue.execute({
                label: 'rename',
                execute(ctx) {
                    ctx.title = 'updated';
                },
                undo(ctx) {
                    ctx.title = 'init';
                },
            });

            equal(queue.undoCount, 2);

            // 第一次 undo 撤销标题修改
            await queue.undo();
            deepEqual(state, { opacity: 3, title: 'init' });

            // 第二次 undo 直接将滑块从 3 还原至最初的 0，且 redo 时直接回到 3
            await queue.undo();
            deepEqual(state, { opacity: 0, title: 'init' });

            await queue.redo();
            deepEqual(state, { opacity: 3, title: 'init' });
        });
    });

    describe('5. 作用域事务 transaction 正常提交与空事务隔离', function () {
        it('事务内多步子动作即时生效，提交为单步复合历史（逆序 undo / 正序 redo），空事务零污染', async function () {
            const state: string[] = [];
            const events: string[] = [];
            const queue = new ActionQueue();

            const step = (id: string): ActionCommand => ({
                execute() {
                    state.push(id);
                    events.push(`exec:${id}`);
                },
                undo() {
                    state.pop();
                    events.push(`undo:${id}`);
                },
            });

            const txResult = await queue.transaction(
                async (tx) => {
                    await tx.execute(step('1'));
                    // 事务内部子命令即时生效
                    deepEqual(state, ['1']);
                    await tx.execute(step('2'));
                    await tx.execute(step('3'));
                    return 'tx-ok';
                },
                { label: '初始化三步' },
            );

            equal(txResult, 'tx-ok');
            equal(queue.undoCount, 1);
            equal(queue.undoLabel, '初始化三步');

            // 先撤销到 redoStack，测试空事务不会清空既有 redoStack
            await queue.undo();
            deepEqual(state, []);
            deepEqual(events, [
                'exec:1',
                'exec:2',
                'exec:3',
                'undo:3',
                'undo:2',
                'undo:1',
            ]);
            equal(queue.canRedo, true);
            equal(queue.redoLabel, '初始化三步');

            // 执行空事务：不压入空节点，也不清空原有 redoStack
            await queue.transaction(async () => {
                return 'noop';
            });
            equal(queue.undoCount, 0);
            equal(queue.redoCount, 1);

            // 重做该复合事务：严格按正序 1 -> 2 -> 3 重新执行
            await queue.redo();
            deepEqual(state, ['1', '2', '3']);
            deepEqual(events.slice(-3), ['exec:1', 'exec:2', 'exec:3']);
        });
    });

    describe('6. 嵌套事务与异常自动补偿回滚', function () {
        it('顶层 transaction 中途抛错时，自动按逆序回滚已执行步骤，且保留原有 undoStack / redoStack', async function () {
            const log: string[] = [];
            let balance = 100;
            const queue = new ActionQueue();

            // 预置 1 条已撤销和 1 条待撤销历史
            await queue.execute({
                label: 'init-bonus',
                execute() {
                    balance += 50;
                },
                undo() {
                    balance -= 50;
                },
            });
            await queue.execute({
                label: 'temp-step',
                execute() {
                    balance += 10;
                },
                undo() {
                    balance -= 10;
                },
            });
            await queue.undo(); // balance === 150, undoCount === 1, redoCount === 1

            await rejects(
                () =>
                    queue.transaction(async (tx) => {
                        await tx.execute({
                            execute() {
                                balance -= 30;
                                log.push('exec:step1');
                            },
                            undo() {
                                balance += 30;
                                log.push('undo:step1');
                            },
                        });
                        await tx.execute({
                            execute() {
                                balance -= 20;
                                log.push('exec:step2');
                            },
                            undo() {
                                balance += 20;
                                log.push('undo:step2');
                            },
                        });
                        await tx.execute({
                            execute() {
                                log.push('exec:step3-fail');
                                throw new Error('insufficient-quota');
                            },
                            undo() {
                                log.push('undo:step3-SHOULD-NOT-RUN');
                            },
                        });
                    }),
                /insufficient-quota/,
            );

            // 前两步已逆序回滚，状态与主栈完全恢复至事务前快照
            equal(balance, 150);
            deepEqual(log, [
                'exec:step1',
                'exec:step2',
                'exec:step3-fail',
                'undo:step2',
                'undo:step1',
            ]);
            equal(queue.undoCount, 1);
            equal(queue.redoCount, 1);
            equal(queue.undoLabel, 'init-bonus');
            equal(queue.redoLabel, 'temp-step');
        });

        it('嵌套子事务 tx.transaction 抛错被父事务捕获时仅回滚子事务，父事务其余步骤正常提交', async function () {
            const items: string[] = [];
            const queue = new ActionQueue();

            const addItem = (val: string): ActionCommand => ({
                execute() {
                    items.push(val);
                },
                undo() {
                    const idx = items.lastIndexOf(val);
                    if (idx >= 0) {
                        items.splice(idx, 1);
                    }
                },
            });

            await queue.transaction(
                async (tx) => {
                    await tx.execute(addItem('parent-1'));

                    // 失败的子事务：被捕获后仅回滚 sub-fail-1
                    try {
                        await tx.transaction(async (sub) => {
                            await sub.execute(addItem('sub-fail-1'));
                            throw new Error('sub-aborted');
                        });
                    } catch {
                        // 父事务走降级分支
                    }

                    // 成功的子事务：汇入父事务
                    await tx.transaction(
                        async (sub) => {
                            await sub.execute(addItem('sub-ok-1'));
                            await sub.execute(addItem('sub-ok-2'));
                        },
                        { label: 'sub-ok' },
                    );

                    await tx.execute(addItem('parent-2'));
                },
                { label: 'parent-tx' },
            );

            deepEqual(items, ['parent-1', 'sub-ok-1', 'sub-ok-2', 'parent-2']);
            equal(queue.undoCount, 1);
            equal(queue.undoLabel, 'parent-tx');

            await queue.undo();
            deepEqual(items, []);

            await queue.redo();
            deepEqual(items, ['parent-1', 'sub-ok-1', 'sub-ok-2', 'parent-2']);
        });

        it('事务失败且回滚过程也抛错时尽力回滚所有前序步骤，并抛 AggregateError（errors[0] 为原始错误）', async function () {
            const originalErr = new Error('tx-main-error');
            const rollbackErr2 = new Error('rollback-step2-error');
            let step1RolledBack = false;

            const queue = new ActionQueue();

            await rejects(
                () =>
                    queue.transaction(async (tx) => {
                        await tx.execute({
                            execute() {},
                            undo() {
                                step1RolledBack = true;
                            },
                        });
                        await tx.execute({
                            execute() {},
                            undo() {
                                throw rollbackErr2;
                            },
                        });
                        throw originalErr;
                    }),
                (err: unknown) => {
                    ok(err instanceof AggregateError);
                    equal(err.errors.length, 2);
                    equal(err.errors[0], originalErr);
                    equal(err.errors[1], rollbackErr2);
                    return true;
                },
            );

            // 即便 step2 回滚报错，更早的 step1 依然完成了尽力回滚
            equal(step1RolledBack, true);
        });
    });

    describe('7. 手动嵌套批处理 beginBatch / commitBatch / abortBatch', function () {
        it('支持跨步嵌套批处理、中途内层 abortBatch 回滚，以及未激活时调 commit/abort 抛错', async function () {
            const canvas: string[] = [];
            const queue = new ActionQueue();

            await rejects(() => queue.commitBatch(), /no active batch/i);
            await rejects(() => queue.abortBatch(), /no active batch/i);

            const draw = (shape: string): ActionCommand => ({
                execute() {
                    canvas.push(shape);
                },
                undo() {
                    canvas.pop();
                },
            });

            await queue.beginBatch({ label: '画布拖拽组' });
            equal(queue.isBatching, true);
            await queue.execute(draw('rect'));

            // 开启内层批次并中途取消（模拟拖拽按 Esc 取消子操作）
            await queue.beginBatch({ label: '临时辅助线' });
            await queue.execute(draw('guide-1'));
            await queue.execute(draw('guide-2'));
            deepEqual(canvas, ['rect', 'guide-1', 'guide-2']);

            await queue.abortBatch();
            // 内层辅助线已被逆序撤销，外层仍在批处理中
            deepEqual(canvas, ['rect']);
            equal(queue.isBatching, true);

            await queue.execute(draw('circle'));
            await queue.commitBatch();

            equal(queue.isBatching, false);
            equal(queue.undoCount, 1);
            equal(queue.undoLabel, '画布拖拽组');
            deepEqual(canvas, ['rect', 'circle']);

            await queue.undo();
            deepEqual(canvas, []);
        });

        it('未调用 commitBatch 时直接调用 undo()，自动先逐层封包提交再执行撤销；clear() 直接重置批次且不触发 undo', async function () {
            const log: string[] = [];
            const queue = new ActionQueue();

            await queue.beginBatch({ label: 'outer' });
            await queue.execute({
                execute: () => {
                    log.push('+1');
                },
                undo: () => {
                    log.push('-1');
                },
            });
            await queue.beginBatch({ label: 'inner' });
            await queue.execute({
                execute: () => {
                    log.push('+2');
                },
                undo: () => {
                    log.push('-2');
                },
            });

            // 未手动 commitBatch 直接触发 undo
            equal(await queue.undo(), true);
            equal(queue.isBatching, false);
            equal(queue.undoCount, 0);
            equal(queue.redoCount, 1);
            equal(queue.redoLabel, 'outer');
            deepEqual(log, ['+1', '+2', '-2', '-1']);

            // 测试批处理期间 clear()：直接丢弃缓冲且不调用 undo
            await queue.beginBatch();
            await queue.execute({
                execute: () => {
                    log.push('+3');
                },
                undo: () => {
                    log.push('-3-SHOULD-NOT-RUN');
                },
            });
            await queue.clear();
            equal(queue.isBatching, false);
            equal(queue.undoCount, 0);
            equal(queue.redoCount, 0);
            deepEqual(log, ['+1', '+2', '-2', '-1', '+3']);
        });
    });

    describe('8. FIFO 异步串行安全', function () {
        it('并发连发 [execute(A), execute(B), undo(), redo()] 严格按 FIFO 串行执行，且事务期间隔离外部并发 execute', async function () {
            const timeline: string[] = [];
            const values: string[] = [];
            const queue = new ActionQueue();

            const asyncCmd = (
                name: string,
                delayMs: number,
            ): ActionCommand<void, string> => ({
                label: name,
                async execute() {
                    timeline.push(`${name}:exec:start`);
                    await new Promise((r) => setTimeout(r, delayMs));
                    values.push(name);
                    timeline.push(`${name}:exec:end`);
                    return name;
                },
                async undo() {
                    timeline.push(`${name}:undo:start`);
                    await new Promise((r) => setTimeout(r, delayMs));
                    values.pop();
                    timeline.push(`${name}:undo:end`);
                },
            });

            // 不逐个 await，同步连发 4 个操作
            const [resA, resB, undone, redone] = await Promise.all([
                queue.execute(asyncCmd('A', 20)),
                queue.execute(asyncCmd('B', 10)),
                queue.undo(),
                queue.redo(),
            ]);

            equal(resA, 'A');
            equal(resB, 'B');
            equal(undone, true);
            equal(redone, true);
            deepEqual(values, ['A', 'B']);
            deepEqual(timeline, [
                'A:exec:start',
                'A:exec:end',
                'B:exec:start',
                'B:exec:end',
                'B:undo:start',
                'B:undo:end',
                'B:exec:start',
                'B:exec:end',
            ]);

            // 验证事务异步等待期间，外部并发调用 queue.execute(C) 严格排在事务提交之后
            const txTimeline: string[] = [];
            const txPromise = queue.transaction(
                async (tx) => {
                    txTimeline.push('tx:start');
                    await tx.execute({
                        execute: async () => {
                            await new Promise((r) => setTimeout(r, 15));
                            txTimeline.push('tx:step1');
                        },
                        undo() {},
                    });
                    await new Promise((r) => setTimeout(r, 15));
                    await tx.execute({
                        execute: () => {
                            txTimeline.push('tx:step2');
                        },
                        undo() {},
                    });
                    txTimeline.push('tx:end');
                },
                { label: 'tx' },
            );

            // 事务尚在进行中时，外部并发发起 execute(C)
            const extPromise = queue.execute({
                label: 'C',
                execute() {
                    txTimeline.push('external:C');
                },
                undo() {},
            });

            await Promise.all([txPromise, extPromise]);
            deepEqual(txTimeline, [
                'tx:start',
                'tx:step1',
                'tx:step2',
                'tx:end',
                'external:C',
            ]);
            equal(queue.undoLabel, 'C');
        });
    });

    describe('9. 单步执行 / 撤销 / 重做抛错不丢栈保护', function () {
        it('execute 抛错不清空 redoStack；undo / redo 抛错时命令保留原栈顶可重试', async function () {
            let allowUndo = false;
            let allowRedo = false;
            let count = 0;

            const queue = new ActionQueue();

            await queue.execute({
                label: 'step-1',
                execute() {
                    if (!allowRedo && count === 0 && queue.canRedo) {
                        throw new Error('redo-blocked');
                    }
                    count++;
                },
                undo() {
                    if (!allowUndo) {
                        throw new Error('undo-blocked');
                    }
                    count--;
                },
            });
            equal(count, 1);

            // 1. undo 抛错时，命令仍留在 undoStack 栈顶
            await rejects(() => queue.undo(), /undo-blocked/);
            equal(queue.undoCount, 1);
            equal(queue.redoCount, 0);

            // 修复后重试 undo 成功进入 redoStack
            allowUndo = true;
            equal(await queue.undo(), true);
            equal(count, 0);
            equal(queue.undoCount, 0);
            equal(queue.redoCount, 1);

            // 2. 新命令 execute 抛错时，绝不能清空已有的 redoStack
            await rejects(
                () =>
                    queue.execute({
                        execute() {
                            throw new Error('forward-fail');
                        },
                        undo() {},
                    }),
                /forward-fail/,
            );
            equal(queue.redoCount, 1);
            equal(queue.redoLabel, 'step-1');

            // 3. redo 抛错时，命令仍留在 redoStack 栈顶可重试
            await rejects(() => queue.redo(), /redo-blocked/);
            equal(queue.redoCount, 1);
            equal(queue.undoCount, 0);

            allowRedo = true;
            equal(await queue.redo(), true);
            equal(count, 1);
            equal(queue.undoCount, 1);
            equal(queue.redoCount, 0);
        });
    });

    describe('10. 状态快照 getSnapshot() 与 subscribe 订阅机制', function () {
        it('状态未变时 getSnapshot 引用稳定；栈与批处理状态变化时精确推送不可变快照并支持退订', async function () {
            const queue = new ActionQueue();
            const snapshots: ActionQueueSnapshot[] = [];

            // 未变更时连续读取快照保持严格同一引用（兼容 React useSyncExternalStore）
            const initialSnap = queue.getSnapshot();
            equal(queue.getSnapshot(), initialSnap);
            ok(Object.isFrozen(initialSnap));
            deepEqual(initialSnap, {
                canUndo: false,
                canRedo: false,
                undoCount: 0,
                redoCount: 0,
                undoLabel: undefined,
                redoLabel: undefined,
                isBatching: false,
            });

            const unsubscribe = queue.subscribe((snap) => {
                snapshots.push(snap);
            });

            await queue.execute({
                label: '动作A',
                execute() {},
                undo() {},
            });

            await queue.beginBatch({ label: '批次B' });
            await queue.execute({
                label: '子动作B1',
                execute() {},
                undo() {},
            });
            await queue.commitBatch();

            await queue.undo();

            deepEqual(snapshots, [
                {
                    canUndo: true,
                    canRedo: false,
                    undoCount: 1,
                    redoCount: 0,
                    undoLabel: '动作A',
                    redoLabel: undefined,
                    isBatching: false,
                },
                {
                    canUndo: true,
                    canRedo: false,
                    undoCount: 1,
                    redoCount: 0,
                    undoLabel: '动作A',
                    redoLabel: undefined,
                    isBatching: true,
                },
                {
                    canUndo: true,
                    canRedo: false,
                    undoCount: 2,
                    redoCount: 0,
                    undoLabel: '批次B',
                    redoLabel: undefined,
                    isBatching: false,
                },
                {
                    canUndo: true,
                    canRedo: true,
                    undoCount: 1,
                    redoCount: 1,
                    undoLabel: '动作A',
                    redoLabel: '批次B',
                    isBatching: false,
                },
            ]);

            // 退订后后续操作不再触发该回调
            unsubscribe();
            const countBeforeClear = snapshots.length;
            await queue.clear();
            equal(snapshots.length, countBeforeClear);
            equal(queue.canUndo, false);
            equal(queue.canRedo, false);
        });
    });

    describe('11. 补充边界与组合能力全覆盖', function () {
        it('支持手动批处理内嵌 transaction、单命令无 label 解包保留 merge、事务内 merge 与已关闭 tx 防护', async function () {
            let val = 0;
            const queue = new ActionQueue({ maxHistory: 2 });

            class AddCmd implements ActionCommand {
                constructor(public delta: number) {}
                execute() {
                    val += this.delta;
                }
                undo() {
                    val -= this.delta;
                }
                merge(next: ActionCommand): boolean {
                    if (next instanceof AddCmd) {
                        this.delta += next.delta;
                        return true;
                    }
                    return false;
                }
            }

            // 1. 单命令无 label 事务直接压入原命令，保留后续顶层 merge 能力；且事务内部支持 merge
            let leakedTx!: Parameters<
                Parameters<typeof queue.transaction>[0]
            >[0];
            await queue.transaction(async (tx) => {
                leakedTx = tx;
                await tx.execute(new AddCmd(1));
                await tx.execute(new AddCmd(2)); // 事务内合并为 delta=3
            });
            equal(val, 3);
            equal(queue.undoCount, 1);

            // 顶层后续同类型命令可继续合并到刚解包入栈的 AddCmd 上
            await queue.execute(new AddCmd(4)); // 合并为 delta=7
            equal(val, 7);
            equal(queue.undoCount, 1);

            // 已完成的事务句柄禁止继续调用 execute 或 transaction
            await rejects(
                () => leakedTx.execute(new AddCmd(1)),
                /completed transaction/i,
            );
            await rejects(
                () => leakedTx.transaction(async () => {}),
                /completed transaction/i,
            );

            // 2. 手动 beginBatch 期间嵌套调用 queue.transaction，以及事务/批处理触发 maxHistory 淘汰
            await queue.beginBatch({ label: 'batch-with-tx' });
            await queue.transaction(
                async (tx) => {
                    await tx.execute({
                        execute: () => {
                            val += 10;
                        },
                        undo: () => {
                            val -= 10;
                        },
                    });
                },
                { label: 'inner-tx' },
            );
            // 空子批处理提交不产生空节点
            await queue.beginBatch();
            await queue.commitBatch();
            await queue.commitBatch(); // undoCount 变为 2

            // 再执行两个带标签事务与批处理，验证 maxHistory: 2 自动淘汰最旧记录
            await queue.transaction(
                async (tx) => {
                    await tx.execute({
                        execute: () => {
                            val += 100;
                        },
                        undo: () => {
                            val -= 100;
                        },
                    });
                },
                { label: 'tx-overflow' },
            );
            equal(queue.undoCount, 2);

            await queue.beginBatch({ label: 'batch-overflow' });
            await queue.execute({
                execute: () => {
                    val += 1000;
                },
                undo: () => {
                    val -= 1000;
                },
            });
            await queue.commitBatch();
            equal(queue.undoCount, 2);
            equal(queue.undoLabel, 'batch-overflow');

            // maxHistory: 0 下执行事务与批处理
            const zeroQueue = new ActionQueue({ maxHistory: 0 });
            await zeroQueue.transaction(async (tx) => {
                await tx.execute({ execute() {}, undo() {} });
            });
            await zeroQueue.beginBatch();
            await zeroQueue.execute({ execute() {}, undo() {} });
            await zeroQueue.commitBatch();
            equal(zeroQueue.undoCount, 0);
        });

        it('覆盖顶层 abortBatch 错误聚合、未提交批处理下 undo/redo 异常与空栈分支、以及 clear 幂等分支', async function () {
            const queue = new ActionQueue();
            let notifyCount = 0;
            queue.subscribe(() => {
                notifyCount++;
            });

            // 1. 空队列调用 clear() 不产生多余通知
            await queue.clear();
            equal(notifyCount, 0);

            // 仅存在空批处理时 clear() 触发重置通知
            await queue.beginBatch();
            const beforeClear = notifyCount;
            await queue.clear();
            equal(notifyCount, beforeClear + 1);

            // 2. 顶层 abortBatch 单错误与多错误 AggregateError
            await queue.beginBatch();
            await queue.execute({
                execute() {},
                undo() {
                    throw new Error('abort-err-1');
                },
            });
            await rejects(() => queue.abortBatch(), /abort-err-1/);
            equal(queue.isBatching, false);

            await queue.beginBatch();
            await queue.execute({
                execute() {},
                undo() {
                    throw new Error('abort-multi-1');
                },
            });
            await queue.execute({
                execute() {},
                undo() {
                    throw new Error('abort-multi-2');
                },
            });
            await rejects(
                () => queue.abortBatch(),
                (err: unknown) =>
                    err instanceof AggregateError && err.errors.length === 2,
            );

            // 3. 空批处理未关闭时调用 undo() / redo() 自动封包返回 false 并更新通知
            await queue.beginBatch();
            equal(await queue.undo(), false);
            equal(queue.isBatching, false);

            await queue.beginBatch();
            equal(await queue.redo(), false);
            equal(queue.isBatching, false);

            // 4. 批处理未关闭时调用 undo() 但命令 undo 抛错
            let allowUndo = false;
            let allowRedo = false;
            await queue.beginBatch();
            await queue.execute({
                execute() {
                    if (!allowRedo && queue.canRedo) {
                        throw new Error('redo-after-batch-err');
                    }
                },
                undo() {
                    if (!allowUndo) {
                        throw new Error('undo-after-batch-err');
                    }
                },
            });
            await rejects(() => queue.undo(), /undo-after-batch-err/);
            equal(queue.isBatching, false);
            equal(queue.undoCount, 1);

            allowUndo = true;
            equal(await queue.undo(), true);
            equal(queue.redoCount, 1);

            // 5. 空批处理未关闭时调用 redo() 但命令 execute 抛错
            await queue.beginBatch();
            await rejects(() => queue.redo(), /redo-after-batch-err/);
            equal(queue.isBatching, false);
            equal(queue.redoCount, 1);

            // 仅 redoStack 非空时 clear() 正常清空并通知
            await queue.clear();
            equal(queue.redoCount, 0);

            // 6. 已成功提交的嵌套子事务在父事务后续步骤抛错时，随父事务一并按严格逆序回滚；以及监听器回调内自退订安全
            const rollbackTrace: string[] = [];
            await rejects(
                () =>
                    queue.transaction(async (tx) => {
                        await tx.execute({
                            execute: () => {
                                rollbackTrace.push('+p1');
                            },
                            undo: () => {
                                rollbackTrace.push('-p1');
                            },
                        });
                        await tx.transaction(
                            async (sub) => {
                                await sub.execute({
                                    execute: () => {
                                        rollbackTrace.push('+sub1');
                                    },
                                    undo: () => {
                                        rollbackTrace.push('-sub1');
                                    },
                                });
                                await sub.execute({
                                    execute: () => {
                                        rollbackTrace.push('+sub2');
                                    },
                                    undo: () => {
                                        rollbackTrace.push('-sub2');
                                    },
                                });
                            },
                            { label: 'committed-sub' },
                        );
                        throw new Error('parent-failed-after-sub');
                    }),
                /parent-failed-after-sub/,
            );
            deepEqual(rollbackTrace, [
                '+p1',
                '+sub1',
                '+sub2',
                '-sub2',
                '-sub1',
                '-p1',
            ]);

            let secondSubscriberNotified = false;
            const unsubSelf = queue.subscribe(() => {
                unsubSelf();
            });
            const unsubSecond = queue.subscribe(() => {
                secondSubscriberNotified = true;
            });
            await queue.execute({ execute() {}, undo() {} });
            equal(secondSubscriberNotified, true);
            unsubSecond();
        });
    });
});
