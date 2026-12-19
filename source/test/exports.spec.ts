'use strict';

import {
    strictEqual as equal,
    deepStrictEqual as deepEqual,
    ok,
} from 'assert';
import * as path from 'path';
import { pathToFileURL } from 'url';

import * as cjsExports from '../index';

const EXPECTED_RUNTIME_EXPORTS = [
    'ActionQueue',
    'CompositeCommand',
    'CyclicDependencyError',
    'Deque',
    'EventAbortError',
    'EventEmitter',
    'EventTimeoutError',
    'ObjectRecycler',
    'Queue',
    'TaskAbortError',
    'TaskManager',
    'TaskNotFoundError',
    'TaskScheduler',
    'TaskStateLockError',
    'TaskTimeoutError',
    'UnmetDependencyError',
] as const;

const SUBPATH_EXPECTATIONS: Record<string, readonly string[]> = {
    queue: ['Deque', 'Queue'],
    'object-recycler': ['ObjectRecycler'],
    event: ['EventAbortError', 'EventEmitter', 'EventTimeoutError'],
    'task-queue': ['TaskAbortError', 'TaskManager', 'TaskTimeoutError'],
    'task-scheduler': [
        'CyclicDependencyError',
        'TaskNotFoundError',
        'TaskScheduler',
        'TaskStateLockError',
        'UnmetDependencyError',
    ],
    'action-queue': ['ActionQueue', 'CompositeCommand'],
};

const dynamicImport = new Function(
    'specifier',
    'return import(specifier);',
) as (specifier: string) => Promise<Record<string, unknown>>;

describe('Public Entry & Subpath Exports (CJS & ESM Parity)', function () {
    it('主入口 CommonJS (dist/index.js) 与 ESM (build/index.mjs) 导出符号完整一致', async function () {
        const cjsKeys = Object.keys(cjsExports).sort();
        deepEqual(cjsKeys, [...EXPECTED_RUNTIME_EXPORTS]);

        for (const key of EXPECTED_RUNTIME_EXPORTS) {
            equal(typeof cjsExports[key], 'function');
        }

        const esmIndexUrl = pathToFileURL(
            path.resolve(__dirname, '../../build/index.mjs'),
        ).href;
        const esmExports = await dynamicImport(esmIndexUrl);
        deepEqual(Object.keys(esmExports).sort(), [...EXPECTED_RUNTIME_EXPORTS]);
    });

    it('六大子路径在 CommonJS (dist/lib/*.js) 与原生 ESM (build/lib/*.mjs) 下均可独立导入且共享基类身份', async function () {
        let esmEventCtor: unknown;
        let esmTaskManagerCtor: unknown;

        for (const [subpath, expectedSymbols] of Object.entries(
            SUBPATH_EXPECTATIONS,
        )) {
            const cjsMod = require(
                path.resolve(__dirname, `../lib/${subpath}.js`),
            ) as Record<string, unknown>;
            deepEqual(Object.keys(cjsMod).sort(), [...expectedSymbols]);

            const esmUrl = pathToFileURL(
                path.resolve(__dirname, `../../build/lib/${subpath}.mjs`),
            ).href;
            const esmMod = await dynamicImport(esmUrl);
            deepEqual(Object.keys(esmMod).sort(), [...expectedSymbols]);

            if (subpath === 'event') {
                esmEventCtor = esmMod.EventEmitter;
            }
            if (subpath === 'task-queue') {
                esmTaskManagerCtor = esmMod.TaskManager;
            }
        }

        // 验证 ESM 子路径代码分割共享：从 ./task-queue 导入的 TaskManager 实例满足 instanceof ./event 的 EventEmitter
        const TmCtor = esmTaskManagerCtor as typeof cjsExports.TaskManager;
        const EeCtor = esmEventCtor as typeof cjsExports.EventEmitter;
        const tm = new TmCtor();
        ok(tm instanceof EeCtor);
    });
});
