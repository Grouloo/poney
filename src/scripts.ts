// The scripts of a project's package.json, run from the files card: a task (build, test) ends
// by itself, a server (dev, start, watch) runs until it is stopped. The processes they start,
// in any project, are kept here with their output until they are dismissed; each runs in its
// own process group, so that stopping it stops what it started (vite, node, a watcher).
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, isRecord, isString, parseJson } from './unknown.ts';
import type { ProjectScript, ProjectScripts, ScriptKind, ScriptProcess } from './types.ts';

// What runs until it is stopped: the usual names, then what the command says (a dev server, a watcher).
const SERVER_NAMES = /^(dev|develop|start|serve|server|watch|preview|storybook)([:_-].*)?$/i;
const SERVER_SUFFIX = /[:_-](dev|serve|server|watch|start|preview)$/i; // (test:watch, build:dev: the suffix says it)
const SERVER_COMMANDS = /\b(vite(?!\s+build)(\s|$)|next (dev|start)|nuxt (dev|preview)|astro (dev|preview)|remix dev|webpack(-dev-server| serve)|nodemon|http-server|live-server|browser-sync|storybook dev|electron(\s|$)|ng serve|react-scripts start|vue-cli-service serve|parcel(?!\s+build)\s|serve(\s|$)|tsx watch|jekyll serve|hugo server|python3? -m http\.server|flask run|uvicorn|rails s(erver)?)|\s--watch\b|\btsc\b[^&|;]*\s-w\b/i; // (-w is a watch for tsc only: prettier -w writes)
const TASK_NAMES = /^(build|test|lint|typecheck|check|format|fmt|clean|prepare|postinstall|preinstall|install|release|deploy|bundle|compile)([:_-].*)?$/i;

/** Whether a script ends by itself or runs until stopped. */
export function scriptKind(name: string, command: string): ScriptKind {
  if (SERVER_SUFFIX.test(name)) return 'server';
  if (TASK_NAMES.test(name) && !/\s--watch\b|\btsc\b[^&|;]*\s-w\b/.test(command)) return 'task';
  return SERVER_NAMES.test(name) || SERVER_COMMANDS.test(command) ? 'server' : 'task';
}

/** The package manager of a project, by its lock file. */
export function packageManager(dir: string, exists = fs.existsSync): string {
  if (exists(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (exists(path.join(dir, 'yarn.lock'))) return 'yarn';
  if (exists(path.join(dir, 'bun.lockb')) || exists(path.join(dir, 'bun.lock'))) return 'bun';
  return 'npm';
}

/** The scripts of the package.json at the root of `dir`. */
export function readScripts(dir: string | null): ProjectScripts {
  const none: ProjectScripts = { dir: dir ?? '', found: false, manager: 'npm', scripts: [] };
  if (!dir) return none;
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
  } catch {
    return none;
  }
  const manager = packageManager(dir);
  try {
    const pkg = parseJson(text);
    const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : {};
    const list: ProjectScript[] = Object.entries(scripts).flatMap(([name, command]) => (isString(command) ? [{ name, command, kind: scriptKind(name, command) }] : []));
    return { dir, found: true, manager, scripts: list };
  } catch (e) {
    return { dir, found: true, manager, scripts: [], error: `package.json illisible : ${errorMessage(e)}` };
  }
}

const LOG_LIMIT = 400_000; // (characters kept of a process's output: its end)
// (the terminal's codes: colors, cursor moves, window titles; ESC and BEL built, not written, in the pattern)
const [ESC, BEL] = [String.fromCharCode(27), String.fromCharCode(7)];
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`, 'g');
const URL = /https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w.-]+\.local)(:\d+)?(\/[^\s'"`)\]]*)?/i;

/** A process's output, as shown: without the terminal's colors and cursor moves, a carriage return starting the line again. */
export function plainOutput(text: string): string {
  return text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/[^\n]*\r(?!\n)/g, '');
}

/** The address a server says it listens on (0.0.0.0 as localhost, to be opened). */
export function serverUrl(text: string): string | null {
  const m = text.match(URL);
  return m ? m[0].replace('0.0.0.0', 'localhost').replace(/[.,;:]+$/, '') : null;
}

