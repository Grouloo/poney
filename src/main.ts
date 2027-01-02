import { app, BrowserWindow, Menu, Notification, ipcMain, dialog, safeStorage, shell, nativeImage, nativeTheme, screen, clipboard, session as electronSession, webContents } from 'electron';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent, DEFAULT_CONFIG } from './agent/agent.ts';
import { loadSkills, skillDirs } from './agent/skills.ts';
import { askStarted, draftTip } from './agent/ask.ts';
import { AntigravityAgent, agyModels, agyUsage, agyUsageGroups, findAgy, type AgyUsage } from './agent/antigravity.ts';
import { ClaudeAgent, findClaude, claudeAuth, claudeEnv, machineClaudeDir, claudeLogin, claudeModels, claudeUsage, linkUserSettings } from './agent/claude.ts';
import { listModels, lmStudioModels, setInferenceService, streamChat } from './agent/llm.ts';
import { ModelEngine } from './engine/engine.ts';
import { ENGINE_BUILD, engineSupported, installEngine, installedEngine } from './engine/install.ts';
import { scanModels, sameModelFile } from './engine/models.ts';
import type { LocalModel } from './types.ts';
import { blockedChoice, addClaudeAccount, addServer, CLAUDE, claudeAccountOf, loadProviders, modelConfig, providerOf, removeProvider, savedConfig, unavailable, updateProvider } from './providers.ts';
import { ConversationStore, moveAppData } from './conversations.ts';
import { isGithub, tokenUrl } from './remote-url.ts';
import { appsToOpen, bringInto, freeName, imagePath, listDir, openWith, readFileForViewer, readImage, type OpeningApp } from './files.ts';
import { IGNORED_DIRS, resolveInside } from './agent/tools.ts';
import { projectFiles } from './agent/codesearch.ts';
import { credentialEnv, gitClone, type RemoteToken, gitFileStates, gitBranches, gitSwitch, gitCreateBranch, createGithubRepo, findGh, GITHUB_TOKEN_PAGE, gitChangeRemote, githubAccount, gitStatus, gitConnect, gitDiff, gitFetch, gitRemote, gitRemoveRemote, gitSync, readyGh } from './git.ts';
import { migrateLegacy, rebuildHistory, rebuildForAction, recapOf } from './agent/rebuild.ts';
import { ScriptRunner, readScripts } from './scripts.ts';
import { ElectronBrowsers, BROWSER_PARTITION, NOTEBOOK_PARTITION, notebookKey } from './browser.ts';
import { Knowledge, notebooksOf } from './notebooks.ts';
import { NotebookAgent } from './agent/notebook.ts';
import { PDF_PARTITION, isPdfFile, pdfPage, watchPdf } from './pdf.ts';
import { startBrowserServer, type BrowserServer } from './browser-mcp.ts';
import { checkTor, torStatus, newCircuits, findTorProxy, requireTor, proxyEnv } from './agent/tor.ts';
import { errorMessage, isBoolean, isNumber, isRecord, isString, isStringArray, list, parseJson, rec, str } from './unknown.ts';
import type { AntigravityStatus, AppAlert, Args, Channel, ClaudeAccount, ClaudeUsage, CompletionPiece, Reply, SessionView } from './ipc.ts';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, AskDraft, Choice, ConversationFile, ConversationPair, ProjectIcon, Provider, PublicSettings, Settings, ToolArgs, Viewing } from './types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
// A window hidden behind others still draws: a harness captures the browser panel's page while the user is elsewhere.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// Apps launched from Finder get a minimal PATH; borrow the login shell's so
// that python, node (nvm), cargo... are found by the agent's commands.
function loadShellPath() {
  if (process.platform === 'win32') return;
  try {
    const sh = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(sh, ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], { timeout: 5000, encoding: 'utf8' });
    const m = out.match(/__PATH__(.*)__PATH__/);
    if (m && m[1]) process.env.PATH = m[1];
  } catch {}
}
loadShellPath();
const dataOverride = process.env.PONEY_DATA || process.env.LOCAL_CODEX_DATA; // (old name)
if (dataOverride) app.setPath('userData', dataOverride);
else {
  // Fixed folder name: the displayed name ("Poney") may change case, the data must not move.
  app.setPath('userData', path.join(app.getPath('appData'), 'poney'));
  // The app was called Local Codex: move its data (settings, conversations, logs)
  // to the new folder once. (Electron creates that folder before this runs.)
  moveAppData(path.join(app.getPath('appData'), 'local-codex'), app.getPath('userData'));
}

// ---------- crash log ----------
// Errors and crashes go to <userData>/logs/main.log, so that the next one can be explained.
function logError(what: string, detail: unknown) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const text = detail instanceof Error ? detail.stack : typeof detail === 'string' ? detail : JSON.stringify(detail);
    fs.appendFileSync(path.join(dir, 'main.log'), `${new Date().toISOString()} ${what}: ${text}\n`);
  } catch {}
}

// ---------- settings ----------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings: Settings = { config: { ...DEFAULT_CONFIG }, workspace: '', recent: [], projectIcons: {}, modelContexts: {}, engine: { idleMinutes: 15, cacheGb: 10 }, projectNames: {}, hiddenProjects: [], projectOrder: [], providers: [] };

/** The settings file, written by this app. */
const isSettingsFile = (v: unknown): v is Partial<Settings> => isRecord(v);

function loadSettings() {
  try {
    const saved = parseJson(fs.readFileSync(settingsFile(), 'utf8'));
    settings = { ...settings, ...(isSettingsFile(saved) ? saved : {}), config: { ...DEFAULT_CONFIG, ...savedConfig(saved) } };
    if (!settings.temperatureFromModel) {
      settings.temperatureFromModel = true;
      saveSettings();
    }
  } catch {}
}
const engineDir = () => path.join(app.getPath('userData'), 'engine');
const modelDirs = () => [path.join(app.getPath('userData'), 'models'), path.join(os.homedir(), '.lmstudio', 'models')];
let engine!: ModelEngine; // (from startEngine on)
let poneyModelList: LocalModel[] | null = null;
/** The GGUF files here. (Read again when the menu asks, not for each call.) */
const poneyModels = async ({ fresh = false } = {}) => {
  if (fresh || !poneyModelList) poneyModelList = await scanModels(modelDirs());
  return poneyModelList;
};
const engineOptions = () => ({
  limit: settings.config.maxInferences ?? 1,
  idleMs: settings.engine.idleMinutes * 60 * 1000,
  cacheBytes: settings.engine.cacheGb * 1024 ** 3,
});
/** A model server left behind by a crash of the app would hold its memory for nothing. */
function killLeftovers() {
  execFile('pgrep', ['-f', engineDir()], (error, stdout) => {
    if (error) return;
    for (const pid of stdout.split('\n').filter(Boolean)) if (Number(pid) !== process.pid) try { process.kill(Number(pid)); } catch {}
  });
}
/** A model added to (or removed from) a folder shows at once. (A copy gives many events: the end counts.) */
function watchModels() {
  let timer: NodeJS.Timeout | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => send('models:changed'), 800);
  };
  fs.mkdirSync(modelDirs()[0], { recursive: true });
  for (const dir of modelDirs()) {
    try {
      fs.watch(dir, { recursive: true }, changed).on('error', (e) => logError('models folder', e));
    } catch {} // (LM Studio's may not exist)
  }
}
function startEngine() {
  killLeftovers();
  watchModels();
  engine = new ModelEngine({
    binary: async (onStatus) => {
      const binary = await installEngine(engineDir(), { onProgress: (p) => onStatus(`Installation du moteur… ${Math.floor(p * 100)} %`) });
      if (!binary) throw new Error('Le moteur n’existe pas pour cette machine.');
      return binary;
    },
    cacheDir: path.join(app.getPath('userData'), 'prompt-cache'),
    build: ENGINE_BUILD,
    log: logError,
    ...engineOptions(),
  });
  setInferenceService({
    acquire: async ({ provider, model, numCtx, signal, onStatus }) => {
      if (provider !== 'poney') return engine.acquire({ signal, onStatus });
      const found = (await poneyModels()).find((m) => m.id === model) ?? (await poneyModels({ fresh: true })).find((m) => m.id === model);
      if (!found) throw new Error(`Le modèle ${model} est introuvable sur cette machine.`);
      return engine.acquire({ model: found, numCtx, signal, onStatus });
    },
  });
}

