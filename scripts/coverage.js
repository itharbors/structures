'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function collectTargetDistFiles(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(process.cwd(), full);
        if (entry.isDirectory()) {
            if (rel === path.join('dist', 'test')) {
                continue;
            }
            collectTargetDistFiles(full, out);
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out.sort();
}

function getLineCol(src, offset) {
    let line = 1;
    let lastNewline = -1;
    for (let i = 0; i < offset && i < src.length; i++) {
        if (src[i] === '\n') {
            line++;
            lastNewline = i;
        }
    }
    return { line, col: offset - lastNewline };
}

function runMochaWithV8Coverage(covDir) {
    return new Promise((resolve, reject) => {
        const child = spawn(
            'npx',
            ['mocha', '--timeout', '10000', './dist/test'],
            {
                stdio: [0, 1, 2],
                env: {
                    ...process.env,
                    NODE_V8_COVERAGE: covDir,
                },
            },
        );
        child.on('exit', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`Mocha exited with code ${code}`));
            }
        });
    });
}

async function main() {
    const covDir = fs.mkdtempSync(path.join(os.tmpdir(), 'structures-v8-cov-'));
    try {
        await runMochaWithV8Coverage(covDir);

        const targetFiles = collectTargetDistFiles(
            path.join(process.cwd(), 'dist'),
        );
        const scriptsByPath = new Map();

        for (const jsonName of fs.readdirSync(covDir)) {
            if (!jsonName.endsWith('.json')) {
                continue;
            }
            const data = JSON.parse(
                fs.readFileSync(path.join(covDir, jsonName), 'utf8'),
            );
            for (const script of data.result || []) {
                if (!script.url || !script.url.startsWith('file://')) {
                    continue;
                }
                const scriptPath = new URL(script.url).pathname;
                scriptsByPath.set(scriptPath, script);
            }
        }

        let totalExecLines = 0;
        let totalCovLines = 0;
        let totalFuncs = 0;
        let totalCovFuncs = 0;
        let totalBranches = 0;
        let totalCovBranches = 0;
        let hasFailure = false;

        console.log(
            '\n┌─────────────────────────────┬────────────────────┬──────────────────┬──────────────────┐',
        );
        console.log(
            '│ Module                      │ Lines              │ Functions        │ Branches         │',
        );
        console.log(
            '├─────────────────────────────┼────────────────────┼──────────────────┼──────────────────┤',
        );

        const details = [];

        for (const filePath of targetFiles) {
            const rel = path.relative(process.cwd(), filePath);
            const src = fs.readFileSync(filePath, 'utf8');
            const lines = src.split('\n');
            const script = scriptsByPath.get(filePath);

            const byteCovered = new Int32Array(src.length).fill(0);
            let fileFuncs = 0;
            let fileCovFuncs = 0;
            let fileBranches = 0;
            let fileCovBranches = 0;
            const uncovDetails = [];

            if (script) {
                const allRanges = [];
                for (const fn of script.functions || []) {
                    const isTopLevel =
                        fn.functionName === '' &&
                        fn.ranges[0]?.startOffset === 0;
                    if (!isTopLevel) {
                        fileFuncs++;
                        if (fn.ranges[0]?.count > 0) {
                            fileCovFuncs++;
                        } else {
                            const pos = getLineCol(src, fn.ranges[0].startOffset);
                            uncovDetails.push(
                                `Uncovered function ${fn.functionName || '<anon>'} at L${pos.line}:${pos.col}`,
                            );
                        }
                    }
                    for (let i = 0; i < fn.ranges.length; i++) {
                        const r = fn.ranges[i];
                        allRanges.push(r);
                        if (i > 0) {
                            fileBranches++;
                            if (r.count > 0) {
                                fileCovBranches++;
                            } else {
                                const pos = getLineCol(src, r.startOffset);
                                uncovDetails.push(
                                    `Uncovered branch at L${pos.line}:${pos.col}`,
                                );
                            }
                        }
                    }
                }

                allRanges.sort(
                    (a, b) =>
                        b.endOffset - b.startOffset - (a.endOffset - a.startOffset),
                );
                for (const r of allRanges) {
                    for (
                        let i = r.startOffset;
                        i < r.endOffset && i < src.length;
                        i++
                    ) {
                        byteCovered[i] = r.count;
                    }
                }
            }

            let fileLines = 0;
            let fileCovLines = 0;
            let offset = 0;
            for (let idx = 0; idx < lines.length; idx++) {
                const lineText = lines[idx];
                const trimmed = lineText.trim();
                const lineStart = offset;
                const lineEnd = offset + lineText.length;
                offset = lineEnd + 1;

                if (
                    !trimmed ||
                    trimmed.startsWith('//') ||
                    trimmed.startsWith('/*') ||
                    trimmed.startsWith('*') ||
                    trimmed === '}' ||
                    trimmed === '};' ||
                    trimmed === '});'
                ) {
                    continue;
                }

                fileLines++;
                let maxCount = 0;
                for (let b = lineStart; b < lineEnd; b++) {
                    if (!/\s/.test(src[b]) && byteCovered[b] > maxCount) {
                        maxCount = byteCovered[b];
                    }
                }
                if (maxCount > 0) {
                    fileCovLines++;
                } else {
                    uncovDetails.push(`Uncovered line L${idx + 1}: ${trimmed}`);
                }
            }

            totalExecLines += fileLines;
            totalCovLines += fileCovLines;
            totalFuncs += fileFuncs;
            totalCovFuncs += fileCovFuncs;
            totalBranches += fileBranches;
            totalCovBranches += fileCovBranches;

            const lineCell = `${totPct(fileCovLines, fileLines)} (${fileCovLines}/${fileLines})`.padEnd(18);
            const funcCell = `${totPct(fileCovFuncs, fileFuncs)} (${fileCovFuncs}/${fileFuncs})`.padEnd(16);
            const branchCell = `${totPct(fileCovBranches, fileBranches)} (${fileCovBranches}/${fileBranches})`.padEnd(16);

            console.log(
                `│ ${rel.padEnd(27)} │ ${lineCell} │ ${funcCell} │ ${branchCell} │`,
            );

            if (
                !script ||
                fileCovLines < fileLines ||
                fileCovFuncs < fileFuncs ||
                fileCovBranches < fileBranches
            ) {
                hasFailure = true;
                details.push({ rel, uncovDetails });
            }
        }

        console.log(
            '├─────────────────────────────┼────────────────────┼──────────────────┼──────────────────┤',
        );
        const sumLine = `${totPct(totalCovLines, totalExecLines)} (${totalCovLines}/${totalExecLines})`.padEnd(18);
        const sumFunc = `${totPct(totalCovFuncs, totalFuncs)} (${totalCovFuncs}/${totalFuncs})`.padEnd(16);
        const sumBranch = `${totPct(totalCovBranches, totalBranches)} (${totalCovBranches}/${totalBranches})`.padEnd(16);
        console.log(
            `│ ${'All Active Core Modules'.padEnd(27)} │ ${sumLine} │ ${sumFunc} │ ${sumBranch} │`,
        );
        console.log(
            '└─────────────────────────────┴────────────────────┴──────────────────┴──────────────────┘\n',
        );

        if (hasFailure) {
            for (const item of details) {
                console.error(`Coverage gaps in ${item.rel}:`);
                for (const msg of item.uncovDetails) {
                    console.error(`  - ${msg}`);
                }
            }
            process.exit(1);
        }
    } finally {
        fs.rmSync(covDir, { recursive: true, force: true });
        fs.rmSync(path.join(process.cwd(), 'dist', 'test'), {
            recursive: true,
            force: true,
        });
    }
}

function totPct(cov, tot) {
    return `${tot ? ((cov / tot) * 100).toFixed(0) : '100'}%`;
}

main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
});
