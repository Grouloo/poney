// Antigravity models, through its command-line program (agy) in headless mode: the
// Antigravity harness does the work, this file only turns the events it prints
// (stream-json) into those of Poney's interface, as claude.ts does for Claude. It runs
// with the machine's own login. Nothing of Poney's own harness runs here, except the
// skills, added to the message the same way.
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { soberPath, withAttachedPaths } from './attached.ts';
import { ASK_NOTE, askResult, answersText, cleanAnswers, questionsBody, splitAsk } from './ask.ts';
import { loadSkills, skillDirs, withSkills, type Skill } from './skills.ts';
import { SERVER_NAME as BROWSER_SERVER, browserArgs } from '../browser-mcp.ts';
import { errorMessage, isRecord, isString, list, num, parseJson, rec, str } from '../unknown.ts';
import type { AgentEvent, Approve, Checkpoint, Question, QuestionAnswer, Choice, Config, ContextStats, Message, Plan, Steps, TurnStats, ToolArgs } from '../types.ts';

type ExecFn = (file: string, args: string[], options: { timeout: number; env: NodeJS.ProcessEnv }, callback: (error: unknown, stdout: string, stderr: string) => void) => unknown;
const defaultExec: ExecFn = (file, args, options, callback) => execFile(file, args, options, (error, stdout, stderr) => callback(error, String(stdout), String(stderr)));

/** The installed `agy` program, or null. (From the Finder, the PATH lacks the usual folders.) PONEY_AGY: another one, for trials. */
export function findAgy(env = process.env) {
  if (env.PONEY_AGY) return env.PONEY_AGY;
  const dirs = [...(env.PATH || '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd'] : ['agy'];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {}
    }
  }
  return null;
}

const NOT_LOGGED_IN = 'Antigravity n’est pas connecté : lancez « agy » une fois dans un terminal pour vous connecter avec votre compte Google.';

/** An error of the Antigravity harness, in the words of the interface. */
export function agyError(message: unknown): string {
  const text = String(message ?? '').trim();
  return /auth(entication|orization)? required|not (logged|signed) in|sign in|log in|unauthenticated/i.test(text) ? NOT_LOGGED_IN : text || 'Antigravity n’a pas pu terminer.';
}

export interface AgyModel {
  value: string;
  name: string;
}

const SLUG = /^[a-z0-9][\w.:/-]*$/i;

/**
 * The models of `agy models`: JSON if it prints some, else one per line, the slug first
 * (headers, rules and blank lines skipped).
 */
export function parseModels(stdout: string): AgyModel[] {
  try {
    const parsed = parseJson(stdout);
    const items = Array.isArray(parsed) ? parsed : list(rec(parsed).models);
    const models = items.map((m) => (isString(m) ? { value: m, name: m } : { value: str(rec(m).slug) || str(rec(m).id) || str(rec(m).name), name: str(rec(m).displayName) || str(rec(m).display_name) || str(rec(m).name) }));
    const found = models.filter((m) => m.value).map((m) => ({ value: m.value, name: m.name || m.value }));
    if (found.length) return found;
  } catch {}
  const out: AgyModel[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/^[\s*>•|-]+/, '').trim();
    const [slug, ...rest] = line.split(/\s+/);
    if (!slug || !SLUG.test(slug) || !/[\d-]/.test(slug) || /^(models?|slug|name|available)$/i.test(slug)) continue;
    const name = rest.join(' ').replace(/^[|:–—-]+\s*/, '').replace(/\s*\|\s*$/, '').replace(/\((current|default)\)/i, '').trim();
    if (!out.some((m) => m.value === slug)) out.push({ value: slug, name: name || slug });
  }
  return out;
}

/** The models the local login can use, or why there are none (not logged in, mostly). */
export function agyModels(executable: string, run: ExecFn = defaultExec) {
  return new Promise<{ models: AgyModel[]; error: string | null }>((resolve) => {
    run(executable, ['models'], { timeout: 20000, env: process.env }, (error, stdout, stderr) => {
      const models = parseModels(stdout);
      resolve({ models, error: models.length ? null : agyError(stderr || (error ? errorMessage(error) : '')) });
    });
  });
}

export interface AgyLimit { remaining: number; resetsAt: string | null; disabled: boolean }
export interface AgyUsage { group: string; description?: string; fiveHour: AgyLimit | null; weekly: AgyLimit | null }