function saveSettings() {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

// ---------- sessions ----------
// Each open conversation is a session: its agent, its transcript, its pending
// approvals. The window shows the active one, and in a split view its partner beside
// it (active is then the one the user works in); the others go on in the background
// (a generation is not stopped by switching), and keep their state for when the
// user comes back.
let win: BrowserWindow | null = null;
let store!: ConversationStore; // (from the app's start on)
const sessions = new Map<string, Session>(); // key (the conversation id, chosen up front) -> Session
let active: Session | null = null;
let partner: Session | null = null; // the other conversation of a split view
/** In the window: the active session, or its partner in a split view. */
const shown = (s: Session) => s === active || s === partner;
const MAX_IDLE_SESSIONS = 8; // sessions kept in memory while idle (the others are reloaded from disk)

const send = (channel: string, payload?: unknown) => win && !win.isDestroyed() && win.webContents.send(channel, payload);

const userSkills = () => path.join(app.getPath('userData'), 'skills');
const offProjectRoot = () => path.join(app.getPath('userData'), 'off-project');
/** A conversation's private folder, .poney/ for the local models (created on first use). */
const scratchRoot = () => path.join(app.getPath('userData'), 'scratch');
const scratchOf = (id: string) => path.join(scratchRoot(), id);

const LOCAL_ONLY = 'Cette action n’existe que pour les modèles de Poney.';

/** The folder of a Claude account added in Poney (its login, its sessions); null: the machine's, ~/.claude. */
const claudeDirOf = (id: string | undefined) => (id && id !== CLAUDE ? path.join(app.getPath('userData'), 'claude-accounts', id) : null);

class Session {
  key: string;
  cwd: string;
  offProject: boolean;
  conv: ConversationFile | null;
  agent: Agent | ClaudeAgent | AntigravityAgent | NotebookAgent | null;
  approvals: Map<number, { req: ApprovalRequest; resolve: (answer: ApprovalAnswer) => void }>;
  saveTimer?: NodeJS.Timeout;
  partial: SessionView['partial'];
  unread: number;
  finished: boolean;
  failed: boolean;
  draft: string;
  askDraft: AskDraft | null; // a questionnaire being answered (kept across restarts)
  choice: Choice;
  draftTimer?: NodeJS.Timeout;
  workingSince: number | null;
  modelStatus: string;
  sleeping: boolean;
  usedAt: number;
  lastAnswer: string;
  lastError: string;

  constructor({ id = ConversationStore.newId(), cwd, offProject = false, conv = null }: { id?: string; cwd: string; offProject?: boolean; conv?: ConversationFile | null }) {
    this.key = id;
    this.cwd = cwd;
    this.offProject = offProject; // a conversation outside any project: cwd is its own folder
    this.conv = conv; // saved conversation, created on the first message
    this.agent = null;
    this.approvals = new Map(); // id -> { req, resolve }
    this.partial = null; // the answer being written: { id, text, thinking }
    this.unread = conv?.unread ?? 0; // answers finished in the background, not seen since (saved with the conversation)
    this.finished = false; // something new in view: it stays with those to see until the user leaves it
    this.failed = conv?.failed ?? false; // its last turn ended on an error: until it is taken up again
    this.draft = conv?.draft ?? ''; // what is typed in the input, not sent
    this.askDraft = conv?.askDraft ?? null;
    // The model of this conversation: { engine: 'local' | 'claude' | 'antigravity' | 'notebook', model, effort, mode }.
    this.choice = conv ? conv.choice ?? { engine: 'local', model: null } : { ...(settings.lastChoice ?? { engine: 'local', model: null }) };
    this.workingSince = null; // when the turn under way started
    this.modelStatus = ''; // what its call waits for (the model being loaded…), for the window coming back
    this.sleeping = false; // its turn under way waits for a background task
    this.usedAt = Date.now();
    this.lastAnswer = ''; // of the turn under way: what the notification of its end says
    this.lastError = '';
  }

  get running() { return Boolean(this.agent?.running); }
  get started() { return Boolean((this.agent?.messages ?? this.conv?.messages)?.length); }

  getAgent(): Agent | ClaudeAgent | AntigravityAgent | NotebookAgent {
    if (!this.cwd) throw new Error('Choisissez d’abord un dossier de projet.');
    const harness = this.choice.engine ?? 'local';
    if (!this.agent || this.agent.cwd !== this.cwd || this.agent.harness !== harness) {
      this.agent?.reset();
      const approve = (req: ApprovalRequest) => new Promise<ApprovalAnswer>((resolve) => {
        this.approvals.set(req.id, { req, resolve });
        if (shown(this)) send('agent:approval', { ...req, session: this.key });
        send('sessions:changed');
        updateBadge();
        if (req.questions) alertUser(this, 'question', req.questions.map((q) => q.question).join(' · '));
        else alertUser(this, 'approval', `Autorisation demandée${req.agentTitle ? ` (${req.agentTitle})` : ''} : ${req.command ?? req.tool}`);
      });
      const onEvent = (ev: AgentEvent) => this.onEvent(ev);
      if (harness === 'antigravity') this.agent = new AntigravityAgent({ cwd: this.cwd, executable: findAgy(), skillsDir: userSkills(), attachDir: scratchOf(this.key), approve }).on('event', onEvent);
      else if (harness === 'claude') this.agent = new ClaudeAgent({ cwd: this.cwd, executable: findClaude(), configDir: claudeDirOf(claudeAccountOf(this.choice)), approve, skillsDir: userSkills(), attachDir: scratchOf(this.key) }).on('event', onEvent);
      else if (harness === 'notebook') this.agent = new NotebookAgent({ cwd: this.cwd, ask: (id, question, signal) => knowledge.ask(this.key, id, question, signal) }).on('event', onEvent);
      else {
        this.agent = new Agent({
          cwd: this.cwd,
          offProject: this.offProject,
          scratch: scratchOf(this.key),
          triage: true, // the assessment before acting, on unless the conversation's steps turn it off
          skillsDir: userSkills(),
          config: settings.config,
          approve,
        }).on('event', onEvent);
        this.agent.askNotebook = (name, question, signal) => knowledge.ask(this.key, name, question, signal);
      }
    }
    this.applyConfig();
    if (!this.agent) throw new Error('No agent.');
    return this.agent;
  }

  /** For what only the local agent does. */
  localAgent(): Agent {
    const agent = this.getAgent();
    if (agent.harness !== 'local') throw new Error(LOCAL_ONLY);
    return agent;
  }

  /** The settings, and this conversation's model. */
  applyConfig() {
    if (!this.agent) return;
    const local = this.choice.engine === 'local';
    this.agent.config = { ...DEFAULT_CONFIG, ...modelConfig(settings.config, local ? providerOf(settings.providers, this.choice) : null, local ? this.choice.model : null, settings.modelContexts) };
    if (this.agent.harness === 'notebook') this.agent.choice = this.choice;
    if (this.agent.harness === 'antigravity') {
      this.agent.choice = this.choice;
      this.agent.executable = findAgy();
      this.agent.autoSkills = settings.config.autoSkills;
      this.agent.browser = settings.config.agyBrowser ? browserServer?.endpoint(this.key) ?? null : null;
    }
    if (this.agent.harness === 'claude') {
      this.agent.choice = this.choice;
      this.agent.configDir = claudeDirOf(claudeAccountOf(this.choice));
      this.agent.accountDirs = settings.providers.filter((p) => p.type === 'claude').map((p) => claudeDirOf(p.id) ?? machineClaudeDir());
      if (this.agent.configDir) linkUserSettings(this.agent.configDir); // (what the user added since)
      this.agent.autoSkills = settings.config.autoSkills;
      this.agent.browser = browserServer?.endpoint(this.key) ?? null; // (the conversation's own page of the browser panel)
    }
  }

  onEvent(ev: AgentEvent) {
    if (ev.type === 'sleeping') { // (a state of the list, not of the conversation)
      this.sleeping = ev.on;
      send('sessions:changed');
      return;
    }
    // The answer being written, to draw it again when the user comes back mid-generation.
    if (!ev.agentId) {
      if (ev.type === 'assistant_start') this.partial = { id: ev.id, text: '', thinking: '', pieces: 0, thinkPieces: 0, firstAt: null };
      else if (ev.type === 'delta' && this.partial?.id === ev.id) {
        // (counted as the window counts them: one streamed piece ≈ one token)
        const p = this.partial;
        p.pieces++;
        p.firstAt ??= Date.now();
        if (ev.kind === 'thinking' && !ev.summary) p.thinkPieces++;
        if (ev.kind !== 'tool') p[ev.kind === 'thinking' ? 'thinking' : 'text'] += ev.text;
      } else if (ev.type === 'assistant_end') this.partial = null;
      if (ev.type === 'model_status') this.modelStatus = ev.text;
    }
    if (shown(this)) send('agent:event', { ...ev, session: this.key });
    if (!ev.agentId && ev.type === 'final') this.lastAnswer = ev.text;
    if (!ev.agentId && ev.type === 'error') this.lastError = ev.message;
    if (ev.type === 'turn_start') this.lastAnswer = this.lastError = '';
    if (ev.type === 'turn_start' || ev.type === 'turn_end') this.modelStatus = '';
    if (ev.type === 'turn_end') this.alertEnd(ev.reason);
    if (ev.type === 'turn_start' || ev.type === 'turn_end') {
      this.finished = ev.type === 'turn_end';
      this.failed = ev.type === 'turn_end' && ev.reason === 'error';
      this.workingSince = ev.type === 'turn_start' ? Date.now() : null;
      if (this.finished && !shown(this)) this.unread++;
      send('sessions:changed');
    }
    if (!this.conv) return;
    store.record(this.conv, ev);
    // Saved during the turn too: a crash or a forced quit loses a few seconds, not the turn.
    if (ev.type === 'turn_start') this.conv.inProgress = true;
    if (ev.type === 'turn_end') {
      this.conv.inProgress = false;
      this.save();
    } else if (!ev.agentId && SAVED_DURING_TURN.has(ev.type)) this.saveSoon();
  }

  saveSoon() {
    this.saveTimer ??= setTimeout(() => this.save(), 3000);
  }

  save({ touch = true } = {}) {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const { conv, agent } = this;
    if (!conv) return;
    if (agent) {
      conv.messages = agent.messages;
      conv.untested = agent.untested;
      conv.plan = agent.taskPlan;
      conv.memory = agent.memory;
      conv.memoryShownAt = agent.memoryShownAt;
      conv.chapters = agent.chapters;
      conv.steps = agent.steps;
      conv.systemPrompt = agent.systemPrompt;
      conv.checkpoints = agent.checkpoints;
      conv.archives = agent.archives;
    }
    conv.choice = this.choice;
    conv.failed = this.failed;
    if (agent?.harness === 'claude') {
      conv.claudeSession = agent.sessionId;
      conv.claudeContext = agent.context;
      conv.claudeLast = agent.lastUuid;
      conv.claudeForkAt = agent.forkAt;
    }
    if (agent?.harness === 'claude' || agent?.harness === 'antigravity') conv.preamble = agent.preamble;
    if (agent?.harness === 'antigravity') {
      conv.agySession = agent.sessionId;
      conv.agyContext = agent.context;
    }
    if (this.draft.trim()) conv.draft = this.draft;
    else delete conv.draft;
    if (this.askDraft) conv.askDraft = this.askDraft;
    else delete conv.askDraft;
    conv.unread = this.unread;
    store.save(conv, { touch });
    send('conversations:changed', conv.id);
  }

  /** The user leaves it or the app quits: an unsent text keeps it, even if nothing was ever sent. */
  keepDraft() {
    clearTimeout(this.draftTimer);
    if (!this.conv && this.draft.trim()) {
      this.conv = store.create(this.cwd, this.draft, { id: this.key, offProject: this.offProject });
      this.conv.titleFromDraft = true;
    }
    if (!this.conv) return;
    const sent = (this.agent?.messages ?? this.conv.messages).length;
    if (!sent && !this.draft.trim() && !this.running) { // (its text was erased: nothing left of it)
      store.delete(this.conv.id);
      send('conversations:changed', this.conv.id);
      this.conv = null;
      return;
    }
    this.save({ touch: false });
  }

  /** What is typed in its input: a draft at the first character, and until sent, the title of a new conversation. */
  noteDraft(text: string) {
    const changed = Boolean(this.draft.trim()) !== Boolean(text.trim());
    this.draft = text;
    clearTimeout(this.draftTimer);
    if (this.conv?.titleFromDraft) this.conv.title = ConversationStore.cleanTitle(text) || this.conv.title;
    if (!this.conv || changed || this.conv.titleFromDraft) this.keepDraft();
    else this.draftTimer = setTimeout(() => this.save({ touch: false }), 2000);
  }

  resolveApprovals(value: ApprovalAnswer) {
    for (const { resolve } of this.approvals.values()) resolve(value);
    if (this.approvals.size) send('sessions:changed');
    this.approvals.clear();
    updateBadge();
  }

  /** Its turn ended: said to the user, unless they stopped it. */
  alertEnd(reason: string) {
    if (reason === 'stopped') return;
    if (reason === 'error') return alertUser(this, 'error', this.lastError || 'Erreur.');
    const stop = TURN_STOPS[reason];
    alertUser(this, stop ? 'error' : 'done', stop ?? (this.lastAnswer.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Terminé.'));
  }

  /** Gone from memory: idle, saved. Its folder goes too if it is outside projects and was never used. */
  close() {
    this.keepDraft();
    this.resolveApprovals(false);
    this.agent?.stop();
    if (this.offProject && !this.conv) removeIfEmpty(this.cwd);
    sessions.delete(this.key);
  }
}

const SAVED_DURING_TURN = new Set<string>(['assistant_end', 'action_end', 'compaction', 'kept', 'error', 'notice']);
const TURN_STOPS: Record<string, string> = {
  max_steps: 'Arrêté : limite d’étapes atteinte.',
  loop: 'Arrêté : le modèle tournait en boucle.',
  empty: 'Arrêté : le modèle ne répond plus.',
};

// ---------- notifications ----------
// A conversation finished, failed or asks for an approval: the user hears of it where they
// are not looking. Window in front: a toast, for a conversation in the background. Window
// behind: the system's notification, whose click shows the conversation. The dock's badge
// counts the approvals waiting.
const notifications = new Map<Notification, string>(); // shown -> its session (kept: a collected one loses its click)

function alertUser(s: Session, kind: AppAlert['kind'], body: string) {
  if (settings.config.notifications === false) return;
  const focused = Boolean(win && !win.isDestroyed() && win.isFocused());
  if (focused && shown(s)) return; // (in view)
  const title = s.conv?.title || 'Nouvelle conversation';
  if (focused) return void send('ui:alert', { session: s.key, kind, title, body } satisfies AppAlert);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: kind === 'done' });
  n.on('click', () => {
    notifications.delete(n);
    showConversation(s.key);
  });
  n.on('close', () => notifications.delete(n));
  notifications.set(n, s.key);
  n.show();
  if (kind !== 'done') app.dock?.bounce('informational');
}

/** The notifications of a conversation the user now sees. */
function clearNotifications(key: string) {
  for (const [n, k] of notifications) if (k === key) { n.close(); notifications.delete(n); }
}

/** The window in front, on this conversation. */
function showConversation(key: string) {
  if (!win || win.isDestroyed()) {
    win = createWindow();
    win.webContents.once('did-finish-load', () => send('ui:openConversation', key));
  } else send('ui:openConversation', key);
  if (win.isMinimized()) win.restore();
  win.show();
  app.focus({ steal: true });
}

function updateBadge() {
  let n = 0;
  for (const s of sessions.values()) n += s.approvals.size;
  app.setBadgeCount(n);
}

function removeIfEmpty(dir: string) {
  try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch {}
}

/** Folders of conversations never started (the app was closed before the first message). */
function pruneOffProject() {
  try {
    for (const id of fs.readdirSync(offProjectRoot())) {
      if (!fs.existsSync(path.join(store.dir, `${id}.json`))) removeIfEmpty(path.join(offProjectRoot(), id));
    }
  } catch {}
  // Private folders whose conversation is gone (never saved, or deleted).
  try {
    for (const id of fs.readdirSync(scratchRoot())) {
      if (!fs.existsSync(path.join(store.dir, `${id}.json`))) fs.rmSync(scratchOf(id), { recursive: true, force: true });
    }
  } catch {}
}

/** Makes a session the one shown. The previous one goes on; if it was empty and idle, it goes away. */
function activate(s: Session) {
  const prev = active;
  active = s;
  sessions.set(s.key, s);
  if (s === partner) partner = prev; // (the other pane's conversation, opened in this one: they swap)
  else if (prev && prev !== s) leave(prev);
  seen(s);
  observed = null; // (the files card follows the conversation shown)
  // Idle sessions beyond the limit: saved and dropped (reloaded from disk when opened).
  const idle = [...sessions.values()].filter((x) => !shown(x) && !x.running && !x.approvals.size).sort((a, b) => b.usedAt - a.usedAt);
  for (const x of idle.slice(MAX_IDLE_SESSIONS)) x.close();
  send('sessions:changed');
  return s;
}

/** A session in view: its answers are read. */
function seen(s: Session) {
  if (s.unread && s.conv) {
    s.conv.unread = 0;
    store.save(s.conv, { touch: false });
  }
  if (s.unread) s.finished = true; // (it stays with those to see until the user has read it and left)
  s.unread = 0;
  s.usedAt = Date.now();
  clearNotifications(s.key);
}

/** A session out of the window. It goes on; if it was empty and idle, it goes away. */
function leave(s: Session) {
  s.finished = false; // read, then left: it goes to the finished ones
  s.keepDraft();
  if (!s.conv && !s.running) s.close();
}

const activeCwd = () => active?.cwd ?? settings.workspace;
// Another project looked at in the files card (its files and Git), while the conversation stays.
let observed: string | null = null;
const viewCwd = () => observed ?? activeCwd();
/** The private folder shown with the files: the conversation's, local models only. */
const viewScratch = () => (!observed && active ? scratchOf(active.key) : null); // (any model's: files attached go there)
/** The active session, a new one in the current project if there is none. */
const current = () => active ?? activate(new Session({ cwd: settings.workspace }));
const saveAll = () => { for (const s of sessions.values()) s.keepDraft(); };

/** The settings, plus where the agent works now (for the window): the active session, or another one shown. */
const publicSettings = (s = active): PublicSettings => ({
  ...settings,
  active: {
    offProject: Boolean(s?.offProject), cwd: (s ? s.cwd : settings.workspace) || '', session: s?.key ?? null,
    choice: s?.choice ?? { engine: 'local', model: null },
    blocked: blockedChoice(settings.providers, settings.config, s?.choice ?? { engine: 'local' }),
    started: Boolean(s?.started),
  },
});

/** Changes the current project (sessions in other folders go on). */
function setWorkspace(dir: string) {
  settings.workspace = dir;
  settings.recent = [dir, ...settings.recent.filter((d) => d !== dir)].slice(0, 8);
  settings.hiddenProjects = settings.hiddenProjects.filter((d) => d !== dir); // (chosen again: it is wanted)
  saveSettings();
}

/** What the window needs to show a session. */
function sessionView(s: Session): SessionView {
  return {
    events: s.conv?.events ?? [],
    running: s.running,
    partial: s.partial,
    workingSince: s.running ? s.workingSince : null,
    modelStatus: s.running ? s.modelStatus : '',
    approvals: [...s.approvals.values()].map(({ req }) => ({ ...req, session: s.key })),
    // (from the agent, not the transcript: notes added before the first message left no event there)
    memory: s.agent?.memory ?? s.conv?.memory ?? [],
    draft: s.draft,
    askDraft: s.askDraft,
    session: s.key,
    settings: publicSettings(s),
  };
}

const pickFrom = (options: Electron.OpenDialogOptions) => (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));

