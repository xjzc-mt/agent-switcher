'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildSite } = require('./build-site.cjs');

const root = path.resolve(__dirname, '..');
buildSite();

const unitFiles = fs.readdirSync(path.join(root, 'tests'))
  .filter(name => name.endsWith('.test.cjs'))
  .sort()
  .map(name => path.join('tests', name));

const tasks = [
  ['unit', spawn(process.execPath, ['--test', ...unitFiles], { cwd: root, stdio: 'inherit' })],
  ['ui', spawn(require('electron'), ['tests/ui-runner.cjs'], { cwd: root, stdio: 'inherit' })],
];

let failed = false;
Promise.all(tasks.map(([label, child]) => new Promise(resolve => {
  const done = (code, signal) => {
    if (code !== 0 || signal) {
      failed = true;
      console.error(`[verify:release] ${label} failed (${signal || `exit ${code}`})`);
      for (const [, other] of tasks) if (other !== child && other.exitCode === null) other.kill('SIGTERM');
    }
    resolve();
  };
  child.once('error', error => { console.error(`[verify:release] ${label} spawn error:`, error.message); done(1, null); });
  child.once('close', done);
}))).then(() => { if (failed) process.exitCode = 1; });
