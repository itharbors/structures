'use strict';

const fs = require('fs');
const path = require('path');
const { spawnAsync } = require('./utils');

const distTestDir = path.resolve(__dirname, '../dist/test');

async function main() {
    try {
        await spawnAsync('tsc');
        await spawnAsync('mocha', '--timeout', '10000', './dist/test');
    } finally {
        // 确保测试结束后立即清理 dist/test，保证发布态 dist/ 纯净无污染
        fs.rmSync(distTestDir, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
});