// What comes from the window is checked here, against the contract of src/ipc.ts.
type Guard<T> = (v: unknown) => v is T;
type Guards<T extends unknown[]> = { [K in keyof T]-?: Guard<T[K]> } & readonly ((v: unknown) => boolean)[];

const isArray = (v: unknown): v is unknown[] => Array.isArray(v);
/** An object of the window, whose fields are read one by one. */
const isObject = <T extends object>(v: unknown): v is T => isRecord(v);
const optional = <T>(guard: Guard<T>) => (v: unknown): v is T | undefined => v === undefined || guard(v);
const orNull = <T>(guard: Guard<T>) => (v: unknown): v is T | null => v === null || guard(v);
const nullable = <T>(guard: Guard<T>) => (v: unknown): v is T | null | undefined => v === undefined || v === null || guard(v);

const matches = <T extends unknown[]>(args: unknown[], guards: Guards<T>): args is T => guards.every((guard, i) => guard(args[i]));

function handle<C extends Channel>(channel: C, guards: Guards<Args<C>>, fn: (...args: Args<C>) => Reply<C> | Promise<Reply<C>>) {
  ipcMain.handle(channel, (_, ...args: unknown[]) => {
    if (!matches<Args<C>>(args, guards)) throw new Error(`Invalid arguments on ${channel}.`);
    return fn(...args);
  });
}

