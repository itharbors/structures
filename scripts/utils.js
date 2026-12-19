'use strict';

const { spawn } = require('child_process');

exports.spawnAsync = function (...cmd) {
    return new Promise((resolve, reject) => {
        const child = spawn('npx', [...cmd], {
            stdio: [0, 1, 2],
        });
        child.on('exit', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(
                    new Error(
                        `Command "npx ${cmd.join(' ')}" exited with code ${code}`,
                    ),
                );
            }
        });
    });
};