type SpawnFn = (command: string, options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;
const defaultSpawn: SpawnFn = (command, { cwd, env }) => nodeSpawn(command, {
  cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'],
  detached: process.platform !== 'win32', // (its own group: stopped with what it started)
  windowsHide: true,
});

interface Running {
  info: ScriptProcess;
  child: ChildProcess;
  log: string;
  killTimer?: NodeJS.Timeout;
}

/** The processes started from scripts: 'changed' when the list changes, 'output' with what one writes. */
export class ScriptRunner extends EventEmitter<{ changed: []; output: [id: number, text: string] }> {
  spawn: SpawnFn;
  procs = new Map<number, Running>();
  nextId = 1;
  stopGrace: number;

  constructor({ spawn = defaultSpawn, stopGrace = 3000 }: { spawn?: SpawnFn; stopGrace?: number } = {}) {
    super();
    this.spawn = spawn;
    this.stopGrace = stopGrace;
  }

  list(): ScriptProcess[] {
    return [...this.procs.values()].map((p) => ({ ...p.info }));
  }

  log(id: number): string {
    return this.procs.get(id)?.log ?? '';
  }

  /** Runs a script of the project in `dir`; a server already running from it is not started twice. */
  run(dir: string, name: string): number {
    const { scripts, manager } = readScripts(dir);
    const script = scripts.find((s) => s.name === name);
    if (!script) throw new Error(`Le script « ${name} » n’est pas dans le package.json.`);
    const twin = [...this.procs.values()].find((p) => p.info.dir === dir && p.info.name === name && (p.info.state === 'running' || p.info.state === 'stopping'));
    if (twin) return twin.info.id;
    const command = `${manager} run ${quote(name)}`;
    const env = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', npm_config_color: 'false' };
    const child = this.spawn(command, { cwd: dir, env });
    const id = this.nextId++;
    const p: Running = { info: { id, dir, name, command: script.command, kind: script.kind, state: 'running', code: null, startedAt: Date.now(), endedAt: null, url: null }, child, log: '' };
    this.procs.set(id, p);
    const take = (d: Buffer | string) => {
      const text = plainOutput(String(d));
      if (!text) return;
      p.log = (p.log + text).slice(-LOG_LIMIT);
      if (!p.info.url && p.info.kind === 'server') {
        const url = serverUrl(text);
        if (url) { p.info.url = url; this.emit('changed'); }
      }
      this.emit('output', id, text);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    let ended = false;
    const end = (code: number | null, error?: string) => {
      if (ended) return;
      ended = true;
      clearTimeout(p.killTimer);
      if (error) take(`\n${error}\n`);
      const stopping = p.info.state === 'stopping';
      p.info = { ...p.info, state: stopping ? 'stopped' : code === 0 ? 'done' : 'failed', code, endedAt: Date.now() };
      this.emit('changed');
    };
    child.on('error', (e) => end(null, errorMessage(e)));
    child.on('close', (code) => end(code));
    this.emit('changed');
    return id;
  }

  /** Stops a process and what it started: asked first, then forced. */
  stop(id: number): void {
    const p = this.procs.get(id);
    if (!p || p.info.state !== 'running') return;
    p.info = { ...p.info, state: 'stopping' };
    this.emit('changed');
    this.signal(p, 'SIGTERM');
    p.killTimer = setTimeout(() => this.signal(p, 'SIGKILL'), this.stopGrace);
    p.killTimer.unref?.();
  }

  /** A finished process taken off the list. */
  dismiss(id: number): void {
    const p = this.procs.get(id);
    if (!p || p.info.state === 'running' || p.info.state === 'stopping') return;
    this.procs.delete(id);
    this.emit('changed');
  }

  /** The app goes: everything still running is stopped at once. */
  stopAll(): void {
    for (const p of this.procs.values()) if (p.info.state === 'running' || p.info.state === 'stopping') this.signal(p, 'SIGKILL');
  }

  signal(p: Running, sig: NodeJS.Signals): void {
    const pid = p.child.pid;
    if (!pid) return;
    try {
      if (process.platform === 'win32') nodeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      else process.kill(-pid, sig); // (the whole group)
    } catch {
      try { p.child.kill(sig); } catch {}
    }
  }
}

/** A script's name, safe on the shell's command line. */
function quote(name: string): string {
  if (/^[\w:./@-]+$/.test(name)) return name;
  return process.platform === 'win32' ? `"${name.replace(/"/g, '""')}"` : `'${name.replace(/'/g, `'\\''`)}'`;
}