handle('settings:get', [], () => publicSettings());
handle('settings:setConfig', [isObject], async (patch) => {
  const agyBefore = settings.config.agyBrowser;
  settings.config = { ...settings.config, ...patch };
  settings.config.notebooks = notebooksOf(settings.config.notebooks);
  if (settings.config.agyBrowser !== agyBefore) {
    try { await syncAgyBrowser(); } catch (e) {
      settings.config.agyBrowser = agyBefore;
      saveSettings();
      throw new Error(`Antigravity n’a pas pu être configuré : ${errorMessage(e)}`);
    }
  }
  saveSettings();
  nativeTheme.themeSource = settings.config.theme;
  for (const s of sessions.values()) if (s.agent) s.applyConfig();
  engine.setOptions(engineOptions());
  return publicSettings();
});
handle('workspace:choose', [], async () => {
  const r = await pickFrom({ properties: ['openDirectory', 'createDirectory'], defaultPath: settings.workspace || undefined });
  if (r.canceled || !r.filePaths[0]) return publicSettings();
  setWorkspace(r.filePaths[0]);
  activate(new Session({ cwd: settings.workspace }));
  return publicSettings();
});
handle('workspace:set', [isString], (dir) => {
  setWorkspace(dir);
  activate(new Session({ cwd: settings.workspace }));
  return publicSettings();
});
// A project's icon, shown on its conversations and in the sidebar: an emoji
// ({ emoji }), an icon of the window's set in a color ({ icon, color }), a small
// picture ({ image }: a data URL), or none (null).
// The key is the project's folder, or '@off-project' for the conversations outside projects.
handle('project:setIcon', [isString, orNull<ProjectIcon>(isObject)], (key, icon) => {
  const fields = rec(icon);
  const emoji = typeof fields.emoji === 'string' ? [...fields.emoji.trim()].slice(0, 8).join('') : '';
  const name = typeof fields.icon === 'string' && /^[a-z-]{1,24}$/.test(fields.icon) ? fields.icon : '';
  const color = typeof fields.color === 'string' && /^#[0-9a-f]{6}$/i.test(fields.color) ? fields.color : undefined;
  settings.projectIcons = { ...settings.projectIcons };
  if (emoji) settings.projectIcons[key] = { emoji };
  else if (name) settings.projectIcons[key] = { icon: name, color };
  else delete settings.projectIcons[key];
  saveSettings();
  return publicSettings();
});
// The name shown, the folder staying as it is. Empty: the folder's.
handle('project:setName', [isString, isString], (dir, name) => {
  settings.projectNames = { ...settings.projectNames };
  const clean = String(name ?? '').trim().slice(0, 80);
  if (clean) settings.projectNames[dir] = clean;
  else delete settings.projectNames[dir];
  saveSettings();
  return publicSettings();
});
handle('project:setOrder', [isArray], (keys) => {
  settings.projectOrder = keys.filter(isString);
  saveSettings();
  return publicSettings();
});
// Hidden: out of the sidebar with its conversations, nothing removed.
handle('project:setHidden', [isString, isBoolean], (dir, hidden) => {
  if (hidden && [...sessions.values()].some((s) => !s.offProject && s.cwd === dir && s.running)) {
    throw new Error('Une conversation de ce projet est en cours : arrêtez-la d’abord.');
  }
  settings.hiddenProjects = settings.hiddenProjects.filter((d) => d !== dir);
  if (hidden) settings.hiddenProjects.push(dir);
  saveSettings();
  return publicSettings();
});
handle('project:pickIcon', [isString], async (key) => {
  const r = await pickFrom({ properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'icns'] }] });
  if (r.canceled || !r.filePaths[0]) return publicSettings();
  const img = nativeImage.createFromPath(r.filePaths[0]);
  if (img.isEmpty()) throw new Error('Image illisible.');
  settings.projectIcons = { ...settings.projectIcons, [key]: { image: img.resize({ width: 64, height: 64, quality: 'best' }).toDataURL() } };
  saveSettings();
  return publicSettings();
});
// The text menu's commands, on the focused field or the selection.
handle('ui:edit', [isString, optional(isString)], (cmd, arg) => {
  const wc = win?.webContents;
  if (!wc) return;
  if (cmd === 'undo') wc.undo();
  else if (cmd === 'redo') wc.redo();
  else if (cmd === 'cut') wc.cut();
  else if (cmd === 'copy') wc.copy();
  else if (cmd === 'paste') wc.paste();
  else if (cmd === 'selectAll') wc.selectAll();
  else if (cmd === 'replace') wc.replaceMisspelling(String(arg));
  else if (cmd === 'learn') wc.session.addWordToSpellCheckerDictionary(String(arg));
});
handle('workspace:reveal', [], () => activeCwd() && shell.openPath(activeCwd()));
// The icon of the app behind a server, if it is installed here.
const appIcons = new Map<string, string | null>();
async function appIcon(name: string) {
  if (!appIcons.has(name)) {
    appIcons.set(name, await nativeImage.createThumbnailFromPath(`/Applications/${name}.app`, { width: 32, height: 32 }).then((i) => (i.isEmpty() ? null : i.toDataURL())).catch(() => null));
  }
  return appIcons.get(name) ?? null;
}
async function serverModels(p: Provider) {
  const lms = p.type === 'openai' ? await lmStudioModels(p) : null;
  if (lms) {
    // (a file Poney can run shows once, under Poney)
    const own = settings.providers.find((x) => x.type === 'poney')?.enabled ? await poneyModels() : [];
    const models = lms.filter((m) => m.type !== 'embeddings' && !(m.compatibility_type === 'gguf' && sameModelFile(m.id, own))).map((m) => ({ id: m.id, name: m.id }));
    return { name: p.name || 'LM Studio', icon: await appIcon('LM Studio'), models };
  }
  const models = (await listModels({ provider: p.type, baseUrl: p.baseUrl, apiKey: p.apiKey })).map((id) => ({ id, name: id }));
  return { name: p.name || (p.type === 'ollama' ? 'Ollama' : p.baseUrl), icon: p.type === 'ollama' ? await appIcon('Ollama') : null, models };
}
// The models by provider, Poney first. Claude's come through claude:status.
handle('providers:models', [], async () => {
  const groups = await Promise.all(settings.providers.filter((p) => p.enabled && p.type !== 'claude' && p.type !== 'antigravity').map(async (p) => {
    const provider = { id: p.id, type: p.type };
    if (p.type === 'poney') {
      const models = engineSupported() ? await poneyModels({ fresh: true }) : [];
      return { provider, name: 'Poney', models: models.map((m) => ({ id: m.id, name: m.name, contextLength: m.info.contextLength })) };
    }
    try {
      return { provider, ...(await serverModels(p)) };
    } catch (e) {
      return { provider, name: p.name || p.baseUrl, models: [], error: errorMessage(e) };
    }
  }));
  return groups;
});
const changeProviders = (providers: Provider[]) => {
  settings.providers = providers;
  saveSettings();
  for (const s of sessions.values()) if (s.agent) s.applyConfig();
  return publicSettings();
};
handle('providers:add', [isObject], (server) => changeProviders(addServer(settings.providers, server)));
handle('providers:update', [isString, isObject], (id, patch) => changeProviders(updateProvider(settings.providers, id, patch)));
handle('providers:remove', [isString], async (id) => {
  // An added Claude account: logged out (its keychain entry goes), and its folder removed.
  const dir = settings.providers.some((p) => p.id === id && p.type === 'claude') ? claudeDirOf(id) : null;
  const executable = findClaude();
  if (dir && executable) await new Promise<void>((done) => execFile(executable, ['auth', 'logout'], { timeout: 15000, env: claudeEnv(process.env, dir) }, () => done()));
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  claudeInfo.delete(id);
  return changeProviders(removeProvider(settings.providers, id));
});
// ---------- the text mode: a local model continues a text ----------
const completions = new Map<number, AbortController>();
let lastCompletion = 0;
handle('completion:start', [isString, isString, isString, isNumber, isString, isStringArray], (prompt, providerId, model, maxTokens, suffix, stops) => {
  const provider = settings.providers.find((p) => p.id === providerId);
  const why = unavailable(provider);
  if (why || !provider) throw new Error(why ?? 'Fournisseur introuvable.');
  if (provider.type === 'claude' || provider.type === 'antigravity') throw new Error('Le mode texte n’utilise que les modèles locaux.');
  const id = ++lastCompletion;
  const stop = new AbortController();
  completions.set(id, stop);
  const config = modelConfig(settings.config, provider, model, settings.modelContexts);
  const emit = (event: CompletionPiece) => send('completion:event', { id, ...event });
  void (async () => {
    let reason = 'stop';
    try {
      for await (const chunk of streamChat({
        provider: config.provider, baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model, numCtx: config.numCtx,
        temperature: config.temperature, maxTokens: Math.max(1, Math.min(4096, Math.round(maxTokens))), prompt, suffix, stop: stops.slice(0, 4), completion: true, signal: stop.signal,
      })) {
        if (chunk.type === 'text') emit({ type: 'text', text: chunk.text });
        else if (chunk.type === 'status') emit({ type: 'status', text: chunk.text });
        else if (chunk.type === 'done') reason = chunk.reason;
      }
      emit({ type: 'end', reason });
    } catch (e) {
      emit(stop.signal.aborted ? { type: 'end', reason: 'stopped' } : { type: 'end', reason: 'error', error: errorMessage(e) });
    } finally {
      completions.delete(id);
    }
  })();
  return id;
});
handle('completion:stop', [isNumber], (id) => { completions.get(id)?.abort(); });
handle('engine:status', [], async () => ({
  supported: engineSupported(),
  installed: Boolean(await installedEngine(engineDir())),
  loaded: engine.status(),
  folder: modelDirs()[0],
}));
handle('engine:openModels', [], async () => {
  fs.mkdirSync(modelDirs()[0], { recursive: true });
  await shell.openPath(modelDirs()[0]);
});
handle('engine:setContext', [isString, orNull(isNumber)], (model, numCtx) => {
  if (numCtx) settings.modelContexts = { ...settings.modelContexts, [model]: numCtx };
  else {
    settings.modelContexts = { ...settings.modelContexts };
    delete settings.modelContexts[model];
  }
  saveSettings();
  for (const s of sessions.values()) if (s.agent) s.applyConfig();
  return publicSettings();
});
handle('engine:setOptions', [isObject], (patch) => {
  settings.engine = { ...settings.engine, ...patch };
  saveSettings();
  engine.setOptions(engineOptions());
  return publicSettings();
});
handle('agent:send', [isString, optional(isString), optional((v): v is Viewing | null => v === null || isRecord(v))], async (text, turnId, viewing) => {
  const s = current();
  const a = s.getAgent();
  if (a.running) throw new Error('L’agent est déjà en cours d’exécution.');
  const blocked = blockedChoice(settings.providers, settings.config, s.choice);
  if (blocked) throw new Error(blocked);
  if (!s.conv) {
    s.conv = store.create(s.cwd, text, { id: s.key, offProject: s.offProject });
    s.conv.systemPrompt = a.systemPrompt; // edited before the first message
  }
  if (s.conv.titleFromDraft) {
    s.conv.title = ConversationStore.cleanTitle(text) || s.conv.title;
    s.conv.systemPrompt = a.systemPrompt; // edited before the first message
    delete s.conv.titleFromDraft;
  }
  s.draft = '';
  clearTimeout(s.draftTimer);
  store.record(s.conv, { type: 'user_message', text, turnId });
  // Events stream back through 'agent:event'.
  (a instanceof Agent ? a.send(text, { turnId, viewing: viewingOf(viewing) }) : a.send(text, { turnId })).catch((e) => s.onEvent({ type: 'error', message: errorMessage(e) }));
  s.save(); // after send() has set this message's rewind point, so that it is saved with it
  send('sessions:changed');
  return true;
});
// Restart the conversation from an earlier user message (edited by the user):
// the agent goes back to its state before that message, and the transcript is cut there.
// Claude: its session forked before that message; Antigravity: a new conversation told the earlier exchanges.
handle('agent:rewind', [isString], (turnId) => {
  const s = current();
  const a = s.getAgent();
  if (a.running) throw new Error('L’agent est en cours d’exécution.');
  const { conv } = s;
  if (!conv) throw new Error('Aucune conversation ouverte.');
  const at = conv.events.findIndex((e) => e.type === 'user_message' && e.turnId === turnId);
  if (at < 0) throw new Error('Message introuvable dans cette conversation.');
  const before = conv.events.slice(0, at);
  if (a.harness !== 'local') a.rewind(turnId, recapOf(before));
  else {
    const cp = a.checkpoints.find((c) => c.turnId === turnId);
    // No exact rewind point (lost in a crash, old conversation): rebuild from the transcript.
    a.rewind(turnId, !cp || cp.rebuild ? {
      rebuilt: rebuildHistory(before),
      keepTurnIds: new Set(before.flatMap((e) => (e.type === 'user_message' && e.turnId ? [e.turnId] : []))),
    } : {});
  }
  conv.events = conv.events.slice(0, at);
  s.save();
  return { events: conv.events };
});
// The split view: the pane the user works in (its calls go to that session), a second
// pane (the active session stays in view, the next one opened goes beside it), and back
// to one pane (the other session leaves the window).
handle('session:focus', [isString], (key) => {
  if (partner?.key !== key || !active) return;
  [active, partner] = [partner, active];
  seen(active);
});
handle('session:split', [], () => {
  partner = current();
  active = null;
  send('sessions:changed');
});
handle('session:unsplit', [orNull(isString)], (keep) => {
  const kept = partner && (keep === partner.key || !active) ? partner : active;
  const gone = kept === active ? partner : active;
  active = kept;
  partner = null;
  if (gone && gone !== kept) leave(gone);
  send('sessions:changed');
  return publicSettings();
});
// The pairs of conversations, saved so that they come back with the app.
const isPair = (v: unknown): v is ConversationPair => isRecord(v) && isString(v.left) && isString(v.right) && isNumber(v.at);
handle('session:setPairs', [(v: unknown): v is ConversationPair[] => Array.isArray(v) && v.every(isPair), orNull(isString)], (pairs, shown) => {
  settings.pairs = pairs;
  settings.pairShown = shown;
  saveSettings();
});
// A conversation in view, drawn again (the window was reloaded).
handle('session:view', [isString], (key) => {
  const s = sessions.get(key);
  if (!s || !shown(s)) throw new Error('Cette conversation n’est plus affichée.');
  return sessionView(s);
});
handle('agent:stop', [], () => {
  if (!active) return;
  active.resolveApprovals(false);
  active.agent?.stop();
});
// "New conversation" in the current project; the one shown before goes on.
handle('agent:reset', [], () => {
  activate(new Session({ cwd: settings.workspace }));
  return publicSettings();
});

// What to send to take up a turn that failed. A Claude or Antigravity conversation that failed before
// it had a session has nothing to go on from: its request again.
handle('agent:retryText', [], () => {
  const s = current();
  const a = s.getAgent();
  const asked = a.harness !== 'local' && !a.sessionId ? s.conv?.events.findLast((e) => e.type === 'user_message')?.text : null;
  return asked ?? 'Reprends là où tu t’es arrêté.';
});
// Resume the conversation from a past action: everything after it is removed,
// the action runs again and the agent goes on (events stream as for a message).
const isToolArgs = (v: unknown): v is ToolArgs => isRecord(v) && Object.values(v).every((x) => x === undefined || isString(x));
// (`edited`: the arguments the user changed before running it again)
handle('agent:resumeFrom', [isNumber, optional(isToolArgs)], (actId, edited) => {
  const s = current();
  const a = s.localAgent();
  if (a.running) throw new Error('L’agent est en cours d’exécution.');
  const { conv } = s;
  if (!conv) throw new Error('Aucune conversation ouverte.');
  const cp = a.findActionCheckpoint(actId);
  if (cp) {
    // Cut the transcript at the first action re-run (a sub-agent group restarts as a whole).
    const at = conv.events.findIndex((e) => e.type === 'action_start' && !e.agentId && cp.actIds?.includes(e.id));
    if (at < 0) throw new Error('Action introuvable dans cette conversation.');
    conv.events = conv.events.slice(0, at);
    store.save(conv);
    a.resumeFrom(actId, edited).catch((e) => s.onEvent({ type: 'error', message: errorMessage(e) }));
    return { events: conv.events };
  }
  // No resume point (action saved before they existed): rebuild the state from the transcript.
  const rebuilt = rebuildForAction(conv.events, actId, edited);
  if (!rebuilt) throw new Error('Impossible de reprendre depuis cette action : elle est introuvable dans la conversation.');
  conv.events = conv.events.slice(0, rebuilt.cutAt);
  store.save(conv);
  a.resumeFromRebuilt(rebuilt).catch((e) => s.onEvent({ type: 'error', message: errorMessage(e) }));
  return { events: conv.events };
});

