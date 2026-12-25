import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScriptRunner, packageManager, plainOutput, readScripts, scriptKind, serverUrl } from '../src/scripts.ts';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'poney-scripts-'));
const until = async (ok: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('a script that runs until stopped is a server, one that ends by itself a task', () => {
  for (const [name, command] of [['dev', 'vite'], ['start', 'node server.js'], ['serve', 'http-server .'], ['preview', 'vite preview'], ['watch', 'tsc -w'], ['web', 'next dev'], ['api', 'nodemon src/index.ts'], ['app', 'electron .'], ['storybook', 'storybook dev -p 6006'], ['test:watch', 'vitest']]) {
    assert.equal(scriptKind(name, command), 'server', `${name}: ${command}`);
  }
  for (const [name, command] of [['build', 'vite build'], ['test', 'node --test'], ['lint', 'eslint .'], ['typecheck', 'tsc --noEmit'], ['format', 'prettier -w .'], ['gen', 'node scripts/gen.js'], ['build:site', 'astro build']]) {
    assert.equal(scriptKind(name, command), 'task', `${name}: ${command}`);
  }
  assert.equal(scriptKind('build', 'tsc --watch'), 'server'); // (a build that watches never ends)
});

test('the scripts of package.json, run by the project\'s package manager', async () => {
  const dir = await tmp();
  assert.equal(readScripts(dir).found, false);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite', build: 'vite build', odd: 3 } }));
  assert.deepEqual(readScripts(dir), { dir, found: true, manager: 'npm', scripts: [{ name: 'dev', command: 'vite', kind: 'server' }, { name: 'build', command: 'vite build', kind: 'task' }] });
  await fs.writeFile(path.join(dir, 'pnpm-lock.yaml'), '');
  assert.equal(packageManager(dir), 'pnpm');
  await fs.writeFile(path.join(dir, 'package.json'), '{ broken');
  assert.match(readScripts(dir).error ?? '', /illisible/);
});

test('the output without the terminal\'s codes, and the address a server gives', () => {
  assert.equal(plainOutput('\x1b[32m✓ built\x1b[0m in 2s\r\n'), '✓ built in 2s\n');
  assert.equal(plainOutput('50%\r100%\n'), '100%\n');
  assert.equal(serverUrl('  ➜  Local:   http://localhost:5173/\n'), 'http://localhost:5173/');
  assert.equal(serverUrl('listening on http://0.0.0.0:3000.'), 'http://localhost:3000');
  assert.equal(serverUrl('see https://vitejs.dev for docs'), null);
});

test('a task runs to its end; a server runs until stopped, with what it started', { skip: process.platform === 'win32' }, async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: {
    build: 'echo building && exit 3',
    // (a server that starts a child of its own: both stop)
    dev: 'node -e "require(\'child_process\').spawn(process.execPath, [\'-e\', \'setInterval(()=>{},1000); require(\\"fs\\").writeFileSync(\\"child.pid\\", String(process.pid))\'], { stdio: \'inherit\' }); console.log(\'ready on http://localhost:4321\'); setInterval(()=>{},1000)"',
  } }));
  const runner = new ScriptRunner({ stopGrace: 500 });
  const outputs: string[] = [];
  runner.on('output', (_, text) => outputs.push(text));

  const build = runner.run(dir, 'build');
  await until(() => runner.list().find((p) => p.id === build)?.state !== 'running');
  const b = runner.list().find((p) => p.id === build)!;
  assert.equal(b.state, 'failed');
  assert.equal(b.code, 3);
  assert.match(runner.log(build), /building/);

  const dev = runner.run(dir, 'dev');
  assert.equal(runner.run(dir, 'dev'), dev); // (not started twice)
  await until(() => runner.list().find((p) => p.id === dev)?.url !== null);
  assert.equal(runner.list().find((p) => p.id === dev)?.url, 'http://localhost:4321');
  await until(() => existsSync(path.join(dir, 'child.pid')));
  const childPid = Number(await fs.readFile(path.join(dir, 'child.pid'), 'utf8'));
  runner.stop(dev);
  await until(() => runner.list().find((p) => p.id === dev)?.state === 'stopped');
  await until(() => { try { process.kill(childPid, 0); return false; } catch { return true; } }); // (the child went with it)

  assert.throws(() => runner.run(dir, 'nope'), /n’est pas dans le package.json/);
  runner.dismiss(build);
  assert.deepEqual(runner.list().map((p) => p.id), [dev]);
  assert.ok(outputs.join('').includes('ready on'));
});
