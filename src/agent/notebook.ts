// A notebook of the knowledge base as the model of a conversation: each message is asked to it as is, and its
// answer shown. Nothing of Poney's harness runs here (no prompt, tools, files nor memory): a Gemini Notebook only
// answers from its sources. What was said before is in the notebook's own chat, which Google keeps.
import { EventEmitter } from 'node:events';
import { SOURCES_TITLE } from '../notebooks.ts';
import { errorMessage } from '../unknown.ts';
import type { AgentEvent, Checkpoint, Choice, Config, ContextStats, Message, Plan, Steps, TurnStats } from '../types.ts';

/** An error of the knowledge base, said to the agents in English, in the words of the interface. */
export function notebookError(message: string): string {
  const said: [RegExp, string][] = [
    [/not signed in to Google/, 'Poney n’est pas connecté à Google : connectez-vous dans Réglages › Base de connaissances.'],
    [/cannot be opened/, 'Ce notebook ne s’ouvre pas : il a été supprimé, ou le compte Google connecté n’y a pas accès.'],
    [/did not get ready/, 'La page du notebook ne répond pas : une réponse y est peut-être encore en cours, ou Google l’a modifiée.'],
    [/did not take the question/, 'Le notebook n’a pas pris la question : il n’a peut-être encore aucune source.'],
    [/did not finish its answer/, 'Le notebook n’a pas terminé sa réponse à temps.'],
    [/No notebook named|knowledge base is empty/, 'Ce notebook n’est plus dans la base de connaissances.'],
  ];
  const cut = /stopped before the end of its answer\.(?: What it wrote:\n([\s\S]*))?/.exec(message);
  if (cut) return `Le notebook s’est arrêté avant la fin de sa réponse.${cut[1] ? ` Ce qu’il a écrit :\n${cut[1]}` : ''}`;
  return said.find(([re]) => re.test(message))?.[1] ?? message;
}

let nextId = Date.now();

export class NotebookAgent extends EventEmitter<{ event: [AgentEvent] }> {
  readonly harness = 'notebook';
  cwd: string;
  ask: (notebook: string, question: string, signal: AbortSignal) => Promise<string>;
  choice: Choice; // (its model: the notebook's id)
  config: Partial<Config>;
  private asking: AbortController | null;
  // (what the app reads from any agent: only the messages and their rewind points are used here)
  sessionId: null;
  context: ContextStats | null;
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

  constructor({ cwd, ask }: { cwd: string; ask: NotebookAgent['ask'] }) {
    super();
    this.cwd = cwd;
    this.ask = ask;
    this.choice = {};
    this.config = {};
    this.asking = null;
    this.sessionId = null;
    this.context = null;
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
  }

  get running() { return this.asking !== null; }
  stop() { this.asking?.abort(); }
  reset() { this.stop(); }
  upgradeReasoning() {}
  contextStats() { return null; }

  /** Back to before a message, in Poney: the notebook's chat cannot be cut, it keeps what was said. */
  rewind(turnId: string, _recap?: string): void {
    const i = this.checkpoints.findIndex((c) => c.turnId === turnId);
    if (i < 0) return;
    this.messages = this.messages.slice(0, this.checkpoints[i].length ?? this.messages.length);
    this.checkpoints = this.checkpoints.slice(0, i);
  }

  async send(text: string, { turnId }: { turnId?: string } = {}): Promise<void> {
    if (this.asking) throw new Error('L’agent est déjà en cours d’exécution.');
    const asking = this.asking = new AbortController();
    const started = Date.now();
    this.emit('event', { type: 'turn_start' });
    if (turnId) this.checkpoints.push({ turnId, length: this.messages.length });
    this.messages.push({ role: 'user', content: text });
    const id = nextId++;
    this.emit('event', { type: 'assistant_start', id });
    this.emit('event', { type: 'model_status', id, text: 'Le notebook consulte ses sources…' });
    let reason = 'done';
    let answer = '';
    try {
      const notebook = this.choice.model;
      if (!notebook) throw new Error('Choisissez un notebook dans le menu des modèles.');
      answer = (await this.ask(notebook, text, asking.signal)).replace(SOURCES_TITLE, 'Sources du notebook :');
      this.messages.push({ role: 'assistant', content: answer });
    } catch (e) {
      reason = asking.signal.aborted ? 'stopped' : 'error';
      if (reason === 'error') this.emit('event', { type: 'error', message: notebookError(errorMessage(e)) });
    }
    this.emit('event', { type: 'assistant_end', id, text: answer, thinking: '', hasActions: false });
    if (reason === 'done') this.emit('event', { type: 'final', text: answer });
    if (reason === 'stopped') this.emit('event', { type: 'notice', text: 'Arrêté.' });
    this.asking = null;
    const totalMs = Date.now() - started;
    // (Google says no token count: the time only)
    const stats: TurnStats = { totalMs, genMs: totalMs, promptMs: 0, tokens: 0, exact: false, steps: 1 };
    this.emit('event', { type: 'turn_end', reason, stats });
  }
}