// Every conversation, with its project, and where it stands: working, asleep until
// a background task ends, waiting for approvals (how many), something new to see (unread, or finished in view), or done and read.
handle('conversations:list', [], () => {
  const all = store.listAll();
  for (const c of all) {
    const s = sessions.get(c.id);
    if (!s) continue;
    c.unread = s.unread;
    c.approvals = s.approvals.size;
    c.running = s.running;
    c.sleeping = s.sleeping;
    c.finished = s.finished;
    c.failed = s.failed;
    // (a questionnaire started is a draft too: answers not sent yet)
    c.draft = Boolean(s.draft.trim()) || askStarted(s.askDraft);
    c.draftText = draftTip(s.draft, s.askDraft);
    c.engine = s.choice.engine ?? 'local';
    c.provider = s.choice.provider;
    c.workingSince = s.workingSince;
    c.engine = s.choice.engine;
  }
  return { current: active?.key ?? null, partner: partner?.key ?? null, all };
});
// A new conversation outside any project (the agent works in a folder of its own).
handle('conversations:newOffProject', [], () => {
  const id = ConversationStore.newId();
  const dir = path.join(offProjectRoot(), id);
  fs.mkdirSync(dir, { recursive: true });
  activate(new Session({ id, cwd: dir, offProject: true }));
  return publicSettings();
});
handle('session:current', [], () => sessionView(current()));
handle('app:ready', [], () => {
  if (win && !win.isDestroyed() && !win.isVisible()) win.show();
});
// Each Claude account: who it is logged in as, and its models (asked once: it starts a process).
const claudeInfo = new Map<string, Promise<ClaudeAccount>>();
async function claudeAccount(p: Provider, executable: string): Promise<ClaudeAccount> {
  const configDir = claudeDirOf(p.id);
  const auth = await claudeAuth(executable, configDir);
  const base = { id: p.id, name: p.name, email: auth.email, plan: auth.plan, loggedIn: auth.loggedIn, models: [] };
  if (!auth.loggedIn) return base;
  const models = await claudeModels(executable, { configDir }).catch((e) => {
    logError('claude', e);
    return null;
  });
  if (!models) claudeInfo.delete(p.id); // (asked again next time)
  return { ...base, models: models ?? [] };
}
handle('claude:status', [], async () => {
  const executable = findClaude();
  if (!executable) return { installed: false, accounts: [] };
  const accounts = settings.providers.filter((p) => p.type === 'claude' && p.enabled);
  return {
    installed: true,
    accounts: await Promise.all(accounts.map((p) => {
      const known = claudeInfo.get(p.id);
      if (known) return known.then((a) => ({ ...a, name: p.name }));
      const asked = claudeAccount(p, executable);
      claudeInfo.set(p.id, asked);
      return asked;
    })),
  };
});
// The plan's limits of the conversation's account, asked at most once a minute (it starts a process).
// Antigravity: installed or not, and its models (asked once: it starts a process; again after a failure).
let agyInfo: Promise<AntigravityStatus> | null = null;
handle('antigravity:status', [], async () => {
  const executable = findAgy();
  const provider = settings.providers.find((p) => p.type === 'antigravity');
  if (!executable || !provider?.enabled) return { installed: Boolean(executable), enabled: Boolean(provider?.enabled), models: [], error: null };
  agyInfo ??= agyModels(executable).then((r) => {
    if (r.error) agyInfo = null;
    return { installed: true, enabled: true, ...r };
  });
  return agyInfo;
});

const claudeUsageInfo = new Map<string, { at: number; usage: ClaudeUsage }>();
// (an account's, for the settings; else the conversation's)
handle('claude:usage', [optional(isString)], async (account) => {
  const executable = findClaude();
  if (!executable) return null;
  const id = account ?? claudeAccountOf(current().choice);
  const known = claudeUsageInfo.get(id);
  if (known && Date.now() - known.at < 60000) return known.usage;
  const usage = await claudeUsage(executable, { configDir: claudeDirOf(id) }).catch((e) => { logError('claude usage', e); return null; });
  claudeUsageInfo.set(id, { at: Date.now(), usage });
  return usage;
});
// Antigravity's quota for the conversation's model group, by agy's read-only /usage (at most once a minute).
const agyUsageInfo = new Map<string, { at: number; usage: AgyUsage | null }>();
handle('antigravity:usage', [], async () => {
  const executable = findAgy();
  const choice = current().choice;
  if (!executable || choice.engine !== 'antigravity') return null;
  const model = choice.model ?? (await agyInfo)?.models[0]?.value ?? 'gemini';
  const known = agyUsageInfo.get(model);
  if (known && Date.now() - known.at < 60000) return known.usage;
  const usage = await agyUsage(executable, model).catch((e) => { logError('antigravity usage', e); return null; });
  agyUsageInfo.set(model, { at: Date.now(), usage });
  return usage;
});
// Every group's quota, for the settings.
let agyGroupsInfo: { at: number; groups: AgyUsage[] } | null = null;
handle('antigravity:usageGroups', [], async () => {
  const executable = findAgy();
  if (!executable) return [];
  if (agyGroupsInfo && Date.now() - agyGroupsInfo.at < 60000) return agyGroupsInfo.groups;
  const groups = await agyUsageGroups(executable).catch((e) => { logError('antigravity usage', e); return []; });
  agyGroupsInfo = { at: Date.now(), groups };
  return groups;
});
// Another account: its folder takes the user's settings; it logs in next.
handle('claude:addAccount', [], () => {
  const added = addClaudeAccount(settings.providers);
  linkUserSettings(claudeDirOf(added.id)!);
  return { settings: changeProviders(added.providers), id: added.id };
});
// One login at a time: the browser opens on Claude's page; a code it shows comes by claude:loginCode.
let login: ReturnType<typeof claudeLogin> | null = null;
handle('claude:login', [isString], async (id) => {
  const executable = findClaude();
  if (!executable) throw new Error('Claude n’est pas installé sur cette machine.');
  if (!settings.providers.some((p) => p.id === id && p.type === 'claude')) throw new Error('Ce compte Claude n’existe plus.');
  login?.cancel();
  const started = claudeLogin(executable, claudeDirOf(id));
  login = started;
  const ok = await started.done;
  if (login === started) login = null;
  claudeInfo.delete(id);
  claudeUsageInfo.delete(id);
  return ok;
});
handle('claude:loginCode', [isString], (code) => { login?.code(code); });
handle('claude:loginCancel', [], () => { login?.cancel(); });
// The model of the conversation shown. Once it has started, its engine stays: the two
// keep their histories apart.
handle('session:setChoice', [isObject], (patch) => {
  const s = current();
  if (s.started && patch.engine && patch.engine !== s.choice.engine) return publicSettings();
  s.choice = { ...s.choice, ...patch };
  settings.lastChoice = s.choice;
  saveSettings();
  if (s.agent && s.agent.harness === (s.choice.engine ?? 'local')) s.applyConfig();
  if (s.conv) s.save({ touch: false });
  return publicSettings();
});
// The skills for the menu of the input (what /name can call here).
handle('skills:list', [], () => loadSkills(skillDirs(activeCwd(), userSkills())).map(({ name, description, author, origin }) => ({ name, description, author, origin })));
// What is typed in the input of the conversation shown (saved soon, and when the user leaves it).
handle('session:setDraft', [isString], (text) => {
  current().noteDraft(String(text ?? ''));
});
/** The file open in the viewer, as sent by the window: narrowed. */
function viewingOf(v: unknown): Viewing | null {
  const r = rec(v);
  if (!isString(r.path) || !r.path.trim()) return null;
  const vis = list(r.visible).filter(isNumber);
  const sel = rec(r.selection);
  const line = (n: unknown) => (isNumber(n) && n >= 1 ? Math.floor(n) : undefined);
  return {
    path: r.path.slice(0, 500),
    ...(vis.length === 2 ? { visible: [Math.max(1, Math.floor(vis[0])), Math.max(1, Math.floor(vis[1]))] } : {}),
    ...(isString(sel.text) && sel.text.trim() ? { selection: { text: sel.text.slice(0, 20000), start: line(sel.start), end: line(sel.end) } } : {}),
  };
}

// The questionnaire being answered in the conversation shown (null: answered, or given up).
handle('session:setAskDraft', [(v): v is AskDraft | null => v === null || isRecord(v)], (draft) => {
  const s = current();
  const d = rec(draft);
  s.askDraft = draft === null ? null : {
    key: str(d.key).slice(0, 20000),
    answers: list(d.answers).map(rec).map((a) => ({ choices: list(a.choices).filter(isString), other: str(a.other).slice(0, 2000) })),
    step: Math.max(0, Math.floor(isNumber(d.step) ? d.step : 0)),
  };
  if (s.conv) s.save({ touch: false });
});
handle('conversations:open', [isString], (id) => {
  // Already open (maybe still working): shown as it is now.
  const open = sessions.get(id);
  if (open) return sessionView(activate(open));
  const loaded = store.load(id);
  // Conversations saved before rewind points existed: give them some.
  if (migrateLegacy(loaded)) store.save(loaded, { touch: false });
  if (loaded.offProject) fs.mkdirSync(loaded.workspace, { recursive: true });
  else if (loaded.workspace !== settings.workspace) setWorkspace(loaded.workspace);
  const s = new Session({ id: loaded.id, cwd: loaded.workspace, offProject: Boolean(loaded.offProject), conv: loaded });
  const a = s.getAgent();
  a.messages = loaded.messages;
  a.untested = loaded.untested;
  a.taskPlan = loaded.plan ?? null;
  a.memory = loaded.memory ?? [];
  a.memoryShownAt = loaded.memoryShownAt ?? 0;
  a.chapters = loaded.chapters ?? [];
  a.steps = loaded.steps ?? null;
  a.systemPrompt = loaded.systemPrompt ?? null;
  a.checkpoints = loaded.checkpoints ?? [];
  a.archives = loaded.archives ?? [];
  if (a.harness === 'claude') {
    a.sessionId = loaded.claudeSession ?? null;
    a.context = loaded.claudeContext ?? null;
    a.lastUuid = loaded.claudeLast ?? null;
    a.forkAt = loaded.claudeForkAt ?? null;
  }
  if (a.harness === 'claude' || a.harness === 'antigravity') a.preamble = loaded.preamble ?? null;
  if (a.harness === 'antigravity') {
    a.sessionId = loaded.agySession ?? null;
    a.context = loaded.agyContext ?? null;
  }
  a.upgradeReasoning(); // older reasoning blocks -> short notes
  if (loaded.inProgress) {
    // The app stopped during a turn (crash, forced quit): say so, and how to go on.
    loaded.inProgress = false;
    // (a questionnaire left waiting is asked again by the window, where it was left)
    const last = loaded.events.findLast((e) => e.type === 'action_start' && !e.agentId);
    const asking = last?.type === 'action_start' && last.tool === 'ask' && !loaded.events.some((e) => e.type === 'action_end' && e.id === last.id && !e.agentId);
    if (!asking) store.record(loaded, { type: 'notice', text: 'L’app s’est arrêtée pendant ce tour. Le travail est sauvegardé jusqu’ici : « ↻ Reprendre d’ici » sur la dernière action pour continuer, ou envoyez un message.' });
    store.save(loaded, { touch: false });
  }
  return sessionView(activate(s));
});
handle('conversations:rename', [isString, isString], (id, title) => {
  // An open conversation is held in memory and saved after each turn: rename
  // it there too, or the next save would bring the old title back.
  const s = sessions.get(id);
  if (s?.conv) {
    const clean = ConversationStore.cleanTitle(title);
    if (clean) s.conv.title = clean;
    delete s.conv.titleFromDraft;
    store.save(s.conv, { touch: false });
    return s.conv.title;
  }
  return store.rename(id, title);
});
handle('conversations:delete', [isString], (id) => {
  const s = sessions.get(id);
  if (s?.running) throw new Error('Cette conversation est en cours : arrêtez-la d’abord.');
  if (s && s === partner) throw new Error('Cette conversation est affichée à côté d’une autre : fermez-la d’abord.');
  let removed = null;
  try { removed = store.load(id); } catch {}
  if (s) {
    s.resolveApprovals(false);
    sessions.delete(id);
    if (s === active) {
      active = null;
      // The window stays where it was: a new conversation there.
      if (s.offProject) {
        const nid = ConversationStore.newId();
        const dir = path.join(offProjectRoot(), nid);
        fs.mkdirSync(dir, { recursive: true });
        activate(new Session({ id: nid, cwd: dir, offProject: true }));
      } else activate(new Session({ cwd: settings.workspace }));
    }
  }
  store.delete(id);
  fs.rmSync(scratchOf(id), { recursive: true, force: true });
  // Outside any project, the conversation's folder goes with it (only that folder).
  if (removed?.offProject && path.dirname(removed.workspace) === offProjectRoot()) {
    fs.rmSync(removed.workspace, { recursive: true, force: true });
  }
  send('sessions:changed');
});