/** Each group's quota (agy shares one between "Gemini Models", and between "Claude and GPT models"). */
export function parseUsageGroups(stdout: string): AgyUsage[] {
  let data: Record<string, unknown>;
  try { data = rec(rec(rec(parseJson(stdout)).command).data); } catch { return []; }
  const groups = Array.isArray(data.groups) ? data.groups.map(rec) : [];
  return groups.map((group) => {
    const buckets = Array.isArray(group.buckets) ? group.buckets.map(rec) : [];
    const limit = (window: string): AgyLimit | null => {
      const b = buckets.find((x) => str(x.window) === window);
      return b && typeof b.remaining_fraction === 'number' ? { remaining: b.remaining_fraction, resetsAt: str(b.reset_time) || null, disabled: b.disabled === true } : null;
    };
    return { group: str(group.name), description: str(group.description), fiveHour: limit('5h'), weekly: limit('weekly') };
  });
}

/** The quota of a model's group. */
export function parseUsage(stdout: string, modelName: string): AgyUsage | null {
  const groups = parseUsageGroups(stdout);
  const family = modelName.trim().split(/[\s-]/)[0].toLowerCase();
  const group = groups.find((g) => `${g.group} ${g.description}`.toLowerCase().includes(family)) ?? (groups.length === 1 ? groups[0] : undefined);
  return group ? { group: group.group, fiveHour: group.fiveHour, weekly: group.weekly } : null;
}

/** The quota left, by agy's read-only "/usage" command (no model runs): every group's. */
export function agyUsageGroups(executable: string, run: ExecFn = defaultExec) {
  return new Promise<AgyUsage[]>((resolve) => {
    run(executable, ['-p', '/usage', '--output-format', 'json'], { timeout: 20000, env: process.env }, (_error, stdout) => resolve(parseUsageGroups(stdout)));
  });
}

/** The quota left of a model's group. */
export function agyUsage(executable: string, modelName: string, run: ExecFn = defaultExec) {
  return new Promise<AgyUsage | null>((resolve) => {
    run(executable, ['-p', '/usage', '--output-format', 'json'], { timeout: 20000, env: process.env }, (_error, stdout) => resolve(parseUsage(stdout, modelName)));
  });
}

// Parameters arrive with the names of the harness (AbsolutePath, CommandLine…), sometimes as JSON strings.
const value = (v: unknown): unknown => {
  if (!isString(v) || !/^".*"$/s.test(v)) return v;
  try { return parseJson(v); } catch { return v; }
};
function arg(params: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const [k, v] of Object.entries(params)) {
    const key = k.toLowerCase().replace(/_/g, '');
    const found = value(v);
    if (names.includes(key) && isString(found)) return found;
  }
  return undefined;
}

