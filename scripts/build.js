'use strict';

const fs = require('fs');
const path = require('path');
const { spawnAsync } = require('./utils');

const ENTRY_POINTS = [
    './source/index.ts',
    './source/lib/queue.ts',
    './source/lib/object-recycler.ts',
    './source/lib/event.ts',
    './source/lib/task-queue.ts',
    './source/lib/task-scheduler.ts',
    './source/lib/action-queue.ts',
];

const exec = async function () {
    fs.rmSync(path.resolve(__dirname, '../dist'), {
        recursive: true,
        force: true,
    });
    fs.rmSync(path.resolve(__dirname, '../build'), {
        recursive: true,
        force: true,
    });

    await spawnAsync('tsc', '-p', './tsconfig.build.json');
    await spawnAsync(
        'esbuild',
        ...ENTRY_POINTS,
        '--outdir=./build',
        '--outbase=./source',
        '--bundle',
        '--splitting',
        '--format=esm',
        '--platform=neutral',
        '--out-extension:.js=.mjs',
    );
};

exec().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
});