// Conversations marked as read: no answer left to read, so they go to the finished ones.
handle('conversations:markRead', [isStringArray], (ids) => {
  for (const id of ids) {
    const s = sessions.get(id);
    if (s) {
      s.finished = false;
      if (s.unread && s.conv) {
        s.conv.unread = 0;
        store.save(s.conv, { touch: false });
      }
      s.unread = 0;
      continue;
    }
    try {
      const conv = store.load(id);
      if (conv.unread) {
        conv.unread = 0;
        store.save(conv, { touch: false });
      }
    } catch {}
  }
  send('sessions:changed');
});

// A project removed from the app: its conversations are deleted and it leaves the
// lists. Its folder and files on disk are not touched.
handle('project:delete', [isString], (dir) => {
  const ids = store.listAll().filter((c) => !c.offProject && c.workspace === dir).map((c) => c.id);
  if (ids.some((id) => sessions.get(id)?.running)) throw new Error('Une conversation de ce projet est en cours : arrêtez-la d’abord.');
  let shownHere = false;
  for (const s of [...sessions.values()]) {
    if (s.offProject || s.cwd !== dir) continue;
    if (s.running) throw new Error('Une conversation de ce projet est en cours : arrêtez-la d’abord.');
    s.resolveApprovals(false);
    sessions.delete(s.key);
    if (s === active) shownHere = true;
    if (s === partner) partner = null;
  }
  for (const id of ids) {
    store.delete(id);
    fs.rmSync(scratchOf(id), { recursive: true, force: true });
  }
  settings.recent = (settings.recent || []).filter((d) => d !== dir);
  settings.projectIcons = { ...settings.projectIcons };
  delete settings.projectIcons[dir];
  settings.projectNames = { ...settings.projectNames };
  delete settings.projectNames[dir];
  settings.hiddenProjects = settings.hiddenProjects.filter((d) => d !== dir);
  settings.projectOrder = settings.projectOrder.filter((d) => d !== dir);
  if (settings.workspace === dir) settings.workspace = settings.recent[0] || '';
  saveSettings();
  if (shownHere) {
    // The window was in that project: a new conversation elsewhere (outside projects if none is left).
    active = null;
    if (settings.workspace) activate(new Session({ cwd: settings.workspace }));
    else {
      const id = ConversationStore.newId();
      const cwd = path.join(offProjectRoot(), id);
      fs.mkdirSync(cwd, { recursive: true });
      activate(new Session({ id, cwd, offProject: true }));
    }
  }
  send('sessions:changed');
  return publicSettings();
});

// The conversation's memory, seen and edited by the user.
handle('memory:get', [], () => (activeCwd() ? current().getAgent().memory : []));
handle('memory:set', [isArray], (notes) => {
  const s = current();
  const a = s.localAgent();
  if (a.running) throw new Error('L’agent est en cours d’exécution.');
  a.setMemory(notes); // (its 'memory' event is recorded with the conversation)
  s.save();
  return a.memory;
});

// Steps the agent does before and after answering, set per conversation.
handle('steps:get', [], () => (activeCwd() ? current().getAgent().steps : null));
handle('steps:set', [isObject], (steps) => {
  const s = current();
  const a = s.getAgent();
  const clean = {
    before: String(steps?.before ?? '').trim().slice(0, 2000),
    after: String(steps?.after ?? '').trim().slice(0, 2000),
    afterOnlyIfChanged: Boolean(steps?.afterOnlyIfChanged),
    triage: steps?.triage !== false, // the assessment before acting: on by default
  };
  a.steps = clean.before || clean.after || !clean.triage ? clean : null;
  s.save();
  return a.steps;
});

handle('prompt:get', [], async () => {
  const a = current().getAgent();
  if (a.harness !== 'local') return null; // (the Claude and Antigravity harnesses have their own, a notebook none)
  return { default: await a.defaultSystemPrompt(), custom: a.systemPrompt, running: a.running };
});
handle('prompt:set', [orNull(isString)], async (text) => {
  const s = current();
  const a = s.localAgent();
  const def = await a.defaultSystemPrompt();
  a.systemPrompt = text == null || text.trim() === def.trim() ? null : text;
  if (s.conv) {
    s.conv.systemPrompt = a.systemPrompt;
    store.save(s.conv);
  }
  return { default: def, custom: a.systemPrompt, running: a.running };
});