const insideOf = (cwd: string, file: string | undefined, scratch: string | null) => {
  if (!file) return undefined;
  const sober = soberPath(file, scratch); // (the private folder, as `.poney/…`)
  if (sober) return sober;
  const rel = path.relative(cwd, file.replace(/^file:\/\//, ''));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
};

/** A tool of the Antigravity harness as a card of Poney. */
export function toolView(name: string, input: unknown, cwd: string, scratch: string | null = null): { tool: string; args: ToolArgs } {
  const i = rec(input);
  const inside = (c: string, file: string | undefined) => insideOf(c, file, scratch);
  const file = () => inside(cwd, arg(i, 'absolutepath', 'targetfile', 'filepath', 'file', 'path', 'uri'));
  const n = name.toLowerCase();
  if (/^(view_file|read_file|view_code_item|view_file_outline)$/.test(n)) return { tool: 'read', args: { path: file() } };
  if (/^(write_to_file|write_file|create_file)$/.test(n)) return { tool: 'write', args: { path: file() } };
  if (/replace_file_content|edit_file|multi_edit/.test(n)) return { tool: 'edit', args: { path: file() } };
  if (/^(run_command|run_terminal_command|shell)$/.test(n)) return { tool: 'run', args: { command: arg(i, 'commandline', 'command') ?? '' } };
  if (/^(grep_search|codebase_search|find_by_name)$/.test(n)) return { tool: 'search', args: { pattern: arg(i, 'query', 'pattern'), path: inside(cwd, arg(i, 'searchpath', 'searchdirectory', 'directorypath', 'path')) } };
  if (/^(list_dir|list_directory)$/.test(n)) return { tool: 'list', args: { path: inside(cwd, arg(i, 'directorypath', 'searchpath', 'path')) } };
  if (/^(search_web|web_search)$/.test(n)) return { tool: 'web_search', args: { query: arg(i, 'query') ?? '' } };
  if (/^(read_url_content|fetch|read_url)$/.test(n)) return { tool: 'fetch', args: { url: arg(i, 'url') ?? '' } };
  if (n === 'invoke_subagent') return { tool: 'agent', args: { title: arg(i, 'role', 'typename') || 'Sous-agent', task: arg(i, 'prompt') ?? '' } };
  // (an MCP tool: Poney's browser panel, through src/browser-bridge.ts)
  if (n === 'call_mcp_tool' && arg(i, 'servername') === BROWSER_SERVER) {
    const action = /^browser_(\w+)$/.exec(arg(i, 'toolname') ?? '');
    const a = Object.entries(i).find(([k]) => k.toLowerCase() === 'arguments')?.[1];
    if (action) return { tool: 'browser', args: browserArgs(action[1], rec(value(a))) };
  }
  if (n === 'generate_image') return { tool: 'image', args: { path: (arg(i, 'imagename') ?? arg(i, 'prompt') ?? '').slice(0, 120) } };
  const detail = Object.values(i).map(value).find(isString) ?? '';
  return { tool: name, args: { path: detail.replace(/\s+/g, ' ').slice(0, 120) } };
}

const outputOf = (v: unknown) => (v === undefined || v === null ? '' : isString(v) ? v : JSON.stringify(v, null, 2));

interface Gen {
  id: number;
  text: string;
  thinking: string;
  agentId?: number;
  done?: boolean; // (all written, but its reasoning not in the log yet: it ends with it)
}

interface Tool {
  id: number;
  agentId?: number;
  done: boolean;
}

/** A conversation's log, read as agy writes it: its new lines at each look. */
interface Log {
  conversation: string;
  file: string;
  offset: number;
  rest: string;
  main: boolean;
  agentId?: number;
  pending: number[]; // (its tool calls waiting for their result, in order)
}

interface TurnState {
  main: string | null;
  gens: Map<string, Gen>;
  tools: Map<string, Tool>;
  subagents: Map<string, number>;
  tokens: Map<string, { tokens: number; main: boolean }>; // (each step's tokens written, its last count)
  resumed: boolean; // (agy's result then counts the whole conversation)
  logs: Map<string, Log>;
  thought: Set<string>; // (the steps whose reasoning is shown)
  before: Set<string>; // (the sub-agents of earlier messages: not shown again)
  response: string; // (the last run's answer: it may end on questions)
}

/** Where agy writes its conversations: brain/<id>/.system_generated/. */
export const agyBrain = (env = process.env) => env.PONEY_AGY_BRAIN || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'); // (another one: for trials with a fake agy)
const logFile = (brain: string, conversation: string) => path.join(brain, conversation, '.system_generated', 'logs', 'transcript_full.jsonl');

let nextId = Date.now();

export class AntigravityAgent extends EventEmitter<{ event: [AgentEvent] }> {
  readonly harness = 'antigravity';
  cwd: string;
  executable: string | null;
  skillsDir: string | null;
  attachDir: string | null; // the conversation's private folder, where attached files are copied
  browser: { url: string; headers: Record<string, string> } | null; // the MCP address of the conversation's page in the browser panel (see src/browser-bridge.ts)
  choice: Choice;
  sessionId: string | null;
  config: Partial<Config>;
  context: ContextStats | null;
  autoSkills?: boolean;
  child: ReturnType<typeof spawn> | null;
  stopped = false;
  busy = false; // (a turn under way: agy running, or its questions waiting for answers)
  approve: Approve | null;
  brain: string;
  // (what the app reads from any agent: all empty here, the Antigravity harness keeps its own)
  messages: Message[];
  untested: boolean;
  taskPlan: Plan | null;
  memory: string[];
  memoryShownAt: number;
  chapters: string[];
  steps: Steps | null;
  systemPrompt: string | null;
  checkpoints: Checkpoint[];
  archives: (Message[] | null)[];
  preamble: string | null;

  constructor({ cwd, executable, skillsDir = null, brain = agyBrain(), attachDir = null, approve = null }: { cwd: string; executable: string | null; skillsDir?: string | null; brain?: string; attachDir?: string | null; approve?: Approve | null }) {
    super();
    this.approve = approve; // (Poney's questionnaire, for the questions its answers end on)
    // The stream says neither the reasoning nor a sub-agent's steps: agy's logs do, read during the turn.
    this.brain = brain;
    this.cwd = cwd;
    this.executable = executable;
    this.skillsDir = skillsDir;
    this.attachDir = attachDir;
    this.browser = null;
    this.choice = {};
    this.sessionId = null; // the Antigravity conversation, resumed at each message
    this.config = {};
    this.context = null;
    this.child = null;
    this.messages = [];
    this.untested = false;
    this.taskPlan = null;
    this.memory = [];
    this.memoryShownAt = 0;
    this.chapters = [];
    this.steps = null;
    this.systemPrompt = null;
    this.checkpoints = [];
    this.archives = [];
    this.preamble = null; // rewound: the earlier exchanges, told in the next message
  }

  get running() { return this.busy; }

  /**
   * Back to before a message. agy can neither cut nor fork a conversation: a new one
   * starts, told the earlier exchanges (none before the first message).
   */
  rewind(turnId: string, recap: string): void {
    const i = this.checkpoints.findIndex((c) => c.turnId === turnId);
    const cp = i >= 0 ? this.checkpoints[i] : null;
    this.sessionId = null;
    this.preamble = cp && cp.session === null ? null : recap || null;
    if (cp?.length !== undefined) this.messages = this.messages.slice(0, cp.length);
    this.checkpoints = i >= 0 ? this.checkpoints.slice(0, i) : this.checkpoints.filter((c) => c.turnId !== turnId);
    this.context = null;
  }

  stop() {
    if (!this.busy) return;
    this.stopped = true;
    this.child?.kill('SIGINT'); // (between two runs, waiting for answers: the turn ends there)
  }
  reset() { this.stop(); }
  upgradeReasoning() {}
  contextStats() { return this.context; }
  setContext(used: number): void {
    this.context = { type: 'context', used, agy: true };
    this.emit('event', this.context);
  }

  /** The message with its skills: Poney's, called like its local models do. */
  prompt(text: string, turnId?: string): string {
    const inView = (s: Skill) => this.messages.some((m) => m.content.includes(`(Skill "${s.name}"`));
    // (the files attached, under `.poney/` in the message: read here by their absolute path)
    const { text: out, shown } = withSkills(withAttachedPaths(text, this.attachDir), loadSkills(skillDirs(this.cwd, this.skillsDir)), { auto: this.autoSkills !== false, inView });
    if (shown.length) this.emit('event', { type: 'skill', turnId, skills: shown });
    return out;
  }

  /** The command line of a message. Headless, agy cannot ask: Auto approves everything, Manual keeps its own rules (edits in the project, no command without a rule). */
  args(content: string): string[] {
    const args = ['-p', content, '--output-format', 'stream-json', '--print-timeout', '0s'];
    if (this.sessionId) args.push('--conversation', this.sessionId);
    if (this.choice.model) args.push('--model', this.choice.model);
    if (this.attachDir && fs.existsSync(this.attachDir)) args.push('--add-dir', this.attachDir); // (the files attached)
    // (no --effort: agy refuses it, its models carry their level in their name, as gemini-4-argon-high)
    if (this.choice.mode === 'auto') args.push('--dangerously-skip-permissions');
    else if (this.choice.mode === 'plan') args.push('--mode', 'plan');
    // (Poney's browser: its tools allowed for this run only, the user sees them work; nothing is saved in agy)
    if (this.browser && this.choice.mode !== 'auto') args.push('--settings', JSON.stringify({ permissions: { allow: [`mcp(${BROWSER_SERVER}/*)`] } }));
    return args;
  }

  /** agy's environment: the address of the conversation's page in the browser panel, for the bridge agy starts. */
  env(): NodeJS.ProcessEnv {
    if (!this.browser) return process.env;
    const token = (this.browser.headers.Authorization ?? '').replace(/^Bearer /, '');
    return { ...process.env, PONEY_BROWSER_URL: this.browser.url, PONEY_BROWSER_TOKEN: token };
  }

  async send(text: string, { turnId }: { turnId?: string } = {}): Promise<void> {
    if (this.running) throw new Error('L’agent est déjà en cours d’exécution.');
    this.stopped = false;
    this.busy = true;
    this.emit('event', { type: 'turn_start' });
    const state: TurnState = { main: this.sessionId, gens: new Map(), tools: new Map(), subagents: new Map(), tokens: new Map(), resumed: Boolean(this.sessionId), logs: new Map(), thought: new Set(), before: new Set(), response: '' };
    let looking = Promise.resolve();
    const look = () => { looking = looking.then(() => this.readLogs(state)); return looking; };
    const timer = setInterval(look, 500);
    let reason = 'done';
    let stats: TurnStats | null = null;
    let errorShown = false;
    try {
      if (!this.executable) throw new Error('Antigravity n’est pas installé sur cette machine (programme « agy »).');
      if (turnId) this.checkpoints.push({ turnId, session: this.preamble ? undefined : this.sessionId, length: this.messages.length });
      // (how to ask: in its first message only, its conversation keeps it; at each one, a model asks at each one)
      let content = (this.preamble ?? '') + this.prompt(text, turnId) + (this.approve && !this.sessionId ? ASK_NOTE : '');
      // Its answer ends on questions: Poney's questionnaire, then agy again with the answers, in the same turn.
      for (;;) {
        ({ reason, stats, errorShown } = await this.run(state, content, look));
        if (reason !== 'done' || !this.approve) break;
        const { questions } = splitAsk(state.response);
        if (!questions.length) break;
        const answers = await this.ask(questions);
        if (this.stopped) { reason = 'stopped'; break; }
        content = askResult(questions, answers);
        state.resumed = true; // (the conversation goes on: agy's figures count all of it)
        state.response = '';
      }
    } catch (e) {
      if (this.stopped) reason = 'stopped';
      else {
        reason = 'error';
        if (!errorShown) this.emit('event', { type: 'error', message: agyError(errorMessage(e)) });
      }
    }
    clearInterval(timer);
    await looking;
    if (reason === 'stopped') this.emit('event', { type: 'notice', text: 'Arrêté.' });
    for (const [key, gen] of state.gens) this.endGen(state, key, gen); // (cut short)
    for (const t of state.tools.values()) if (!t.done) this.emitAs(t.agentId, { type: 'action_end', id: t.id, ok: false, output: 'Arrêté.' });
    for (const log of state.logs.values()) for (const id of log.pending) this.emitAs(log.agentId, { type: 'action_end', id, ok: reason === 'done', output: reason === 'done' ? '' : 'Arrêté.' });
    this.child = null;
    this.busy = false;
    this.emit('event', { type: 'turn_end', reason, stats });
  }

  /** One run of agy for a message: its stream read to the end. */
  async run(state: TurnState, content: string, look: () => Promise<void>): Promise<{ reason: string; stats: TurnStats | null; errorShown: boolean }> {
    if (!this.executable) throw new Error('Antigravity n’est pas installé sur cette machine (programme « agy »).');
    const started = Date.now();
    let reason = 'done';
    let stats: TurnStats | null = null;
    let errorShown = false;
    this.messages.push({ role: 'user', content });
    if (this.sessionId) this.track(state, this.sessionId, true);
    const child = spawn(this.executable, this.args(content), { cwd: this.cwd, env: this.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    let stderr = '';
    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-4000); });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    try {
      if (child.stdout) {
        for await (const line of readline.createInterface({ input: child.stdout })) {
          if (!line.trim()) continue;
          let event: unknown;
          try { event = parseJson(line); } catch { continue; }
          const end = this.onEvent(state, event, started);
          if (end) {
            ({ reason, stats } = end);
            errorShown = reason === 'error';
          }
        }
      }
      const code = await exited;
      await look(); // (what was written last)
      this.endWaiting(state);
      if (this.stopped) reason = 'stopped';
      else if (!stats) { // (no result: an error, or a stream this file does not read)
        reason = 'error';
        throw new Error(agyError(stderr.trim().split('\n').slice(-3).join('\n') || (code ? `agy s’est arrêté (code ${code}).` : 'agy n’a rendu aucun résultat.')));
      }
      // Tools it could not ask for: refused, said on stderr.
      for (const l of stderr.split('\n')) if (/permission|denied/i.test(l) && l.trim()) this.emit('event', { type: 'notice', text: `Antigravity : ${l.trim()}` });
    } finally {
      this.child = null;
    }
    return { reason, stats, errorShown };
  }

  /** The questions its answer ended on, as Poney's questionnaire: the answers, or null if it was closed. */
  async ask(questions: Question[]): Promise<QuestionAnswer[] | null> {
    const id = nextId++;
    this.emit('event', { type: 'action_start', id, tool: 'ask', args: { body: questionsBody(questions) } });
    const answer = this.approve ? await this.approve({ id, tool: 'ask', questions }) : false;
    const answers = typeof answer === 'object' && answer.ok ? cleanAnswers(questions, answer.answers) : null;
    this.emit('event', { type: 'action_end', id, ok: Boolean(answers), output: answers ? answersText(questions, answers) : 'Questionnaire fermé sans réponse.', meta: answers ? { answers } : {} });
    return answers;
  }

  emitAs(agentId: number | undefined, ev: AgentEvent): void {
    this.emit('event', agentId === undefined ? ev : { ...ev, agentId });
  }

  endGen(state: TurnState, key: string, gen: Gen): void {
    state.gens.delete(key);
    this.emitAs(gen.agentId, { type: 'assistant_end', id: gen.id, text: this.approve ? splitAsk(gen.text).text : gen.text, thinking: gen.thinking, hasActions: false }); // (its questions: the questionnaire's card)
  }

  /** The answers that waited for their reasoning: it did not come (the model did not think). */
  endWaiting(state: TurnState): void {
    for (const [key, gen] of state.gens) if (gen.done) this.endGen(state, key, gen);
  }

  /** One line of agy's stream. Its end (the result) gives the reason and the numbers of the turn. */
  onEvent(state: TurnState, event: unknown, started: number): { reason: string; stats: TurnStats } | null {
    const m = rec(event);
    // ({"event": "step_update", "step_update": {…}}: the fields under the event's name)
    const kind = str(m.event) || str(m.type);
    const p = isRecord(m[kind]) ? m[kind] : m;
    if (kind === 'init') {
      state.main ??= str(m.conversation_id) || str(p.conversation_id) || null;
      if (state.main) this.track(state, state.main, true);
      return null;
    }
    if (kind === 'step_update') {
      this.onStep(state, p);
      return null;
    }
    if (kind !== 'result') return null;
    const conversation = str(p.conversation_id);
    if (conversation) [this.sessionId, this.preamble] = [conversation, null]; // (the conversation has it now)
    const ok = str(p.status, 'SUCCESS') === 'SUCCESS';
    const response = str(p.response);
    state.response = response;
    if (ok && response) {
      this.messages.push({ role: 'assistant', content: response });
      this.emit('event', { type: 'final', text: this.approve ? splitAsk(response).text : response }); // (its questions are the questionnaire's)
    } else if (!ok) {
      const error = isString(p.error) ? p.error : str(rec(p.error).message) || str(p.status);
      this.emit('event', { type: 'error', message: agyError(error) });
    }
    // This message's figures. In a conversation resumed, agy's result counts the whole conversation:
    // the time is then this run's, and the tokens and steps those of the steps it streamed.
    const usage = rec(p.usage);
    const counted = [...state.tokens.values()];
    const stepTokens = counted.reduce((sum, x) => sum + x.tokens, 0);
    const tokens = state.resumed ? stepTokens : num(usage.output_tokens) + num(usage.thinking_tokens) || stepTokens;
    const totalMs = state.resumed ? Date.now() - started : num(p.duration_seconds) * 1000 || Date.now() - started;
    const steps = state.resumed ? Math.max(1, counted.filter((x) => x.main).length) : num(p.num_turns, 1);
    return {
      reason: ok ? 'done' : str(p.status) === 'CANCELED' || str(p.status) === 'INTERRUPTED' ? 'stopped' : 'error',
      stats: { totalMs, genMs: totalMs, promptMs: 0, tokens, exact: tokens > 0, tps: totalMs ? tokens / (totalMs / 1000) : 0, steps },
    };
  }

  /** A step of the conversation (or of a sub-agent's: shown in its card). */
  onStep(state: TurnState, p: Record<string, unknown>): void {
    const conversation = str(p.conversation_id);
    state.main ??= conversation || null;
    if (state.main) this.track(state, state.main, true);
    const agentId = conversation && conversation !== state.main ? state.subagents.get(conversation) : undefined;
    if (conversation && conversation !== state.main && agentId === undefined) return; // (a conversation of which nothing is known)
    const key = `${conversation}:${num(p.step_index)}`;
    const type = str(p.step_type).toLowerCase();
    const done = str(p.state).toUpperCase() === 'DONE';
    const usage = rec(p.usage);
    const written = num(usage.output_tokens) + num(usage.thinking_tokens);
    if (written) state.tokens.set(key, { tokens: written, main: conversation === state.main }); // (said again as the step goes on: its last count)
    // The context: what the main conversation's last call read and wrote (agy says no window size).
    const used = num(usage.total_tokens) || num(usage.input_tokens) + num(usage.output_tokens);
    if (conversation === state.main && used) this.setContext(used);
    if (type === 'tool' || p.tool_info || p.tool_name) {
      const info = rec(p.tool_info);
      let t = state.tools.get(key);
      if (!t) {
        this.showThinking(state, conversation, num(p.step_index), null); // (the reasoning that led to it, first)
        if (conversation === state.main) this.endWaiting(state);
        const { tool, args } = toolView(str(p.tool_name) || str(info.name), info.parameters, this.cwd, this.attachDir);
        t = { id: nextId++, agentId, done: false };
        state.tools.set(key, t);
        this.emitAs(agentId, { type: 'action_start', id: t.id, tool, args });
      }
      for (const s of list(rec(p.subagent_info).subagents).map(rec)) if (str(s.conversation_id)) state.subagents.set(str(s.conversation_id), t.id);
      if (done && !t.done) {
        t.done = true;
        const error = rec(info.error);
        const ok = !info.error;
        this.emitAs(agentId, { type: 'action_end', id: t.id, ok, output: ok ? outputOf(info.output) : str(error.message) || outputOf(info.error) });
      }
      return;
    }
    if (type !== 'agent_response' && !p.text_delta && !p.thinking_delta) return; // (the user's message, checkpoints)
    let gen = state.gens.get(key);
    if (!gen) {
      this.showThinking(state, conversation, num(p.step_index), null);
      if (conversation === state.main) this.endWaiting(state);
      gen = { id: nextId++, text: '', thinking: '', agentId };
      state.gens.set(key, gen);
      this.emitAs(agentId, { type: 'assistant_start', id: gen.id });
      this.showThinking(state, conversation, num(p.step_index), gen);
    }
    const thinking = str(p.thinking_delta);
    if (thinking) {
      gen.thinking += thinking;
      this.emitAs(agentId, { type: 'delta', id: gen.id, kind: 'thinking', text: thinking, summary: true });
    }
    const text = str(p.text_delta);
    if (text) {
      gen.text += text;
      this.emitAs(agentId, { type: 'delta', id: gen.id, kind: 'text', text });
    }
    if (done) {
      this.showThinking(state, conversation, num(p.step_index), gen);
      // (agy often writes its log after the stream: ended now, the answer would have its reasoning under it)
      if (gen.thinking || conversation !== state.main) this.endGen(state, key, gen);
      else gen.done = true;
    }
  }

  /** A conversation whose log is read: the main one, or a sub-agent's (shown in its card). */
  track(state: TurnState, conversation: string, main: boolean, agentId?: number): void {
    if (state.logs.has(conversation)) return;
    const file = logFile(this.brain, conversation);
    // (a conversation resumed, tracked before agy starts: its lines from before this message are not shown again)
    let offset = 0;
    if (main && conversation === this.sessionId) {
      // (the steps of earlier messages: their reasoning was shown then)
      try {
        const text = fs.readFileSync(file, 'utf8');
        offset = Buffer.byteLength(text);
        for (const line of text.split('\n')) {
          try { state.thought.add(`${conversation}:${num(rec(parseJson(line)).step_index, -1)}`); } catch {}
        }
      } catch {}
      try { for (const name of fs.readdirSync(path.join(this.brain, conversation, '.system_generated', 'subagents'))) state.before.add(name.replace(/\.json$/, '')); } catch {}
    }
    state.logs.set(conversation, { conversation, file, offset, rest: '', main, agentId, pending: [] });
  }

  /**
   * The reasoning of the main conversation's steps up to this one, from its log, not shown yet:
   * in the answer being written (`gen`, for its own step), else on its own.
   */
  showThinking(state: TurnState, conversation: string, upTo: number, gen: Gen | null): void {
    if (!conversation || conversation !== state.main) return;
    let text: string;
    try { text = fs.readFileSync(logFile(this.brain, conversation), 'utf8'); } catch { return; }
    for (const line of text.split('\n')) {
      let step: Record<string, unknown>;
      try { step = rec(parseJson(line)); } catch { continue; }
      const index = num(step.step_index, -1);
      if (index < 0 || index > upTo || (index === upTo && !gen)) continue;
      this.thinkingOf(state, conversation, step, index === upTo ? gen : null);
    }
  }

  thinkingOf(state: TurnState, conversation: string, step: Record<string, unknown>, gen: Gen | null, agentId?: number): void {
    const thinking = str(step.thinking).trim();
    const key = `${conversation}:${num(step.step_index)}`;
    if (!thinking || state.thought.has(key)) return;
    state.thought.add(key);
    gen ??= state.gens.get(key) ?? null; // (its answer is being written, or waits for it)
    if (gen) {
      gen.thinking += thinking;
      this.emitAs(gen.agentId, { type: 'delta', id: gen.id, kind: 'thinking', text: thinking, summary: true });
      if (gen.done) this.endGen(state, key, gen);
      return;
    }
    const id = nextId++;
    this.emitAs(agentId, { type: 'assistant_start', id });
    this.emitAs(agentId, { type: 'delta', id, kind: 'thinking', text: thinking, summary: true });
    this.emitAs(agentId, { type: 'assistant_end', id, text: '', thinking, hasActions: true });
  }

  /** The new lines of the logs, and the sub-agents started since. */
  async readLogs(state: TurnState): Promise<void> {
    const seen = new Set<Log>();
    for (let log = [...state.logs.values()].find((l) => !seen.has(l)); log; log = [...state.logs.values()].find((l) => !seen.has(l))) {
      seen.add(log); // (a sub-agent found on the way is read in the same look)
      await this.subagentsOf(state, log);
      let chunk = '';
      try {
        const handle = await fs.promises.open(log.file, 'r');
        try {
          const { size } = await handle.stat();
          if (size > log.offset) {
            const buf = Buffer.alloc(size - log.offset);
            await handle.read(buf, 0, buf.length, log.offset);
            log.offset = size;
            chunk = buf.toString('utf8');
          }
        } finally { await handle.close(); }
      } catch { continue; } // (not written yet)
      const lines = (log.rest + chunk).split('\n');
      log.rest = lines.pop() ?? '';
      for (const line of lines) {
        try { this.onLogLine(state, log, rec(parseJson(line))); } catch {}
      }
    }
  }

  /** The sub-agents a conversation started (brain/<id>/.system_generated/subagents/*.json). */
  async subagentsOf(state: TurnState, log: Log): Promise<void> {
    const dir = path.join(this.brain, log.conversation, '.system_generated', 'subagents');
    let names: string[];
    try { names = await fs.promises.readdir(dir); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.json') || state.logs.has(name.slice(0, -5)) || state.before.has(name.slice(0, -5))) continue;
      let info: Record<string, unknown>;
      try { info = rec(parseJson(await fs.promises.readFile(path.join(dir, name), 'utf8'))); } catch { continue; }
      const conversation = str(info.conversationId) || name.slice(0, -5);
      // Its card: the call that started it, or one of its own.
      let agentId = state.subagents.get(conversation) ?? state.tools.get(`${log.conversation}:${num(info.spawnStepIndex)}`)?.id;
      if (agentId === undefined) {
        agentId = nextId++;
        const d = rec(info.subagentDescriptor);
        this.emitAs(log.agentId, { type: 'action_start', id: agentId, tool: 'agent', args: { title: str(d.role) || str(d.typeName) || 'Sous-agent', task: '' } });
        state.tools.set(`${log.conversation}:sub:${conversation}`, { id: agentId, agentId: log.agentId, done: false });
      }
      state.subagents.set(conversation, agentId);
      this.track(state, conversation, false, agentId);
    }
  }

  /** A step of a log: the main conversation's reasoning; all of a sub-agent's steps. */
  onLogLine(state: TurnState, log: Log, step: Record<string, unknown>): void {
    const type = str(step.type);
    if (log.main) {
      if (type === 'PLANNER_RESPONSE') this.thinkingOf(state, log.conversation, step, null);
      return;
    }
    const agentId = log.agentId;
    if (type === 'PLANNER_RESPONSE') {
      const content = str(step.content);
      const calls = list(step.tool_calls).map(rec);
      const thinking = str(step.thinking).trim();
      if (thinking || content) {
        state.thought.add(`${log.conversation}:${num(step.step_index)}`);
        const id = nextId++;
        this.emitAs(agentId, { type: 'assistant_start', id });
        if (thinking) this.emitAs(agentId, { type: 'delta', id, kind: 'thinking', text: thinking, summary: true });
        if (content) this.emitAs(agentId, { type: 'delta', id, kind: 'text', text: content });
        this.emitAs(agentId, { type: 'assistant_end', id, text: content, thinking, hasActions: calls.length > 0 });
      }
      for (const call of calls) {
        const id = nextId++;
        const { tool, args } = toolView(str(call.name), call.args, this.cwd, this.attachDir);
        log.pending.push(id);
        this.emitAs(agentId, { type: 'action_start', id, tool, args });
      }
    } else if (type === 'GENERIC' && log.pending.length) {
      const id = log.pending.shift()!;
      state.tools.set(`${log.conversation}:${num(step.step_index)}`, { id, agentId, done: true }); // (a sub-agent it starts: in this card)
      const output = str(step.content).replace(/^Created At: .*\nCompleted At: .*\n/, '');
      this.emitAs(agentId, { type: 'action_end', id, ok: !/ERROR|FAILED/.test(str(step.status)), output });
    }
  }
}