handle('tor:status', [], () => torStatus(settings.config).catch((e) => ({ state: 'off', detail: errorMessage(e) })));
handle('tor:newnym', [], async () => {
  const proxy = await findTorProxy(settings.config.torProxy);
  return { ok: proxy ? await newCircuits(proxy) : false };
});
handle('tor:check', [], async () => {
  try {
    return { ok: true, ...(await checkTor(settings.config.torProxy)) };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
});
handle('context:get', [], async () => {
  if (!activeCwd()) return null;
  return current().getAgent().contextStats();
});
handle('context:compact', [], async () => {
  const s = current();
  const a = s.getAgent();
  if (a.running) throw new Error('L’agent est en cours d’exécution.');
  if (!a.messages.length) return { compacted: false, reason: 'La conversation est vide.' };
  if (a.harness !== 'local') throw new Error(LOCAL_ONLY);
  const r = await a.compact();
  s.save();
  return r;
});

// A project of the list, or null: back to the conversation's.
handle('files:observe', [(v: unknown): v is string | null => v === null || isString(v)], (dir) => {
  const known = dir && (settings.recent.includes(dir) || dir === settings.workspace || store.listAll().some((c) => c.workspace === dir && !c.offProject));
  observed = known && dir !== activeCwd() ? dir : null;
});
handle('files:list', [optional(isString)], (rel) => listDir(viewCwd(), rel, viewScratch()));
handle('files:read', [isString], (rel) => readFileForViewer(viewCwd(), rel, viewScratch()));
// (`.poney/…`: the conversation's private folder, where the files attached from elsewhere are)
handle('files:image', [isString], (src) => {
  const s = current();
  const inScratch = /^\.poney\/./.test(src) ? path.join(scratchOf(s.key), ...src.slice(7).split('/')) : null;
  return readImage(s.cwd || null, inScratch ?? src);
});
// An image of an answer, saved where the user says (Downloads by default).
handle('files:saveImage', [isString], async (src) => {
  const file = imagePath(current().cwd || null, src);
  if (!file || !fs.existsSync(file)) throw new Error('Image introuvable.');
  const options = { defaultPath: path.join(app.getPath('downloads'), path.basename(file)) };
  const r = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
  if (r.canceled || !r.filePath) return null;
  await fs.promises.copyFile(file, r.filePath);
  return r.filePath;
});
// Where the pointer is, in the window's page: the page's own events miss some moves (over the
// bar that moves the window, or what is drawn again under the pointer).
handle('window:cursor', [], () => {
  if (!win || win.isDestroyed()) return null;
  const p = screen.getCursorScreenPoint();
  const b = win.getContentBounds();
  const zoom = win.webContents.getZoomFactor(); // (⌘+: the page's pixels are larger)
  return { x: (p.x - b.x) / zoom, y: (p.y - b.y) / zoom };
});
// (the page's own clipboard wants it focused)
handle('clipboard:write', [isString], (text) => clipboard.writeText(text));
// An answer of the agent, saved as Markdown where the user says (Downloads by default).
handle('files:saveText', [isString, isString], async (text, name) => {
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'Réponse';
  const options = { defaultPath: path.join(app.getPath('downloads'), `${base}.md`), filters: [{ name: 'Markdown', extensions: ['md'] }] };
  const r = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
  if (r.canceled || !r.filePath) return null;
  await fs.promises.writeFile(r.filePath, text.endsWith('\n') ? text : `${text}\n`);
  return r.filePath;
});
handle('files:saveAs', [isString, isString], async (text, name) => {
  const folder = resolveInside(viewCwd(), '.', viewScratch()).abs;
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'Texte.txt';
  const options = { defaultPath: path.join(folder, base), filters: [{ name: 'Texte', extensions: ['txt', 'md'] }, { name: 'Tous les fichiers', extensions: ['*'] }] };
  const r = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
  if (r.canceled || !r.filePath) return null;
  await fs.promises.writeFile(r.filePath, text);
  const rel = path.relative(folder, r.filePath);
  return { path: r.filePath, rel: rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null };
});
// Into a folder of the files panel: an image of an answer (copied), files from the Finder (moved).
const intoFolder = (rel: string) => {
  const dir = resolveInside(viewCwd(), rel || '.', viewScratch());
  if (!fs.statSync(dir.abs).isDirectory()) throw new Error('Ce n’est pas un dossier.');
  return dir;
};
const joinRel = (dir: string, name: string) => (dir === '.' ? name : `${dir}/${name}`);
handle('files:imageInto', [isString, isString], async (src, rel) => {
  const file = imagePath(current().cwd || null, src);
  if (!file || !fs.existsSync(file)) throw new Error('Image introuvable.');
  const dir = intoFolder(rel);
  return (await bringInto([file], dir.abs)).map((n) => joinRel(dir.rel, n));
});
handle('files:moveInto', [isStringArray, isString], async (paths, rel) => {
  const dir = intoFolder(rel);
  return (await bringInto(paths.filter((p) => path.isAbsolute(p)), dir.abs, { move: true })).map((n) => joinRel(dir.rel, n));
});
// Files of the tree moved into another of its folders (a name taken gets a number).
handle('files:move', [isStringArray, isString], async (rels, rel) => {
  const dir = intoFolder(rel);
  return (await bringInto(rels.map((r) => resolveInside(viewCwd(), r, viewScratch()).abs), dir.abs, { move: true })).map((n) => joinRel(dir.rel, n));
});
// Files attached to the message: from the Finder, copied into the conversation's private folder (the
// original can move or change, the copy stays); from the project or that folder, named where they are.
// They are named in the project, or `.poney/…` (an absolute path for a file the Finder gave in no folder of them).
const attachFiles = async (paths: string[], rels: string[]) => {
  const s = current();
  const scratch = scratchOf(s.key);
  const under = (dir: string, abs: string) => { const r = path.relative(dir, abs); return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : null; };
  const ref = (abs: string) => {
    const inScratch = under(scratch, abs);
    if (inScratch !== null) return `.poney/${inScratch.split(path.sep).join('/')}`; // (Claude and Antigravity get the absolute path)
    return s.cwd ? under(s.cwd, abs)?.split(path.sep).join('/') ?? abs : abs;
  };
  const named = (abs: string) => ({ name: path.basename(abs), ref: ref(abs) });
  const inside = paths.filter((p) => path.isAbsolute(p) && s.cwd && under(s.cwd, p) !== null);
  const outside = paths.filter((p) => path.isAbsolute(p) && !inside.includes(p));
  const out = [...inside.map(named), ...rels.map((r) => named(resolveInside(viewCwd(), r, viewScratch()).abs))];
  if (outside.length) {
    await fs.promises.mkdir(scratch, { recursive: true });
    out.push(...(await bringInto(outside, scratch)).map((n) => named(path.join(scratch, n))));
  }
  return out;
};
handle('files:attach', [isStringArray, isStringArray], attachFiles);
// The project's files, for @ in the input (git's list when there is one: what it ignores stays out).
handle('files:all', [], async () => {
  const cwd = viewCwd();
  return cwd ? projectFiles(cwd, '.', IGNORED_DIRS) : [];
});
// Pasted into the input: an image, or a text too long for the box, as a file of the private folder.
const isData = (v: unknown): v is string | Uint8Array => typeof v === 'string' || v instanceof Uint8Array;
handle('files:attachData', [isString, isData], async (name, data) => {
  const scratch = scratchOf(current().key);
  await fs.promises.mkdir(scratch, { recursive: true });
  const free = await freeName(scratch, path.basename(name).replace(/[\\/:]/g, '-') || 'fichier');
  await fs.promises.writeFile(path.join(scratch, free), data);
  return { name: free, ref: `.poney/${free}` };
});

handle('files:attachPick', [], async () => {
  const r = await pickFrom({ title: 'Joindre des fichiers', properties: ['openFile', 'multiSelections'] });
  return r.canceled ? [] : attachFiles(r.filePaths, []);
});
handle('files:openExternal', [isString], (rel) => shell.openPath(resolveInside(viewCwd(), rel, viewScratch()).abs));
// (an absolute path: a file outside the project, opened from a link of an answer; only shown in its folder)
handle('files:reveal', [isString], (rel) => shell.showItemInFolder(path.isAbsolute(rel) ? rel : resolveInside(viewCwd(), rel, viewScratch()).abs));
// A file renamed in its folder, or put in the trash; busy: an agent works in the project meanwhile.
handle('files:busy', [], () => [...sessions.values()].some((x) => x.running && x.cwd === viewCwd()));
handle('files:rename', [isString, isString], async (rel, name) => {
  const clean = name.trim();
  if (!clean || clean === '.' || clean === '..' || /[\\/]/.test(clean)) throw new Error('Nom de fichier invalide.');
  const from = resolveInside(viewCwd(), rel, viewScratch());
  const to = resolveInside(viewCwd(), path.join(path.dirname(from.rel), clean), viewScratch());
  if (to.abs === from.abs) return from.rel;
  if (fs.existsSync(to.abs) && to.abs.toLowerCase() !== from.abs.toLowerCase()) throw new Error(`« ${clean} » existe déjà dans ce dossier.`);
  await fs.promises.rename(from.abs, to.abs);
  return to.rel;
});
// A new folder in a folder of the project, under a free name: the renderer has it renamed next.
handle('files:mkdir', [isString], async (rel) => {
  const dir = intoFolder(rel);
  const name = await freeName(dir.abs, 'Nouveau dossier');
  await fs.promises.mkdir(path.join(dir.abs, name));
  return joinRel(dir.rel, name);
});
// A new empty file in a folder of the project, under a free name: the renderer has it renamed next.
handle('files:create', [isString], async (rel) => {
  const dir = intoFolder(rel);
  const name = await freeName(dir.abs, 'nouveau fichier.txt');
  await fs.promises.writeFile(path.join(dir.abs, name), '', { flag: 'wx' });
  return joinRel(dir.rel, name);
});
// A text file edited in the viewer.
handle('files:write', [isString, isString], async (rel, text) => {
  await fs.promises.writeFile(resolveInside(viewCwd(), rel, viewScratch()).abs, text);
});
handle('files:trash', [isString], (rel) => shell.trashItem(resolveInside(viewCwd(), rel, viewScratch()).abs));
handle('app:desktop', [], () => app.getPath('desktop'));
const openerIcons = new Map<string, Promise<string>>();
const withIcon = async (a: OpeningApp) => {
  let icon = openerIcons.get(a.path);
  if (!icon) openerIcons.set(a.path, icon = nativeImage.createThumbnailFromPath(a.path, { width: 32, height: 32 }).then((i) => i.toDataURL(), () => ''));
  return { ...a, icon: await icon };
};
handle('files:apps', [isString], async (rel) => {
  const apps = await appsToOpen(resolveInside(viewCwd(), rel, viewScratch()).abs).catch(() => ({ default: null, others: [] }));
  return { default: apps.default && await withIcon(apps.default), others: await Promise.all(apps.others.map(withIcon)) };
});
handle('files:openWith', [isString, orNull(isString)], async (rel, chosen) => {
  const abs = resolveInside(viewCwd(), rel, viewScratch()).abs;
  let appPath = chosen;
  if (!appPath) {
    const r = await pickFrom({ title: 'Ouvrir avec…', defaultPath: '/Applications', properties: ['openFile'], filters: [{ name: 'Applications', extensions: ['app'] }] });
    if (r.canceled || !r.filePaths[0]) return;
    appPath = r.filePaths[0];
  }
  await openWith(abs, appPath);
});
// (git goes through the network like a terminal command: the same Tor setting; the saved tokens answer it)
const gitEnv = async () => ({
  ...settings.config.torEnabled && settings.config.torShell ? proxyEnv(await requireTor(settings.config.torProxy)) : {},
  ...credentialEnv(savedTokens()),
});
// The scripts of the project shown (package.json), and the processes they started, in any project.
const scripts = new ScriptRunner();
scripts.on('changed', () => send('scripts:changed'));
scripts.on('output', (id, text) => send('scripts:output', { id, text }));
handle('scripts:list', [], () => readScripts(viewCwd()));
handle('scripts:run', [isString], (name) => scripts.run(viewCwd(), name));
handle('scripts:processes', [], () => scripts.list());
handle('scripts:log', [isNumber], (id) => scripts.log(id));
handle('scripts:stop', [isNumber], (id) => scripts.stop(id));
handle('scripts:dismiss', [isNumber], (id) => scripts.dismiss(id));
// The browser panel: tabs of web pages per project, made by the window; each conversation's harness drives one through MCP.
const browsers = new ElectronBrowsers({
  ensure: (key) => send('browser:ensure', key),
  used: (key, url) => send('browser:used', { key, url }),
});
// The knowledge base: each notebook asked in its own page, a tab of the browser panel the window makes.
const knowledge = new Knowledge({
  notebooks: () => notebooksOf(settings.config.notebooks),
  page: async (notebook, conversation) => {
    const key = notebookKey(notebook.id, conversation);
    const wc = await browsers.page(key);
    browsers.used(key, wc.getURL());
    return { run: (code) => browsers.run(wc, code), load: (url) => wc.loadURL(url).catch(() => {}) }; // (a load cut short by a redirection: looked at after)
  },
});
const notebookSession = () => electronSession.fromPartition(NOTEBOOK_PARTITION);
handle('notebooks:signedIn', [], async () => (await notebookSession().cookies.get({ url: 'https://notebook.google.com/', name: 'SID' })).length > 0);
handle('notebooks:signOut', [], () => notebookSession().clearStorageData());
handle('notebooks:check', [isString], (id) => {
  const notebook = knowledge.notebooks().find((n) => n.id === id);
  if (!notebook) throw new Error('Ce notebook n’est plus dans la base de connaissances.');
  return knowledge.check(notebook, '');
});
let browserServer: BrowserServer | null = null;
// Antigravity reads MCP servers only from its global configuration: there, a server "poney" starts the bridge
// (src/browser-bridge.ts) with this Electron as Node; Poney gives it the conversation's address when it runs agy.
const AGY_MCP = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
const agyRun = (args: string[]) => new Promise<void>((resolve, reject) => {
  const agy = findAgy();
  if (!agy) return reject(new Error('agy n’est pas installé.'));
  execFile(agy, args, { timeout: 30_000 }, (error, _out, err) => (error ? reject(new Error(String(err).trim() || errorMessage(error))) : resolve()));
});
async function syncAgyBrowser() {
  if (!findAgy()) return;
  let entry: Record<string, unknown> = {};
  try { entry = rec(rec(rec(parseJson(fs.readFileSync(AGY_MCP, 'utf8'))).mcpServers).poney); } catch {}
  const bridge = path.join(here, 'browser-bridge.js');
  const ours = list(entry.args).some((a) => str(a).endsWith('browser-bridge.js'));
  if (!settings.config.agyBrowser) {
    if (ours) await agyRun(['mcp', 'remove', 'poney']);
    return;
  }
  if (str(entry.command) === process.execPath && list(entry.args).length === 1 && str(list(entry.args)[0]) === bridge && str(rec(entry.env).ELECTRON_RUN_AS_NODE) === '1') return;
  await agyRun(['mcp', 'add', '--env', 'ELECTRON_RUN_AS_NODE=1', 'poney', process.execPath, bridge]); // (where Poney is now: it may have moved)
}
handle('browser:attach', [isString, isNumber], (key, id) => browsers.attach(key, id));
handle('browser:external', [isString], (url) => { if (/^https?:\/\//i.test(url)) void shell.openExternal(url); });
handle('pdf:page', [isNumber], (id) => {
  const wc = webContents.fromId(id);
  return wc?.session === electronSession.fromPartition(PDF_PARTITION) ? pdfPage(wc) : 1;
});
// (a server's address, as its output gave it: on this machine only)
handle('scripts:openUrl', [isString], (url) => { if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1?\]|[\w.-]+\.local)(:\d+)?(\/|$)/i.test(url)) void shell.openExternal(url); });
handle('git:status', [], () => gitStatus(viewCwd()));
handle('git:fileStates', [], () => gitFileStates(viewCwd()));
handle('git:diff', [isString, optional(isObject)], (file, opts) => gitDiff(viewCwd(), file, opts));
handle('git:fetch', [], async () => gitFetch(viewCwd(), await gitEnv()));
handle('git:branches', [], () => viewCwd() ? gitBranches(viewCwd()) : { current: null, local: [], remote: [] });
handle('git:switch', [isString], (name) => gitSwitch(viewCwd(), name));
handle('git:createBranch', [isString], (name) => gitCreateBranch(viewCwd(), name));
handle('git:sync', [], async () => gitSync(viewCwd(), await gitEnv()));
handle('git:connect', [isString], async (url) => gitConnect(viewCwd(), url, await gitEnv()));
handle('git:remote', [nullable(isString)], (dir) => gitRemote(dir));
handle('git:setRemote', [isString, isString], async (dir, url) => gitChangeRemote(dir, url, await gitEnv()));
handle('git:removeRemote', [isString], (dir) => gitRemoveRemote(dir));
handle('git:clone', [isString, isString], async (url, parent) => {
  if (!path.isAbsolute(parent) || !fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Choisissez un emplacement existant.');
  return gitClone(parent, url, await gitEnv());
});
handle('dialog:folder', [orNull(isString)], async (from) => {
  const r = await pickFrom({ properties: ['openDirectory', 'createDirectory'], defaultPath: from || os.homedir() });
  return r.canceled ? null : r.filePaths[0] ?? null;
});

// ---------- remote repositories: tokens ----------
// The tokens are encrypted by the system, in a file of their own: the settings go to the
// interface, they never do. Git gets them for the addresses they were given for.
type SavedToken = RemoteToken & { id: string };
const tokensFile = () => path.join(app.getPath('userData'), 'remote-tokens');
const legacyGithubFile = () => path.join(app.getPath('userData'), 'github-token');
const decrypt = (file: string) => {
  try {
    return safeStorage.decryptString(fs.readFileSync(file));
  } catch {
    return null;
  }
};
const writeTokens = (tokens: SavedToken[]) => fs.writeFileSync(tokensFile(), safeStorage.encryptString(JSON.stringify(tokens)), { mode: 0o600 });
function savedTokens(): SavedToken[] {
  const text = decrypt(tokensFile());
  if (text === null) {
    const old = decrypt(legacyGithubFile()); // (the single GitHub token of before)
    if (!old) return [];
    const tokens = [{ id: 'github', url: 'https://github.com', user: 'x-access-token', token: old }];
    writeTokens(tokens);
    fs.rmSync(legacyGithubFile(), { force: true });
    return tokens;
  }
  return list(parseJson(text)).filter(isRecord).map((t) => ({ id: str(t.id), url: str(t.url), user: str(t.user), token: str(t.token) })).filter((t) => t.id && t.url && t.token);
}
const githubToken = () => savedTokens().find((t) => isGithub(t.url))?.token ?? '';
// (a token checked with GitHub goes through this process, which no proxy covers)
const noDirectGithub = () => settings.config.torEnabled && settings.config.torShell;
async function remotesStatus() {
  const env = await gitEnv().catch(() => ({}));
  const gh = await readyGh();
  const account = (o: { gh?: string; token?: string }) => githubAccount({ ...o, env }).catch(() => null);
  return {
    ghInstalled: Boolean(findGh()),
    gh: gh ? await account({ gh }) ?? '?' : null, // (logged in: its account, if it answers)
    tokens: await Promise.all(savedTokens().map(async (t) => ({
      id: t.id, url: t.url, user: t.user,
      account: isGithub(t.url) && !noDirectGithub() ? await account({ token: t.token }) : null,
    }))),
    canSave: safeStorage.isEncryptionAvailable(),
  };
}
handle('remotes:status', [], remotesStatus);
handle('github:openTokenPage', [], () => shell.openExternal(GITHUB_TOKEN_PAGE));
handle('remotes:addToken', [isObject], async ({ url, token, user }) => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Le chiffrement du système n’est pas disponible : le jeton ne peut pas être enregistré.');
  const where = tokenUrl(String(url ?? ''));
  if (!where) throw new Error('Indiquez l’adresse du service, par exemple https://gitlab.com.');
  const clean = String(token ?? '').trim();
  if (!clean) throw new Error('Collez un jeton.');
  if (isGithub(where)) {
    if (noDirectGithub()) throw new Error('Un jeton GitHub ne peut pas être vérifié à travers Tor : utilisez gh.');
    await githubAccount({ token: clean });
  }
  const name = String(user ?? '').trim() || (isGithub(where) ? 'x-access-token' : 'oauth2');
  writeTokens([...savedTokens(), { id: crypto.randomUUID(), url: where, user: name, token: clean }]);
  return remotesStatus();
});
handle('remotes:removeToken', [isString], (id) => {
  writeTokens(savedTokens().filter((t) => t.id !== id));
  return remotesStatus();
});
handle('git:createGithub', [isObject], async ({ name, isPrivate, token }) => {
  const env = await gitEnv();
  const gh = await readyGh();
  if (!gh && noDirectGithub()) throw new Error('La création sur GitHub avec un jeton ne passe pas par Tor : installez gh, ou raccordez un dépôt existant.');
  const url = await createGithubRepo({ name, isPrivate, gh, token: token || githubToken(), env });
  await gitConnect(viewCwd(), url, env, { keep: true });
});
handle('agent:approve', [isObject], ({ id, ok, always, reason, answers }) => {
  if (always) {
    settings.config.approval = 'auto';
    saveSettings();
    for (const s of sessions.values()) if (s.agent) s.applyConfig();
  }
  // (the approval may belong to any session: the one the window works in first, as ids are each agent's own)
  for (const s of new Set([...(active ? [active] : []), ...sessions.values()])) {
    const p = s.approvals.get(id);
    if (!p) continue;
    // (a questionnaire's answers are narrowed by the agent, against its questions)
    if (p.req.questions) s.askDraft = null;
    if (p.req.questions) p.resolve(ok ? { ok: true, answers: list(answers).map(rec).map((a) => ({ choices: list(a.choices).filter(isString), other: str(a.other) })) } : false);
    else p.resolve(!ok && reason?.trim() ? { ok: false, reason: String(reason).slice(0, 2000) } : ok);
    s.approvals.delete(id);
    send('sessions:changed');
    break;
  }
  updateBadge();
  return publicSettings();
});

function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize; // (a smaller screen: the window fits it)
  const window = new BrowserWindow({
    icon: path.join(here, '..', 'assets', 'icon-square.png'), // taskbar (Windows, Linux)
    width: Math.min(1600, area.width),
    height: Math.min(900, area.height),
    minWidth: 1200, // (the two sidebars' deck, the conversation and a side panel, without squeezing them)
    minHeight: 500,
    title: 'Poney',
    backgroundColor: '#14161a',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 18 }, // (centered on the top bar's buttons)
    show: false, // (shown at its first paint: the splash, until the conversations are drawn)
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // (the browser panel's pages; see will-attach-webview)
    },
  });
  win = window;
  // A page of the browser panel: in its own partition, without Node, with only Poney's script for the selection.
  // Or a PDF of the file viewer: that file alone, in a partition of its own.
  window.webContents.on('will-attach-webview', (e, prefs, params) => {
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    if (params.partition === PDF_PARTITION && isPdfFile(params.src ?? '')) return void delete prefs.preload;
    if ((params.partition !== BROWSER_PARTITION && params.partition !== NOTEBOOK_PARTITION) || !/^(https?:|about:blank)/.test(params.src || 'about:blank')) return e.preventDefault();
    prefs.preload = path.join(here, 'browser-preload.cjs');
    prefs.backgroundThrottling = false; // (a harness drives it while the panel is closed)
  });
  window.loadFile(path.join(here, 'renderer', 'index.html'));
  window.once('ready-to-show', () => window.show());
  // (a page slower than that is shown all the same, as it draws)
  const fallback = setTimeout(() => { if (!window.isDestroyed()) window.show(); }, 3000);
  window.once('show', () => clearTimeout(fallback));
  // The window's page crashed or froze: the agent (here) goes on; save, and give a fresh page.
  window.webContents.on('render-process-gone', (_, details) => {
    logError('render-process-gone', details);
    saveAll();
    if (details.reason !== 'clean-exit' && win && !win.isDestroyed()) win.reload();
  });
  // Back to the window: what it shows is seen.
  window.on('focus', () => { for (const s of [active, partner]) if (s) clearNotifications(s.key); });
  window.on('unresponsive', () => {
    logError('unresponsive', 'window not responding');
    saveAll();
  });
  window.webContents.on('console-message', (_, level, message, line, source) => {
    if (level >= 3) logError('renderer', `${message} (${source}:${line})`);
  });
  // Right click on text (a selection, the input): the window draws its own menu,
  // with the spelling suggestions only this side knows.
  // Three fingers (macOS, when the system's "Swipe between pages" allows them): one sidebar or the other.
  window.on('swipe', (_, direction) => {
    if (direction === 'left' || direction === 'right') send('ui:swipe', direction);
  });
  window.webContents.on('context-menu', (_, p) => send('ui:contextMenu', {
    x: p.x, y: p.y, isEditable: p.isEditable, selectionText: p.selectionText,
    misspelledWord: p.misspelledWord, suggestions: p.dictionarySuggestions, editFlags: p.editFlags,
  }));
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  return window;
}

/** The browser panel's pages: no permission given to the sites (camera, notifications…), new windows opened in a tab. */
function setupBrowserPartition() {
  const pdfs = electronSession.fromPartition(PDF_PARTITION);
  for (const ses of [electronSession.fromPartition(BROWSER_PARTITION), notebookSession(), pdfs]) {
    ses.setPermissionRequestHandler((_wc, permission, done) => done(permission === 'fullscreen' || permission === 'clipboard-sanitized-write'));
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen' || permission === 'clipboard-sanitized-write');
  }
  app.on('web-contents-created', (_, wc) => {
    if (wc.getType() !== 'webview') return;
    // ⌘F in a page: Poney's search bar (the keys typed in a page never reach the window).
    wc.on('before-input-event', (e, input) => {
      const mod = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
      if (input.type !== 'keyDown' || !mod || input.shift || input.alt || input.key.toLowerCase() !== 'f') return;
      e.preventDefault();
      send('browser:find', wc.id);
    });
    const isPdf = wc.session === pdfs;
    wc.on('will-navigate', (e, url) => {
      if (isPdf || !/^(https?|about|data|blob):/i.test(url)) e.preventDefault(); // (no file:// from a page)
      if (isPdf && /^https?:/i.test(url)) send('browser:open', { id: wc.id, url, behind: false }); // (a link of a PDF: in a tab beside it)
    });
    // (a selection ends where the pointer is: the button to quote it goes there)
    if (isPdf) watchPdf(wc, (selection) => {
      if (!win || win.isDestroyed()) return;
      const at = screen.getCursorScreenPoint();
      const { x, y } = win.getContentBounds();
      send('pdf:selection', { id: wc.id, ...selection, x: at.x - x, y: at.y - y });
    });
    wc.setWindowOpenHandler(({ url, disposition }) => {
      // (opened by a harness: in place, the page it drives being the one it sees)
      if (/^https?:/i.test(url)) {
        if (browsers.driven(wc.id) && wc.session !== notebookSession()) void wc.loadURL(url);
        else send('browser:open', { id: wc.id, url, behind: disposition === 'background-tab' });
      }
      return { action: 'deny' };
    });
  });
}

/** Electron's default menus, plus the settings and the renaming; ⌘R is the renaming, not a reload. */
function appMenu() {
  const toWindow = (channel: string) => () => {
    if (win && !win.isDestroyed()) return void send(channel);
    win = createWindow();
    win.webContents.once('did-finish-load', () => send(channel));
  };
  const mac = process.platform === 'darwin';
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(mac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Réglages…', accelerator: 'Cmd+,', click: toWindow('ui:openSettings') },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    } satisfies Electron.MenuItemConstructorOptions] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { label: 'Conversation', submenu: [
      { label: 'Renommer', accelerator: 'CmdOrCtrl+R', click: toWindow('ui:renameConversation') },
      // (in the menu for the PDFs: their viewer's keys reach neither the window nor the page it is in)
      { label: 'Rechercher…', accelerator: 'CmdOrCtrl+F', click: toWindow('ui:find') },
    ] },
    {
      label: 'View',
      submenu: [
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
    { role: 'help' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') app.dock?.setIcon(path.join(here, '..', 'assets', 'icon.png'));
  appMenu();
  loadSettings();
  settings.providers = loadProviders(settings.providers, settings.config);
  startEngine();
  nativeTheme.themeSource = settings.config.theme;
  store = new ConversationStore(path.join(app.getPath('userData'), 'conversations'));
  pruneOffProject();
  setupBrowserPartition();
  syncAgyBrowser().catch((e) => logError('agy browser', e));
  startBrowserServer(browsers, { knowledge }).then((server) => {
    browserServer = server;
    // (to drive it from a test instance: PONEY_BROWSER_DEBUG=1 prints the address and token of a conversation "<key>")
    if (process.env.PONEY_BROWSER_DEBUG) console.log('browser-mcp', JSON.stringify(server.endpoint('<key>')));
  }, (e) => logError('browser server', e));
  createWindow();
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});
app.on('before-quit', () => { saveAll(); scripts.stopAll(); }); // (the servers started from the app go with it)
// The models are stopped and their caches saved before the app goes.
let engineStopped = false;
app.on('will-quit', (e) => {
  if (engineStopped || !engine?.status().length) return;
  e.preventDefault();
  engine.shutdown().finally(() => {
    engineStopped = true;
    app.quit();
  });
});
// Ctrl-C in the terminal, kill: Electron quits without 'before-quit'.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(sig, () => {
    saveAll();
    engine?.kill();
    scripts.stopAll();
    app.exit(0);
  });
}
process.on('uncaughtException', (e) => {
  logError('uncaughtException', e);
  saveAll();
  send('agent:event', { type: 'error', message: `Erreur interne (détails dans logs/main.log) : ${errorMessage(e)}` });
});
process.on('unhandledRejection', (e) => logError('unhandledRejection', e));
app.on('window-all-closed', () => {
  for (const s of sessions.values()) s.agent?.stop();
  if (process.platform !== 'darwin') app.quit();
});
