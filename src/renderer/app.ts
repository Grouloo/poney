import { parseActions, splitThinking, normalizeToolCalls, liveAction, partialEditPairs } from '../agent/protocol.ts';
import hljs from '../../node_modules/@highlightjs/cdn-assets/es/highlight.min.js';
import { fmtNum, fmtDuration } from './format.ts';
import { parsePlan, taskParts } from '../agent/plan.ts';
import { parseQuestions, cleanAnswers } from '../agent/ask.ts';
import { joinMessage, splitMessage } from '../agent/message-parts.ts';
import { markdown, esc, holdUnfinishedLink } from './markdown.ts';
import { blocksAt, documentHtml, proseHtml } from './document.ts';
import { drawFrom, turnsOf, type PastTurn } from './past-turns.ts';
import { SwipeDetector } from './swipe.ts';
import { EMOJIS, ICONS, ICON_COLORS, iconSvg } from './project-icons.ts';
import { fileIconSvg, folderIconSvg, privateFolderIconSvg } from './file-icons.ts';
import { menuIconSvg, type MenuGlyph } from './menu-icons.ts';
import { findRanges } from './find.ts';
import { stepIconSvg } from './step-icons.ts';
import { groupRuns, revealStep, watchRuns } from './tool-runs.ts';
import { wordDiff, type Piece } from './word-diff.ts';
import DOMPurify from '../../node_modules/dompurify/dist/purify.es.mjs';
import type { Api } from '../preload.cts';
import { isGithub, repoName } from '../remote-url.ts';
import { browserUrl } from '../browser-url.ts';
import { findNotebook, isNotebookSite, notebookId, NOTEBOOK_HOME, notebookUrl } from '../notebooks.ts';
import { bareUrl, noteVisit, rankFiles, suggest, type Suggestion, type VisitedPage } from './suggest.ts';
import type { RemotesStatus } from '../ipc.ts';
import type { AntigravityStatus, AppAlert, Attached, ClaudeAccount, ClaudeStatus, FileStates, ListedSkill, ModelGroup, OpeningApps, SessionApproval, SessionEvent, SessionView, SystemPromptView } from '../ipc.ts';
import type { TorStatus } from '../agent/tor.ts';
import type { GitFile, GitRepoStatus } from '../git.ts';
import type { ViewedFile } from '../files.ts';
import { errorMessage, isRecord, isStringArray, list, num, rec, str } from '../unknown.ts';
import type { AgentEvent, Choice, ContextStats, ConversationPair, Viewing, ConversationSummary, Effort, EngineName, EventOf, Notebook, PlanTask, ProjectIcon, Provider, ProviderType, PublicSettings, AskDraft, Question, QuestionAnswer, ToolArgs, TriageItem, TurnStats, ProjectScript, ProjectScripts, ScriptProcess } from '../types.ts';

declare global {
  interface Window {
    api: Api;
  }
}

/** The answer being written, or written. */
interface Bubble {
  el: HTMLElement;
  bubble: HTMLElement;
  raw: string;
  thinking: string;
  thinkingEl: HTMLElement | null;
  located: EventOf<'edit_located'>[];
  live?: NonNullable<ReturnType<typeof liveAction>> | null;
  liveFile?: { path: string; text: string | null } | null;
  thinkPieces?: number;
  toolName?: string;
  toolPending?: boolean;
  ended?: boolean;
  pieces?: number;
  firstAt?: number;
  shown?: number; // how much of its text is drawn, in characters
  arrivals?: { from: number; at: number }[]; // where each recent piece of it starts, and when it came
  drawnBefore?: boolean; // its text so far was written before it was shown (a conversation shown again): no fade
}

interface Shortcut {
  keys: string[];
  shift?: boolean;
}

interface MenuItem {
  label: string;
  run: () => unknown;
  kbd?: string;
  action?: string;
  danger?: boolean;
  strong?: boolean;
  disabled?: boolean;
  icon?: string; // (an image's URL)
  glyph?: MenuGlyph; // (or a line icon)
}

type Viewed = ViewedFile | { path: string; kind: 'error'; message: string; size?: undefined };
type Places = Map<string, { el: HTMLElement; r: DOMRect }>;

const isStats = (v: unknown): v is ContextStats => isRecord(v) && v.type === 'context';

type Timer = ReturnType<typeof setTimeout>;
type PlanBlock = { el: HTMLElement; tasks: PlanTask[]; agents: Map<string, number> };
type AskState = { answers: QuestionAnswer[]; step: number };

// ---------- the panes: one conversation, or two side by side ----------
// Each pane is a copy of the conversation's section of index.html (its elements keep their
// ids, looked up in the pane). The code works on one pane at a time, through the variables
// below: usePane puts a pane's state in them, keeping the other's. The pane worked in is
// the focused one, the user's; the other is worked in for a moment, to draw its events.
interface Pane {
  root: HTMLElement;
  transcript: HTMLElement;
  input: HTMLTextAreaElement;
  sendBtn: HTMLButtonElement;
  composer: HTMLElement;
  skillMenu: HTMLElement;
  active: PublicSettings['active'] | null; // (its conversation, as settings.active says it while it is worked in)
  running: boolean;
  agentContext: Map<number, ContextStats>;
  bubbles: Map<number, Bubble>;
  cards: Map<number, HTMLElement>;
  planBlock: PlanBlock | null;
  agentViews: Map<number, HTMLElement>;
  memoryNotes: string[];
  draftTimer: Timer | undefined;
  draftChanged: boolean;
  skillMatches: ListedSkill[];
  skillPick: number;
  skillList: ListedSkill[] | null;
  promptProgress: { id: number | string; value: number; t0: number } | null;
  modelStatus: string;
  liveGen: Bubble | null;
  runTimer: ReturnType<typeof setInterval> | undefined;
  askDrafts: Map<string, AskState>;
  askAnswers: Map<number, QuestionAnswer[]>;
  askSaveTimer: Timer | undefined;
}

const div = (cls: string, html?: string) => {
  const d = document.createElement('div');
  d.className = cls;
  if (html !== undefined) d.innerHTML = html;
  return d;
};
const firstChat = document.querySelector<HTMLElement>('.chat')!;
const CHAT_IDS = new Set([...firstChat.querySelectorAll<HTMLElement>('[id]')].map((el) => el.id).concat(['empty', 'welcomePicker', 'welcomeMenu']));
const secondChat = firstChat.cloneNode(true) as HTMLElement;
secondChat.classList.add('hidden');
const splitDivider = div('split-divider hidden');
splitDivider.setAttribute('role', 'separator');
firstChat.after(splitDivider, secondChat);

function makePane(root: HTMLElement): Pane {
  const el = <T extends HTMLElement>(id: string) => root.querySelector<T>(`#${id}`)!;
  return {
    root, transcript: el('transcript'), input: el<HTMLTextAreaElement>('input'), sendBtn: el<HTMLButtonElement>('sendBtn'), composer: root.querySelector<HTMLElement>('.composer')!,
    skillMenu: root.querySelector<HTMLElement>('.composer-box')!.appendChild(div('skill-menu hidden')),
    active: null, running: false, agentContext: new Map(), bubbles: new Map(), cards: new Map(), planBlock: null, agentViews: new Map(), memoryNotes: [],
    draftTimer: undefined, draftChanged: false, skillMatches: [], skillPick: 0, skillList: null, promptProgress: null, modelStatus: '', liveGen: null, runTimer: undefined,
    askDrafts: new Map(), askAnswers: new Map(), askSaveTimer: undefined,
  };
}
// Whether a transcript follows the answer being written: it stops at the user's first move up, and
// starts again at the very end (a band of a few lines kept pulling back whoever tried to leave it).
const following = new WeakMap<HTMLElement, boolean>();
// A message just sent goes to the top of the view, with room below it for its answer: the view
// stays there while the answer is written (it does not follow it). The room shrinks as the answer
// fills it: once longer than the view, there is none.
const anchors = new WeakMap<HTMLElement, HTMLElement>(); // (a transcript → its message given room)
// A conversation is drawn from its end (see drawPast): its events, its turns, the first one in the page, and the first
// one drawn (those between the two are in `held`, about to be put in the page).
interface Past { events: AgentEvent[]; turns: PastTurn[]; from: number; drawn: number; held: DocumentFragment; prompts: string[]; agents: Map<number, number> }
const pasts = new WeakMap<HTMLElement, Past>(); // (by transcript)
/** What a request says, in a line: its turn's tooltip. */
function promptLine(text: string) {
  const { body, skills, files } = splitMessage(text);
  return body.trim().replace(/\s+/g, ' ').slice(0, 160) || skills.concat(files).join(', ');
}
/** The room below the message sent: an empty space after the conversation (`--room`). */
function fitRoom(t: HTMLElement): number {
  const old = parseFloat(t.style.getPropertyValue('--room')) || 0;
  const msg = anchors.get(t);
  const last = t.lastElementChild;
  let room = 0;
  if (msg?.isConnected && last instanceof HTMLElement) {
    const css = getComputedStyle(t);
    const top = msg.offsetTop - parseFloat(css.paddingTop); // (where the view starts with the message at its top)
    const end = last.offsetTop + last.offsetHeight + parseFloat(css.paddingBottom); // (the conversation, without the room)
    room = Math.max(0, Math.ceil(top + t.clientHeight - end));
  }
  if (room !== old) t.style.setProperty('--room', `${room}px`);
  return room;
}
/** A message sent: at the top of the view, with room below it, and the view stays there. */
function giveRoom(t: HTMLElement, msg: HTMLElement) {
  anchors.set(t, msg);
  following.set(t, false);
  fitRoom(t);
  t.scrollTo({ top: msg.offsetTop - parseFloat(getComputedStyle(t).paddingTop), behavior: 'smooth' });
}
/** Another conversation drawn: no room. */
function dropRoom(t: HTMLElement) {
  anchors.delete(t);
  fitRoom(t);
}
const panes = [makePane(firstChat), makePane(secondChat)];
// Away from the end of the conversation: a round ↓ above the input brings it back, scrolling.
for (const p of panes) {
  const btn = p.root.appendChild(document.createElement('button'));
  btn.type = 'button';
  btn.className = 'scroll-down';
  btn.setAttribute('aria-label', 'Revenir en bas de la conversation');
  btn.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10m0 0-4-4m4 4 4-4"/></svg>';
  btn.onclick = () => {
    anchors.delete(p.transcript); // (back to the end: the view follows the answer again)
    scrollSmoothly(p.transcript, () => p.transcript.scrollHeight - p.transcript.clientHeight);
  };
  let queued = false;
  const update = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const t = p.transcript;
      btn.classList.toggle('shown', !p.root.classList.contains('fresh') && t.scrollHeight - t.scrollTop - t.clientHeight > 120);
    });
  };
  // (at the end, it stays there when an image finishes loading and the conversation grows)
  let atEnd = true;
  // (after a message sent, only the user's own move to the end makes the view follow again:
  // not the browser's, as the room left for the answer runs out)
  let moved = 0;
  for (const type of ['wheel', 'pointerdown', 'keydown', 'touchmove']) p.transcript.addEventListener(type, () => { moved = performance.now(); }, { passive: true });
  p.transcript.addEventListener('scroll', () => {
    const t = p.transcript;
    const gap = t.scrollHeight - t.scrollTop - t.clientHeight;
    atEnd = gap < 40;
    // (at the end only through the room left for the answer: the view does not follow it)
    const mine = !anchors.has(t) || performance.now() - moved < 600;
    following.set(t, gap < 8 && fitRoom(t) === 0 && mine);
    update();
    if (t.scrollTop < 1.5 * t.clientHeight) drawPastSoon(p);
  }, { passive: true });
  p.transcript.addEventListener('wheel', (e) => { if (e.deltaY < 0) following.set(p.transcript, false); }, { passive: true });
  p.transcript.addEventListener('load', () => {
    if (atEnd && following.get(p.transcript) !== false) p.transcript.scrollTop = p.transcript.scrollHeight;
    update();
  }, true);
  watchRuns(p.transcript, () => p.root.classList.contains('running')); // (before the room is measured)
  // (the room follows the answer's length, before the change is painted)
  new MutationObserver(() => { fitRoom(p.transcript); update(); }).observe(p.transcript, { childList: true, subtree: true, characterData: true });
  new ResizeObserver(() => { fitRoom(p.transcript); update(); }).observe(p.transcript);
  makeTimeline(p.root, p.transcript);
}

// On the right of the chat, beside its scrollbar, a timeline of the conversation: one block per turn (the request and
// its answer), as tall as the answer is long. A click goes to the request, hovering shows its
// beginning, and the turn being read is lit.
const turnsDrawn = (t: HTMLElement) => [...t.querySelectorAll<HTMLElement>(':scope > .msg.user')];
const TURN_MAX_PX = 80; // (the longest answer's block: a short conversation does not take the whole height)
function makeTimeline(root: HTMLElement, t: HTMLElement) {
  const bar = root.appendChild(div('timeline'));
  bar.setAttribute('aria-label', 'Tours de la conversation');
  let turns: HTMLElement[] = [];
  let sizes: number[] = [];
  let first: HTMLElement | Past | undefined; // (another conversation, or first request: drawn without transitions)
  const turnOf = (top: number) => {
    let i = 0;
    while (i + 1 < turns.length && turns[i + 1].offsetTop <= top) i++;
    return i;
  };
  const light = () => {
    const at = turnOf(t.scrollTop + t.clientHeight / 3);
    const before = pasts.get(t)?.from ?? 0;
    [...bar.children].forEach((b, i) => b.classList.toggle('current', i === before + at));
  };
  // Heights in pixels, so that they can move: in proportion to the answers, filling the bar at most, the longest at most TURN_MAX_PX.
  const place = () => {
    const room = bar.clientHeight - 2 * (sizes.length - 1);
    if (!sizes.length || room <= 0) return; // (hidden: placed when it shows, by its resize)
    const scale = Math.min(room / sizes.reduce((a, b) => a + b, 0), TURN_MAX_PX / Math.max(...sizes));
    sizes.forEach((size, i) => { (bar.children[i] as HTMLElement).style.flexBasis = `${(size * scale).toFixed(1)}px`; }); // (below 3px, shrunk alike)
  };
  const build = () => {
    turns = turnsDrawn(t);
    const past = pasts.get(t);
    const before = past?.from ?? 0; // (the turns not drawn yet have their blocks too)
    const count = before + turns.length;
    bar.classList.toggle('hidden', count < 2);
    const start = past ?? turns[0];
    const instant = start !== first;
    first = start;
    bar.classList.toggle('instant', instant);
    // (each answer's length: what follows the request up to the next one, its square root so a long answer doesn't crush the others)
    // (known from its events, but for the last one drawn from them, which may still grow)
    const known = past ? past.turns.slice(0, -1).map((x) => x.size) : [];
    sizes = Array.from({ length: count }, (_, i) => {
      if (i < known.length) return Math.sqrt(known[i] + 40);
      const m = turns[i - before];
      let n = 0;
      for (let e = m.nextElementSibling; e && !(e.matches('.msg.user')); e = e.nextElementSibling) n += e.textContent?.length ?? 0;
      return Math.sqrt(n + 40);
    });
    while (bar.childElementCount > count) bar.lastElementChild!.remove();
    let added = false;
    while (bar.childElementCount < count) {
      const b = bar.appendChild(document.createElement('button'));
      b.type = 'button';
      b.className = 'turn';
      b.dataset.tipSide = 'left';
      b.style.flexBasis = '0px'; // (a new turn grows from nothing)
      b.onclick = () => {
        following.set(t, false);
        const at = [...bar.children].indexOf(b) - (pasts.get(t)?.from ?? 0);
        if (at < 0) return void goToPast(panes.find((p) => p.transcript === t)!, at + pasts.get(t)!.from);
        const m = turnsDrawn(t).at(at);
        if (m) scrollSmoothly(t, () => m.offsetTop - parseFloat(getComputedStyle(t).paddingTop) + 4); // (none: the blocks of the conversation just left)
      };
      added = true;
    }
    if (added && !instant) void bar.offsetHeight; // (their height of nothing laid out, for the transition to start from it)
    past?.prompts.slice(0, before).forEach((prompt, i) => { (bar.children[i] as HTMLElement).dataset.tip = `${i + 1}. ${prompt}`; });
    turns.forEach((m, i) => {
      (bar.children[before + i] as HTMLElement).dataset.tip = `${before + i + 1}. ${m.dataset.prompt ?? m.querySelector('.bubble')?.textContent?.trim().slice(0, 160) ?? ''}`;
    });
    place();
    if (instant) { void bar.offsetHeight; bar.classList.remove('instant'); }
    light();
  };
  // (rebuilt at most twice a second: while an answer is written, the transcript changes at each token)
  let timer: Timer | undefined;
  new MutationObserver(() => { timer ??= setTimeout(() => { timer = undefined; build(); }, 500); }).observe(t, { childList: true, subtree: true, characterData: true });
  new ResizeObserver(place).observe(bar);
  t.addEventListener('scroll', () => requestAnimationFrame(light), { passive: true });
}
let pane = panes[0]; // the pane worked in
let focused = panes[0]; // the pane the user works in
let split = false; // two panes shown
const shownPanes = () => (split ? panes : [focused]);
const otherPane = (p: Pane) => panes[1 - panes.indexOf(p)];

/** An element of the page: index.html has them all (those of a conversation, in the pane worked in). */
const $ = <T extends HTMLElement = HTMLElement>(id: string) => (CHAT_IDS.has(id) ? pane.root.querySelector(`#${id}`) : document.getElementById(id)) as T;
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const form = $<HTMLFormElement>('settingsForm');

let settings!: PublicSettings;
// The pane worked in: its elements and its state.
let { root: chat, transcript, input, sendBtn, composer, skillMenu } = pane;
let running = false;
let agentContext = new Map<number, ContextStats>(); // sub-agent id -> its latest context figures
let bubbles = new Map<number, Bubble>(); // assistant id -> {el, raw, thinking}
let cards = new Map<number, HTMLElement>(); // action id -> card element

/** Works in another pane: its state goes in the variables, the one left keeps its own. */
function usePane(p: Pane) {
  if (p === pane) return;
  const q = pane;
  Object.assign(q, {
    active: settings?.active ?? null, running, agentContext, bubbles, cards, planBlock, agentViews, memoryNotes, draftTimer, draftChanged, skillMatches, skillPick, skillList,
    promptProgress, modelStatus, liveGen, runTimer, askDrafts, askAnswers, askSaveTimer,
  });
  pane = p;
  ({ root: chat, transcript, input, sendBtn, composer, skillMenu, running, agentContext, bubbles, cards, planBlock, agentViews, memoryNotes, draftTimer, draftChanged, skillMatches, skillPick, skillList, promptProgress, modelStatus, liveGen, runTimer, askDrafts, askAnswers, askSaveTimer } = p);
  if (settings) settings.active = p.active ?? { offProject: false, cwd: '', session: null, choice: { engine: 'local', model: null }, blocked: null, started: false };
}
/** Something done in a pane (its events, a timer of its own), then back to the one worked in. */
function inPane<T>(p: Pane, fn: () => T): T {
  const was = pane;
  usePane(p);
  try {
    return fn();
  } finally {
    usePane(was);
  }
}
/** The same, in each pane shown. */
const forPanes = (fn: () => unknown) => { for (const p of shownPanes()) inPane(p, fn); };
/** The conversation of a pane. */
const sessionOf = (p: Pane) => (p === pane ? settings?.active?.session : p.active?.session) ?? null;
// Each call to the main process goes to the conversation of the pane worked in.
window.api.beforeCalls(() => {
  const key = split ? sessionOf(pane) : null;
  if (key) void window.api.focusSession(key);
});

// The conversation runs under the input: its end stays above it, whatever its height
// (the plan showing up, a long message), and in view if it was.
const fitComposer = () => chat.style.setProperty('--composer-h', `${composer.offsetHeight}px`); // (the transcript and the ↓ button)
for (const p of panes) {
  new ResizeObserver(() => inPane(p, () => {
    const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
    fitComposer();
    if (atEnd && following.get(transcript) !== false) transcript.scrollTop = transcript.scrollHeight;
  })).observe(p.composer);
}
// (and under the top bar, which blurs it as it passes: --topbar-h is the bar's height)
const topbar = document.querySelector<HTMLElement>('.topbar')!;
new ResizeObserver(() => document.body.style.setProperty('--topbar-h', `${topbar.offsetHeight}px`)).observe(topbar);
// The sidebar cards' lists likewise scroll under their head and foot: --head-h and --foot-h are
// the heights of what lies above and below the pane shown.
for (const card of document.querySelectorAll<HTMLElement>('#sidebar, #filesBar')) {
  const kids = [...card.children].filter((el): el is HTMLElement => el instanceof HTMLElement && !el.classList.contains('card-glass'));
  const fit = () => {
    const at = kids.findIndex((el) => el.classList.contains('pane') && !el.classList.contains('hidden'));
    const height = (els: HTMLElement[]) => els.reduce((sum, el) => sum + el.offsetHeight, 0);
    card.style.setProperty('--head-h', `${height(kids.slice(0, at))}px`);
    card.style.setProperty('--foot-h', `${height(kids.slice(at + 1).filter((el) => !el.classList.contains('pane')))}px`);
  };
  const watch = new ResizeObserver(fit);
  for (const el of kids) watch.observe(el);
}

// The glint on a glass button follows the pointer.
const GLASS = '.primary, .approval button, .new-conv, .git-sync, .glass-btn, .msg-editor button, .ghost';
document.addEventListener('pointermove', (e) => {
  const b = e.target instanceof Element ? e.target.closest<HTMLElement>(GLASS) : null;
  if (!b) return;
  const r = b.getBoundingClientRect();
  b.style.setProperty('--mx', `${e.clientX - r.left}px`);
  b.style.setProperty('--my', `${e.clientY - r.top}px`);
}, { passive: true });

// One menu open at a time: a click elsewhere than in a menu or on its picker closes it.
// (In the capture phase: the pickers stop their clicks from going further.)
const MENUS: [picker: string, menu: string, close: () => void][] = [
  ['modelPicker', 'modelMenu', () => closeModelMenu()], ['welcomePicker', 'welcomeMenu', () => closeWelcomeMenu()],
  ['projectPicker', 'projectMenu', () => closeProjectMenu()], ['viewPicker', 'viewMenu', () => closeViewMenu()],
  ['sectionPicker', 'sectionMenu', () => closeSectionMenu()], ['branchPicker', 'branchMenu', () => closeBranchMenu()],
];
document.addEventListener('click', (e) => {
  const target = e.target instanceof Node ? e.target : null;
  for (const [picker, menu, close] of MENUS) {
    for (const scope of CHAT_IDS.has(menu) ? panes.map((p) => p.root) : [document.body]) {
      const m = scope.querySelector(`#${menu}`);
      if (!m || m.classList.contains('hidden') || m.contains(target) || scope.querySelector(`#${picker}`)?.contains(target)) continue;
      close();
    }
  }
}, true);

// ---------- helpers ----------
function scrollDown(force?: boolean) {
  if (replaying) return; // (a conversation is drawn at once, and placed once at the end)
  if (!force && following.get(transcript) === false) return;
  transcript.scrollTop = transcript.scrollHeight;
  following.set(transcript, true);
}

// Where new elements go: the transcript, or a sub-agent's card while its events are drawn.
let target: HTMLElement | null = null;

function add<T extends HTMLElement>(el: T): T {
  if ($('empty')) {
    $('empty').remove();
    chat.classList.remove('fresh');
  }
  if (!replaying && el.classList.contains('card')) el.classList.add('entering'); // (a step that comes during a turn)
  if (target) {
    // Inside a sub-agent's view: the side panel follows it when it shows it and is at the end.
    const panel = $('agentPanelBody');
    const follow = panel.contains(target) && panel.scrollHeight - panel.scrollTop - panel.clientHeight < 80;
    target.appendChild(el);
    if (follow) panel.scrollTop = panel.scrollHeight;
    return el;
  }
  transcript.appendChild(el);
  scrollDown(); // (only when at the end: someone reading higher up stays where they are)
  return el;
}


const SEND_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3.5M3.8 7.5 8 3.3l4.2 4.2"/></svg>';
const CHEV_LEFT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>';
const CHEV_DOWN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 6 8 10.5 12.5 6"/></svg>';
const CHEV_UP = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 10 8 5.5 12.5 10"/></svg>';
const CHEV_RIGHT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.6" fill="currentColor"/></svg>';
for (const p of panes) p.sendBtn.innerHTML = SEND_ICON;
function setRunning(v: boolean, since?: number | null) {
  running = v;
  chat.classList.toggle('running', v); // hides the "edit message" buttons
  sendBtn.innerHTML = v ? STOP_ICON : SEND_ICON;
  sendBtn.dataset.tip = v ? 'Arrêter' : 'Envoyer (Entrée)';
  sendBtn.setAttribute('aria-label', v ? 'Arrêter' : 'Envoyer');
  sendBtn.classList.toggle('stop', v);
  if (v) startRunTimer(since);
  else {
    stopRunTimer();
    $('status').textContent = '';
    // (stopped or interrupted: nothing goes on)
    chat.querySelectorAll<HTMLElement>('.plan-list li.running').forEach((li) => li.classList.replace('running', 'pending'));
    chat.querySelectorAll<HTMLElement>('.step.running:not(.subagent)').forEach((el) => el.classList.remove('running'));
  }
  groupRuns(transcript, v);
}

// ---------- settings ----------
function shortPath(p: string) {
  return p ? p.replace(/^\/Users\/[^/]+/, '~') : 'Choisir un dossier…';
}

// Outside any project, the agent works in a folder of the conversation's own.
const offMode = () => Boolean(settings.active?.offProject);
const activeDir = () => settings.active?.cwd || '';
// The files card shows the project listed in the other card (the conversation's when all
// are listed). Another than the conversation's: its files and Git, the chat greyed until
// the user comes back to it. ('Hors projet' there: no folder to show.)
let observed: string | null = null;
const viewDir = () => (observed === OFF_KEY ? '' : observed ?? activeDir());
let listedDir: string | null = null; // (the folder the Files and Git sections show)
const viewOff = () => (observed ? observed === OFF_KEY : offMode());

function renderSettings() {
  syncView();
  forPanes(renderPaneSettings);
  const root = document.documentElement;
  root.dataset.chatFont = settings.config.chatFont ?? 'seravek';
  root.classList.toggle('high-contrast', settings.config.highContrast === true);
  const config: Record<string, unknown> = { chatFont: 'seravek', highContrast: false, ...settings.config };
  for (const el of [...$<HTMLFormElement>('settingsForm').elements] as HTMLInputElement[]) {
    if (!el.name || config[el.name] === undefined) continue;
    if (el.type === 'checkbox') el.checked = Boolean(config[el.name]);
    else el.value = String(config[el.name] ?? '');
  }
  if (Boolean(torTimer) !== Boolean(settings.config.torEnabled)) scheduleTorStatus();
  fitPanel();
}
/** What a pane shows of the settings: the input's switches, its project, its model. */
function renderPaneSettings() {
  const shellOn = settings.config.shellEnabled !== false;
  $<HTMLInputElement>('webEnabled').checked = settings.config.webEnabled !== false;
  $<HTMLInputElement>('shellEnabled').checked = shellOn;
  $<HTMLInputElement>('autoApprove').checked = settings.config.approval === 'auto';
  $<HTMLInputElement>('autoApprove').disabled = !shellOn;
  $('autoApproveLabel').classList.toggle('disabled', !shellOn);
  $<HTMLInputElement>('torEnabled').checked = Boolean(settings.config.torEnabled);
  $<HTMLInputElement>('subagentsEnabled').checked = settings.config.subagentsEnabled !== false;
  renderWelcomeProject();
  renderChoice();
}
const renderChoices = () => forPanes(renderChoice);

// ---------- the model of the conversation ----------
const LOCAL_ICON = '<svg class="engine-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.5 13.5h5M8 11v2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
const CLAUDE_ICON = `<svg class="engine-icon" viewBox="0 0 16 16" aria-hidden="true"><g stroke="#d97757" stroke-width="1.5" stroke-linecap="round">${[0, 30, 60, 90, 120, 150].map((a) => `<path d="M8 1.5v13" transform="rotate(${a} 8 8)"/>`).join('')}</g></svg>`;
const AGY_ICON = '<svg class="engine-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2c.5 3.6 3.2 6.3 6.8 6.8-3.6.5-6.3 3.2-6.8 6.8-.5-3.6-3.2-6.3-6.8-6.8 3.6-.5 6.3-3.2 6.8-6.8z" fill="#4c8df6"/></svg>';
const NOTEBOOK_ICON = '<svg class="engine-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h8a1.5 1.5 0 0 1 1.5 1.5v9.5H4.8a1.3 1.3 0 0 1-1.3-1.3zM3.5 12.2a1.3 1.3 0 0 1 1.3-1.3H13M6.2 5.5h4M6.2 7.8h2.6" fill="none" stroke="#3f9d6c" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const engineIcon = (engine?: string) => (engine === 'claude' ? CLAUDE_ICON : engine === 'antigravity' ? AGY_ICON : engine === 'notebook' ? NOTEBOOK_ICON : LOCAL_ICON);
const SERVER_ICON = '<svg class="engine-icon" viewBox="0 0 16 16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><rect x="2.5" y="2.5" width="11" height="4.5" rx="1.2"/><rect x="2.5" y="9" width="11" height="4.5" rx="1.2"/><path d="M5 4.75h.01M5 11.25h.01"/></g></svg>';
/** A server's app when it is known, else a server; Poney's models keep the computer. */
const groupIcon = (g?: ModelGroup) => (g?.icon ? `<img class="engine-img" src="${esc(g.icon)}" alt="">` : g && g.provider.type !== 'poney' ? SERVER_ICON : LOCAL_ICON);
const EFFORT_LABEL: Record<string, string> = { low: 'Faible', medium: 'Moyen', high: 'Élevé', xhigh: 'Très élevé', max: 'Maximum' };
let modelGroups: ModelGroup[] = []; // the models by provider
let claude: ClaudeStatus = { installed: false, accounts: [] };
let antigravity: AntigravityStatus = { installed: false, enabled: false, models: [], error: null };
const choice = () => settings.active?.choice ?? { engine: 'local', model: null };
const usesClaude = () => choice().engine === 'claude';
/** Another harness than Poney's (Claude, Antigravity, a notebook): no steps, prompt, memory or compaction of Poney's. */
const external = (c: Choice = choice()) => (c.engine ?? 'local') !== 'local';
/** With a notebook of the knowledge base as the model. */
const usesNotebook = () => choice().engine === 'notebook';
const notebookModel = () => settings.config.notebooks.find((n) => n.id === choice().model);
const agyModel = () => antigravity.models.find((m) => m.value === choice().model) ?? antigravity.models[0];
/** The Claude account a choice names (the machine's when none). */
const accountId = (c: Choice) => (c.provider === 'claude' || c.provider?.startsWith('claude-') ? c.provider : 'claude');
const claudeAccount = () => claude.accounts.find((a) => a.id === accountId(choice()));
const claudeModel = () => claudeAccount()?.models.find((m) => m.value === choice().model) ?? claudeAccount()?.models[0];
/** An account by the name given, else by who it is logged in as. */
const accountLabel = (a: Pick<ClaudeAccount, 'id' | 'name' | 'email'>) => (a.name && a.name !== 'Claude' ? a.name : a.email ? `Claude · ${a.email}` : a.id === 'claude' ? 'Claude' : 'Compte Claude');
const accountShort = (a: Pick<ClaudeAccount, 'id' | 'name' | 'email'>) => (a.name && a.name !== 'Claude' ? a.name : a.email ?? accountLabel(a));

async function setChoice(patch: Choice) {
  settings = await window.api.setChoice(patch);
  renderSettings();
  refreshGauge();
  refreshConversations();
}

/** The provider of the conversation shown (one from before providers: the first server). */
const firstServer = () => settings.providers?.find((p) => p.type !== 'poney' && p.type !== 'claude' && p.type !== 'antigravity')?.id;
const choiceProvider = () => choice().provider ?? firstServer();

async function refreshModels() {
  if (!settings) return; // (a change of models before the init: the init lists them)
  modelGroups = await window.api.providerModels().catch(() => []);
  const failed = modelGroups.find((g) => g.error && g.provider.id === choiceProvider());
  if (failed) $('status').textContent = `Serveur de modèles injoignable (${failed.name})`;
  const first = modelGroups.find((g) => g.provider.type !== 'poney' && g.models.length);
  if (!settings.config.model && first) settings = await window.api.setConfig({ model: first.models[0].id });
  renderChoices();
  [claude, antigravity] = await Promise.all([window.api.claudeStatus().catch(() => claude), window.api.antigravityStatus().catch(() => antigravity)]);
  renderChoices();
  refreshConversations(); // (the cards show their provider's icon)
  if ($<HTMLDialogElement>('settingsDialog').open) renderProviders();
  for (const p of shownPanes()) if (!p.root.querySelector('#modelMenu')?.classList.contains('hidden')) inPane(p, openModelMenu);
  if (inTextMode() && !tmRun) tmFillModels();
}
window.api.onModelsChanged(refreshModels);

// ---------- The text mode: a local model writes in the text (no conversation, no tools) ----------
// The text is a file of the files panel (a click there opens it here), or a draft kept by the app until saved.
const tm = {
  text: $<HTMLTextAreaElement>('tmText'),
  model: $<HTMLSelectElement>('tmModel'),
  length: $<HTMLSelectElement>('tmLength'),
  status: $('tmStatus'),
  go: $<HTMLButtonElement>('tmGo'),
  undo: $<HTMLButtonElement>('tmUndo'),
  file: $('tmFile'),
  save: $<HTMLButtonElement>('tmSave'),
  fresh: $<HTMLButtonElement>('tmNew'),
};
type TmWhere = 'end' | 'cursor' | 'selection';
/** The completion going on (id -1 until the main process names it) and where its text goes. */
let tmRun: { id: number; start: number; end: number; replaced: string; stopping?: boolean } | null = null;
/** The last text written, while it is still there as written ("Retirer"), and the passage it replaced. */
let tmLast: { start: number; text: string; replaced: string } | null = null;
/** The file edited (its path in the files panel's folder), or null: the draft. */
let tmDoc: { path: string; pane: Pane; saved: string } | null = null;
const tmStore = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch {} };
const tmLoad = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const inTextMode = () => document.body.classList.contains('text-mode');
const tmDirty = () => Boolean(tmDoc && tm.text.value !== tmDoc.saved);

function tmFillModels() {
  const saved = tm.model.value || tmLoad('textModel') || '';
  tm.model.innerHTML = '';
  for (const g of modelGroups) {
    if (!g.models.length || g.provider.type === 'claude' || g.provider.type === 'antigravity') continue;
    const group = document.createElement('optgroup');
    group.label = g.name ?? g.provider.id;
    for (const m of g.models) group.append(new Option(m.name ?? m.id, `${g.provider.id}\n${m.id}`));
    tm.model.append(group);
  }
  if (!tm.model.options.length) tm.model.append(new Option('Aucun modèle local', ''));
  if ([...tm.model.options].some((o) => o.value === saved)) tm.model.value = saved;
}

function tmShowStatus(text: string, error = false) {
  tm.status.textContent = text;
  tm.status.classList.toggle('error', error);
  tm.status.title = text;
}

/** The head: the file's path (a dot while it differs from the disk), or the draft. */
function tmShowFile() {
  tm.file.textContent = `‎${tmDoc ? tmDoc.path : 'Brouillon, pas encore enregistré'}`;
  tm.file.title = tmDoc ? tmDoc.path : 'Choisissez un fichier dans le panneau des fichiers, ou enregistrez ce brouillon';
  tm.file.classList.toggle('dirty', tmDirty());
  tm.save.dataset.tip = `${tmDoc ? 'Enregistrer le fichier' : 'Enregistrer dans un nouveau fichier'} (${MAC ? '⌘S' : 'Ctrl+S'})`;
  document.querySelectorAll<HTMLElement>('.tree .node').forEach((n) => n.classList.toggle('active', Boolean(tmDoc) && n.dataset.path === tmDoc?.path));
}

/** The text after a change: the draft kept, the head redrawn. */
function tmChanged() {
  if (!tmDoc) tmStore('textMode', tm.text.value);
  tmShowFile();
}

function tmSetRunning(running: boolean) {
  tm.text.readOnly = running;
  tm.go.textContent = running ? 'Arrêter' : 'Écrire';
  tm.go.classList.toggle('stop', running);
  for (const control of [tm.model, tm.length, tm.save, tm.fresh]) control.disabled = running;
  if (running) tmHideHere();
  tm.undo.classList.toggle('hidden', running || !tmLast);
}

/** A file of the files panel, opened here (its changes asked about first). */
async function tmOpen(rel: string) {
  if (tmRun) return tmShowStatus('Attendez la fin de l’écriture, ou arrêtez-la.', true);
  if (tmDoc?.path === rel) return;
  if (tmDirty() && !confirm(`Abandonner les modifications de « ${tmDoc?.path.split('/').pop()} » ?`)) return;
  const pane = paneOfFolder() ?? focused;
  let f: Viewed;
  try {
    f = await inPane(pane, () => window.api.readFile(rel));
  } catch (e) {
    return tmShowStatus(errorText(e), true);
  }
  if (f.kind !== 'text' || f.truncated || f.outside) return tmShowStatus('Seul un fichier texte du projet s’ouvre ici.', true);
  tmDoc = { path: f.path, pane, saved: f.content };
  tm.text.value = f.content;
  tmLast = null;
  tmSetRunning(false);
  tmShowStatus('');
  tmShowFile();
  tm.text.focus();
  tm.text.setSelectionRange(0, 0);
  tm.text.scrollTop = 0;
}

async function tmSave() {
  if (tmRun) return;
  if (tmDoc) {
    const doc = tmDoc;
    const text = tm.text.value;
    try {
      await inPane(doc.pane, () => window.api.writeFile(doc.path, text));
    } catch (e) {
      return tmShowStatus(errorText(e), true);
    }
    doc.saved = text;
    tmShowFile();
    return tmShowStatus('Enregistré.');
  }
  const pane = paneOfFolder() ?? focused;
  const first = tm.text.value.trim().split('\n')[0].replace(/[^\p{L}\p{N} '-]+/gu, ' ').trim().slice(0, 40);
  let saved;
  try {
    saved = await inPane(pane, () => window.api.saveAs(tm.text.value, `${first || 'Texte'}.txt`));
  } catch (e) {
    return tmShowStatus(errorText(e), true);
  }
  if (!saved) return;
  if (saved.rel) {
    tmDoc = { path: saved.rel, pane, saved: tm.text.value }; // (from now on, the file is the text edited)
    tmStore('textMode', '');
    tmShowFile();
    tmShowStatus('Enregistré.');
  } else tmShowStatus(`Enregistré dans ${shortPath(saved.path)} (hors du dossier : le brouillon reste ouvert).`);
}

/** A new draft (the file left, or the draft emptied). */
function tmNew() {
  if (tmRun) return;
  if (tmDirty() && !confirm(`Abandonner les modifications de « ${tmDoc?.path.split('/').pop()} » ?`)) return;
  if (!tmDoc && tm.text.value.trim() && !confirm('Effacer ce brouillon ?')) return;
  tmDoc = null;
  tm.text.value = '';
  tmLast = null;
  tmSetRunning(false);
  tmShowStatus('');
  tmChanged();
  tm.text.focus();
}

/** The place written: the end, the cursor (the text after it seen by the models that can fill a gap), or the selection, replaced. */
async function tmStart(where: TmWhere = 'end') {
  if (tmRun) return;
  const [provider, model] = tm.model.value.split('\n');
  if (!provider || !model) return tmShowStatus('Aucun modèle local : ajoutez-en un dans les réglages.', true);
  const value = tm.text.value;
  const { selectionStart: from, selectionEnd: to } = tm.text;
  if (where === 'selection' && from === to) return tmShowStatus('Sélectionnez d’abord le passage que le modèle doit remplacer.', true);
  const start = where === 'end' ? value.length : where === 'selection' ? from : to;
  const end = where === 'selection' ? to : start;
  const prompt = value.slice(Math.max(0, start - 32_000), start); // (the context is the model's: the end of what comes before)
  if (!prompt.trim()) return tmShowStatus('Écrivez d’abord le début du texte.', true);
  const suffix = where === 'end' ? '' : value.slice(end, end + 8_000);
  const replaced = value.slice(start, end);
  // (a passage replaced, for a model that cannot see the text after it: no further than the passage went)
  const stop = where === 'selection' ? [replaced.includes('\n') ? '\n\n' : '\n'] : [];
  tmLast = null;
  if (replaced) tm.text.setRangeText('', start, end, 'start');
  tmRun = { id: -1, start, end: start, replaced };
  tmSetRunning(true);
  tmShowStatus('Écriture…');
  try {
    const id = await window.api.startCompletion(prompt, provider, model, Number(tm.length.value) || 256, suffix, stop);
    if (tmRun && tmRun.id === -1) tmRun.id = id;
    if (tmRun?.stopping) void window.api.stopCompletion(id);
  } catch (e) {
    if (replaced) tm.text.setRangeText(replaced, start, start, 'select');
    tmRun = null;
    tmSetRunning(false);
    tmShowStatus(errorText(e), true);
  }
}

function tmStop() {
  if (!tmRun) return;
  tmRun.stopping = true;
  if (tmRun.id !== -1) void window.api.stopCompletion(tmRun.id);
}

window.api.onCompletion((e) => {
  const run = tmRun;
  if (!run) return;
  if (run.id === -1) run.id = e.id; // (an event before the id came back)
  if (e.id !== run.id) return;
  if (e.type === 'status') return tmShowStatus(e.text || 'Écriture…');
  if (e.type === 'text') {
    const atBottom = tm.text.scrollTop + tm.text.clientHeight >= tm.text.scrollHeight - 40;
    tm.text.setRangeText(e.text, run.end, run.end, 'end');
    run.end += e.text.length;
    if (atBottom && run.end >= tm.text.value.length - 1) tm.text.scrollTop = tm.text.scrollHeight;
    tmShowFile();
    return;
  }
  tmRun = null;
  const written = tm.text.value.slice(run.start, run.end);
  if (!written && run.replaced) tm.text.setRangeText(run.replaced, run.start, run.start, 'select'); // (nothing in its place: the passage back)
  tmLast = written ? { start: run.start, text: written, replaced: run.replaced } : null;
  tmSetRunning(false);
  tmChanged();
  tm.text.focus();
  if (e.reason === 'error') tmShowStatus(e.error ?? 'Le modèle n’a pas répondu.', true);
  else if (e.reason === 'stopped') tmShowStatus('Arrêté.');
  else if (!written) tmShowStatus('Le modèle n’a rien écrit.');
  else if (!tm.status.textContent?.startsWith('Ce modèle')) tmShowStatus(e.reason === 'length' ? '' : 'Le modèle s’est arrêté de lui-même.');
});

function setTextMode(on: boolean) {
  if (on === inTextMode()) return;
  if (!on) tmStop();
  document.body.classList.toggle('text-mode', on);
  $('textMode').classList.toggle('hidden', !on);
  $('textModeBtn').setAttribute('aria-pressed', String(on));
  if (!on) {
    // (the files panel goes back to the file viewed)
    document.querySelectorAll<HTMLElement>('.tree .node').forEach((n) => n.classList.toggle('active', !$('viewer').classList.contains('hidden') && n.dataset.path === openPath));
    return;
  }
  if (!$('filesBar').classList.contains('front')) swapDeck(); // (the files: what the text mode works on)
  tmFillModels();
  void window.api.providerModels().then((groups) => { modelGroups = groups; if (inTextMode() && !tmRun) tmFillModels(); }).catch(() => {}); // (servers come and go)
  if (!tmDoc && !tm.text.value) tm.text.value = tmLoad('textMode') ?? '';
  tmShowFile();
  tm.text.focus();
  if (!tmRun) tm.text.setSelectionRange(tm.text.value.length, tm.text.value.length);
  tm.text.scrollTop = tm.text.scrollHeight;
}

$<HTMLButtonElement>('textModeBtn').dataset.tip = 'Mode texte : un modèle local écrit dans vos fichiers';
$<HTMLButtonElement>('textModeBtn').onclick = () => setTextMode(!inTextMode());
tm.text.placeholder = 'Commencez un texte, ou ouvrez un fichier du panneau : un modèle local écrit la suite (⌘↵).';
tm.go.dataset.tip = 'Écrire la suite, à la fin du texte (⌘↵)';
tm.go.onclick = () => (tmRun ? tmStop() : void tmStart('end'));
tm.save.onclick = () => void tmSave();
tm.fresh.onclick = tmNew;
tm.fresh.dataset.tip = 'Un nouveau brouillon';
tm.undo.dataset.tip = 'Retirer ce que le modèle vient d’écrire';
tm.undo.onclick = () => {
  const last = tmLast;
  if (last && tm.text.value.slice(last.start, last.start + last.text.length) === last.text) {
    tm.text.setRangeText(last.replaced, last.start, last.start + last.text.length, last.replaced ? 'select' : 'end');
    tmChanged();
  }
  tmLast = null;
  tm.undo.classList.add('hidden');
  tmShowStatus('');
  tm.text.focus();
};
tm.model.onchange = () => tmStore('textModel', tm.model.value);
tm.length.value = tmLoad('textLength') ?? '256';
if (!tm.length.value) tm.length.value = '256';
tm.length.onchange = () => tmStore('textLength', tm.length.value);
// Writing elsewhere than at the end: a button by the selection ("Remplacer") or by the cursor placed in the text ("Écrire ici").
const tmHere = document.createElement('button');
tmHere.className = 'quote-btn hidden';
tmHere.type = 'button';
document.body.appendChild(tmHere);
let tmHereWhere: TmWhere | null = null;
function tmHideHere() {
  tmHere.classList.add('hidden');
  tmHereWhere = null;
}
/** Where a place of the textarea is drawn (its line's bottom), measured on a copy of it. */
function tmCaretPoint(at: number) {
  const area = tm.text;
  const style = getComputedStyle(area);
  const copy = document.createElement('div');
  for (const p of ['font', 'letterSpacing', 'lineHeight', 'padding', 'border', 'boxSizing', 'tabSize', 'wordSpacing'] as const) copy.style[p] = style[p];
  const box = area.getBoundingClientRect();
  copy.style.cssText += `;position:fixed;visibility:hidden;left:${box.left}px;top:${box.top}px;width:${area.clientWidth}px;white-space:pre-wrap;overflow-wrap:anywhere;`;
  copy.textContent = area.value.slice(0, at);
  const mark = copy.appendChild(document.createElement('span'));
  mark.textContent = '​';
  document.body.appendChild(copy);
  const r = mark.getBoundingClientRect();
  copy.remove();
  return { x: r.left, y: r.bottom - area.scrollTop, inside: r.bottom - area.scrollTop > box.top && r.top - area.scrollTop < box.bottom };
}
function tmShowHere(byMouse: boolean) {
  if (tmRun || document.activeElement !== tm.text) return tmHideHere();
  const { selectionStart: from, selectionEnd: to, value } = tm.text;
  const atEnd = !value.slice(to).trim();
  const where: TmWhere | null = from !== to ? 'selection' : byMouse && !atEnd ? 'cursor' : null;
  if (!where) return tmHideHere();
  const point = tmCaretPoint(to);
  if (!point.inside) return tmHideHere();
  tmHereWhere = where;
  tmHere.textContent = where === 'selection' ? '✎ Remplacer' : '✎ Écrire ici';
  tmHere.dataset.tip = where === 'selection' ? 'Le modèle écrit à la place de la sélection' : 'Le modèle écrit à cet endroit, en tenant compte de la suite si possible';
  tmHere.classList.remove('hidden');
  const w = tmHere.offsetWidth;
  tmHere.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, point.x - w / 2))}px`;
  tmHere.style.top = `${Math.min(window.innerHeight - 40, point.y + 6)}px`;
}
tmHere.addEventListener('mousedown', (e) => e.preventDefault()); // (the selection and the focus stay)
tmHere.onclick = () => {
  const where = tmHereWhere;
  tmHideHere();
  if (where) void tmStart(where);
};
tm.text.addEventListener('mouseup', () => setTimeout(() => tmShowHere(true), 0)); // (a click in a selection: once it is gone)
tm.text.addEventListener('keyup', (e) => { if (e.shiftKey || e.key === 'Shift') tmShowHere(false); else tmHideHere(); });
tm.text.addEventListener('scroll', tmHideHere);
tm.text.addEventListener('blur', tmHideHere);
document.addEventListener('mousedown', (e) => { if (e.target !== tmHere && e.target !== tm.text) tmHideHere(); });
let tmDraftTimer = 0;
tm.text.addEventListener('input', () => {
  tmHideHere();
  tmLast = null;
  tm.undo.classList.add('hidden');
  tmShowFile();
  clearTimeout(tmDraftTimer);
  if (!tmDoc) tmDraftTimer = window.setTimeout(() => tmStore('textMode', tm.text.value), 400);
});
tm.text.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    if (!tmRun) void tmStart('end');
  } else if ((MAC ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    void tmSave();
  } else if (e.key === 'Escape' && tmRun) {
    e.preventDefault();
    tmStop();
  }
});

/** The input follows the model: its name, and what can be set for it. */
function renderChoice() {
  const c = choice();
  const isClaude = c.engine === 'claude';
  const isAgy = c.engine === 'antigravity';
  const isNotebook = c.engine === 'notebook';
  const other = external(c);
  if (pane === focused) {
    // (steps and system prompt belong to Poney's harness)
    $<HTMLButtonElement>('convSettingsBtn').disabled = other;
    $<HTMLButtonElement>('convSettingsBtn').title = other ? `${isNotebook ? 'Les notebooks' : `Les modèles ${isAgy ? 'Antigravity' : 'Claude'}`} n’utilisent ni les étapes ni le prompt système de Poney` : 'Étapes et prompt système de cette conversation';
    document.body.classList.toggle('claude-focus', other);
  }
  headOf(pane)?.classList.toggle('claude', other); // (its own settings button, in a split view)
  const picker = $<HTMLButtonElement>('modelPicker');
  const group = modelGroups.find((g) => g.provider.id === choiceProvider());
  picker.querySelector<HTMLElement>('.model-icon')!.innerHTML = other ? engineIcon(c.engine) : groupIcon(group);
  const local = c.model || settings.config.model;
  // (with several Claude accounts, the conversation's is said beside its model)
  const account = isClaude && claude.accounts.length > 1 ? claudeAccount() : undefined;
  const modelName = isClaude ? claudeModel()?.name ?? c.model ?? 'Claude'
    : isAgy ? agyModel()?.name ?? c.model ?? 'Antigravity'
      : isNotebook ? notebookModel()?.name ?? 'Notebook retiré'
      : group?.models.find((m) => m.id === local)?.name ?? local ?? 'aucun modèle';
  picker.querySelector<HTMLElement>('.model-name')!.textContent = account ? `${modelName} · ${accountShort(account)}` : modelName;
  picker.dataset.tip = account ? `Modèle · ${accountLabel(account)}` : 'Modèle';
  chat.classList.toggle('claude-mode', other);
  $('claudeControls').classList.toggle('hidden', !other);
  chat.querySelector<HTMLElement>('.toggles')!.classList.toggle('hidden', other);
  chat.classList.toggle('notebook-mode', isNotebook);
  $<HTMLTextAreaElement>('input').placeholder = isNotebook ? 'Posez une question à ce notebook…' : 'Décrivez une tâche… (@ pour un fichier, / pour un skill)';
  $('notebookOpenBtn').classList.toggle('hidden', !isNotebook || !notebookModel());
  $('modeSelect').classList.toggle('hidden', isNotebook); // (it only answers: nothing to allow)
  if (isNotebook) $('effortSelect').classList.add('hidden');
  if (!other || isNotebook) return;
  // (a model agy no longer lists, kept from before: its first one, which is the one shown)
  if (isAgy && c.model && antigravity.models.length && !antigravity.models.some((m) => m.value === c.model)) void setChoice({ model: antigravity.models[0].value });
  const levels = isAgy ? [] : claudeModel()?.efforts ?? []; // (Antigravity's models carry their level in their name)
  $<HTMLSelectElement>('effortSelect').innerHTML = levels.map((l) => `<option value="${l}">${EFFORT_LABEL[l] ?? l}</option>`).join('');
  $<HTMLSelectElement>('effortSelect').classList.toggle('hidden', !levels.length);
  $<HTMLSelectElement>('effortSelect').value = c.effort && levels.includes(c.effort) ? c.effort : levels.includes('high') ? 'high' : levels[0] ?? '';
  $<HTMLSelectElement>('modeSelect').querySelector<HTMLOptionElement>('[value="auto"]')!.disabled = isClaude && claudeModel()?.auto === false;
  // (headless, Antigravity cannot ask: Manual keeps its own rules, edits in the project and no command without one)
  $<HTMLSelectElement>('modeSelect').dataset.tip = isAgy ? 'Mode : Auto agit seul, Manuel modifie les fichiers du projet mais ne lance pas de commande (Antigravity ne peut pas demander ici), Plan propose avant d’agir'
    : 'Mode : Auto agit seul, Manuel demande avant chaque action sensible, Plan propose avant d’agir';
  $<HTMLSelectElement>('modeSelect').value = c.mode ?? 'manual';
}

// (a menu opening upward stops below the top bar: the system takes the clicks there before the page does)
function fitBelowBar(menu: HTMLElement, anchor: HTMLElement) {
  const room = anchor.getBoundingClientRect().top - document.querySelector<HTMLElement>('.topbar')!.getBoundingClientRect().bottom - 14;
  menu.style.setProperty('--room', `${Math.max(room, 0)}px`);
}

// The model menu's groups fold, and stay as they were left.
const foldedModels = new Set<string>(((): string[] => { try { const v: unknown = JSON.parse(localStorage.getItem('modelFolded') ?? '[]'); return isStringArray(v) ? v : []; } catch { return []; } })());
function openModelMenu() {
  const menu = $('modelMenu');
  const c = choice();
  menu.innerHTML = '';
  let into: HTMLElement = menu; // (the group the rows go in)
  const row = (engine: EngineName, model: string, name: string, off: boolean, group?: ModelGroup, account?: ClaudeAccount) => {
    const r = into.appendChild(document.createElement('button'));
    r.type = 'button';
    const same = engine === 'claude' ? account?.id === accountId(c) : engine === 'antigravity' || engine === 'notebook' ? true : group?.provider.id === choiceProvider();
    const current = c.model ?? (engine === 'local' ? settings.config.model : engine === 'antigravity' ? agyModel()?.value : engine === 'notebook' ? undefined : claudeModel()?.value);
    r.className = `pm-row model-row${engine === c.engine && same && model === current ? ' selected' : ''}`;
    r.innerHTML = `<span class="pm-icon">${group ? groupIcon(group) : engineIcon(engine)}</span><span class="pm-name">${esc(name)}</span>`;
    r.disabled = off;
    if (off) r.title = 'Une conversation commencée garde son type de modèle';
    r.onclick = () => {
      closeModelMenu();
      const m = account?.models.find((x) => x.value === model);
      setChoice(engine === 'claude' ? { engine, model, provider: account?.id, effort: c.effort ?? (m?.efforts.includes('high') ? 'high' : m?.efforts[0]), mode: c.mode ?? 'manual' }
        : engine === 'antigravity' ? { engine, model, provider: 'antigravity', mode: c.mode ?? 'manual' }
          : engine === 'notebook' ? { engine, model, provider: undefined }
          : { engine, model, provider: group?.provider.id });
    };
  };
  const started = settings.active?.started;
  // (key: the provider's id, whose settings its gear opens)
  const label = (text: string, key: string) => {
    const head = menu.appendChild(document.createElement('button'));
    head.type = 'button';
    head.className = `model-sep${foldedModels.has(key) ? ' folded' : ''}`;
    head.innerHTML = `${CHEVRON}<span></span><span class="model-sep-settings" role="button" data-tip="${key === 'notebook' ? 'Réglages de la base de connaissances' : 'Réglages de ce fournisseur'}" aria-label="Réglages">${GEAR_ICON}</span>`;
    head.querySelector('span')!.textContent = text;
    into = menu.appendChild(div(`model-group${foldedModels.has(key) ? ' hidden' : ''}`));
    const group = into;
    head.onclick = (e) => {
      if (e.target instanceof Element && e.target.closest('.model-sep-settings')) {
        closeModelMenu();
        void (key === 'notebook' ? openSettings('knowledge') : openProviderSettings(key));
        return;
      }
      if (foldedModels.has(key)) foldedModels.delete(key); else foldedModels.add(key);
      try { localStorage.setItem('modelFolded', JSON.stringify([...foldedModels])); } catch {}
      head.classList.toggle('folded', foldedModels.has(key));
      group.classList.toggle('hidden', foldedModels.has(key));
    };
  };
  const agyShown = antigravity.installed && antigravity.enabled;
  const several = modelGroups.filter((g) => g.models.length || g.error).length + claude.accounts.length + Number(agyShown) > 1;
  for (const g of modelGroups) {
    if (several && (g.models.length || g.error)) label(g.name ?? (g.provider.type === 'poney' ? 'Poney' : ''), g.provider.id);
    const mine = (id: string) => c.engine === 'local' && id === (c.model ?? settings.config.model) && g.provider.id === choiceProvider();
    for (const m of g.models) if (!hiddenModel(g.provider.id, m.id) || mine(m.id)) row('local', m.id, m.name, started && c.engine !== 'local', g);
    if (g.error) into.appendChild(div('pm-row muted', `<span class="pm-icon">${groupIcon(g)}</span><span class="pm-name">${esc(g.name)} : injoignable</span>`));
    into = menu;
  }
  if (!modelGroups.some((g) => g.models.length || g.error)) menu.appendChild(div('pm-row muted', 'aucun modèle local'));
  // One group per Claude account; a conversation goes on with another one (its session follows).
  for (const a of claude.accounts) {
    if (several) label(accountLabel(a), a.id);
    for (const m of a.models) if (!hiddenModel(a.id, m.value) || (c.engine === 'claude' && accountId(c) === a.id && m.value === claudeModel()?.value)) row('claude', m.value, m.name, Boolean(started) && c.engine !== 'claude', undefined, a);
    if (!a.loggedIn) {
      const hint = into.appendChild(document.createElement('button'));
      hint.type = 'button';
      hint.className = 'pm-row model-row model-hint';
      hint.innerHTML = `<span class="pm-icon">${CLAUDE_ICON}</span><span class="pm-name">Se connecter…</span>`;
      hint.onclick = () => { closeModelMenu(); loginClaude(a.id); };
    }
  }
  if (agyShown) {
    if (several) label('Antigravity', 'antigravity');
    for (const m of antigravity.models) if (!hiddenModel('antigravity', m.value) || (c.engine === 'antigravity' && m.value === agyModel()?.value)) row('antigravity', m.value, m.name, Boolean(started) && c.engine !== 'antigravity');
    if (antigravity.error) into.appendChild(div('pm-row muted', `<span class="pm-icon">${AGY_ICON}</span><span class="pm-name">${esc(antigravity.error)}</span>`));
    into = menu;
  }
  // The notebooks of the knowledge base: each message is asked to the one chosen.
  if (settings.config.notebooks.length) {
    label('Base de connaissances', 'notebook');
    for (const n of settings.config.notebooks) row('notebook', n.id, n.name, Boolean(started) && c.engine !== 'notebook');
    into = menu;
  }
  fitBelowBar(menu, $<HTMLButtonElement>('modelPicker'));
  menu.classList.remove('hidden');
}
function closeModelMenu() { for (const p of panes) p.root.querySelector('#modelMenu')!.classList.add('hidden'); }
window.addEventListener('resize', closeModelMenu);
document.addEventListener('click', closeModelMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModelMenu(); });

form.addEventListener('change', async (e) => {
  const el = e.target as HTMLInputElement;
  if (!el.name) return;
  let value = el.type === 'number' ? (el.value.trim() === '' ? null : Number(el.value)) : el.type === 'checkbox' ? el.checked : el.value;
  const patch: Record<string, unknown> = { [el.name]: value };
  if (el.name === 'provider') {
    patch.baseUrl = value === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234/v1';
    patch.model = '';
  }
  settings = await window.api.setConfig(patch);
  renderSettings();
  refreshGauge();
  if (el.name === 'torProxy') scheduleTorStatus();
});

// ---------- providers ----------
const fieldIn = (parent: HTMLElement, label: string, value: string | number | undefined, onChange: (v: string) => unknown, attrs: Record<string, string | number> = {}) => {
  const l = parent.appendChild(document.createElement('label'));
  l.textContent = label;
  const i = l.appendChild(document.createElement('input'));
  Object.assign(i, attrs);
  i.value = String(value ?? '');
  i.onchange = () => onChange(i.value.trim());
  return i;
};
async function changeProvider(call: Promise<PublicSettings>) {
  settings = await call;
  renderSettings();
  refreshGauge();
  refreshModels();
}
/** A model hidden from the menu, in its provider's settings (the conversation's own stays). */
const hiddenModel = (provider: string | undefined, model: string) => Boolean(provider && settings.providers.find((p) => p.id === provider)?.hiddenModels?.includes(model));
/** The models of a provider, each with its box: unticked, it leaves the model menu. */
function modelChecks(card: HTMLElement, p: Provider, models: { id: string; name: string }[]) {
  if (!models.length) return;
  const box = card.appendChild(div('provider-models'));
  const hidden = p.hiddenModels ?? [];
  box.appendChild(div('provider-models-head', `Modèles affichés <span class="muted">${models.filter((m) => !hidden.includes(m.id)).length} / ${models.length}</span>`));
  for (const m of models) {
    const row = box.appendChild(document.createElement('label'));
    row.className = 'provider-check';
    row.appendChild(shownBox(p, m.id));
    row.appendChild(document.createElement('span')).textContent = m.name;
    if (m.name !== m.id) row.title = m.id;
  }
}
/** Once a switch's knob has slid: the settings drawn again replace it. */
const afterSlide = (then: () => void) => setTimeout(then, 200);
/** The box that shows a model in the menu, or hides it. */
function shownBox(p: Provider, model: string) {
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'switch';
  check.checked = !p.hiddenModels?.includes(model);
  check.title = 'Affiché dans le menu des modèles';
  check.onchange = () => {
    const hidden = new Set(p.hiddenModels ?? []);
    if (check.checked) hidden.delete(model); else hidden.add(model);
    afterSlide(() => changeProvider(window.api.updateProvider(p.id, { hiddenModels: [...hidden] })));
  };
  return check;
}
// The providers' cards are folded, but for those opened (until the app closes): an added one is.
const openProviders = new Set<string>();
function providerCard(p: Provider) {
  const card = div(`provider-card${p.enabled ? '' : ' off'}${openProviders.has(p.id) ? '' : ' folded'}`);
  card.dataset.provider = p.id;
  const group = modelGroups.find((g) => g.provider.id === p.id);
  const head = card.appendChild(div('provider-head'));
  head.innerHTML = `<span class="provider-chev">${CHEVRON}</span><span class="pm-icon">${p.type === 'claude' || p.type === 'antigravity' ? engineIcon(p.type) : groupIcon(group)}</span><span class="provider-name"></span><div class="spacer"></div><label>Activé <input type="checkbox" class="switch"></label>`;
  head.onclick = (e) => {
    if (e.target instanceof Element && e.target.closest('label, button, input')) return;
    if (openProviders.has(p.id)) openProviders.delete(p.id); else openProviders.add(p.id);
    card.classList.toggle('folded', !openProviders.has(p.id));
  };
  head.querySelector<HTMLElement>('.provider-name')!.textContent = p.name || group?.name || 'Serveur';
  const on = head.querySelector<HTMLInputElement>('input')!;
  on.checked = p.enabled;
  on.onchange = () => afterSlide(() => changeProvider(window.api.updateProvider(p.id, { enabled: on.checked })));
  return card;
}
/** The red bin that removes a provider, after a confirmation. */
function removeButton(head: HTMLElement, p: Provider, tip: string, question: string) {
  const remove = head.appendChild(document.createElement('button'));
  remove.type = 'button';
  remove.className = 'provider-remove';
  remove.innerHTML = TRASH_ICON;
  remove.dataset.tip = tip;
  remove.setAttribute('aria-label', tip);
  remove.onclick = (e) => {
    e.stopPropagation();
    if (confirm(question)) changeProvider(window.api.removeProvider(p.id));
  };
}
function serverCard(p: Provider) {
  const card = providerCard(p);
  removeButton(card.querySelector<HTMLElement>('.provider-head')!, p, 'Supprimer ce serveur', 'Supprimer ce serveur ? Ses conversations restent lisibles.');
  const update = (patch: Partial<Provider>) => changeProvider(window.api.updateProvider(p.id, patch));
  fieldIn(card, 'Nom', p.name, (name) => update({ name }), { placeholder: 'automatique' });
  const type = card.appendChild(document.createElement('label'));
  type.textContent = 'Type';
  const select = type.appendChild(document.createElement('select'));
  select.innerHTML = '<option value="openai">Compatible OpenAI (LM Studio, llama.cpp, vLLM…)</option><option value="ollama">Ollama (API native)</option>';
  select.value = p.type;
  select.onchange = () => update({ type: select.value as ProviderType, baseUrl: select.value === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234/v1' });
  fieldIn(card, 'URL', p.baseUrl, (baseUrl) => update({ baseUrl }), { placeholder: 'http://localhost:1234/v1' });
  fieldIn(card, 'Clé API (optionnelle)', p.apiKey, (apiKey) => update({ apiKey }), { type: 'password', autocomplete: 'off' });
  modelChecks(card, p, modelGroups.find((g) => g.provider.id === p.id)?.models ?? []);
  return card;
}
async function poneyCard(p: Provider) {
  const card = providerCard(p);
  const engine = await window.api.engineStatus();
  const state = card.appendChild(div('muted'));
  state.textContent = !engine.supported ? 'Pas encore disponible sur cette machine.'
    : engine.loaded.length ? `En mémoire : ${engine.loaded.map((m) => m.id).join(', ')}`
      : engine.installed ? 'Prêt. Les modèles se chargent au premier message.' : 'Le moteur sera téléchargé à la première utilisation d’un de ces modèles.';
  if (!engine.supported) return card;
  const folder = card.appendChild(document.createElement('button'));
  folder.type = 'button';
  folder.className = 'glass-btn provider-folder';
  folder.innerHTML = `${FILE_MANAGER_ICON}<span>Ouvrir le dossier des modèles</span>`;
  folder.title = engine.folder;
  folder.onclick = () => window.api.openModelsFolder();
  const options = settings.engine;
  fieldIn(card, 'Décharger un modèle inactif après (minutes)', options.idleMinutes, (v) => changeProvider(window.api.setEngineOptions({ idleMinutes: Math.max(1, Number(v) || 15) })), { type: 'number', min: 1 });
  fieldIn(card, 'Cache de prompt sur disque (Go)', options.cacheGb, (v) => changeProvider(window.api.setEngineOptions({ cacheGb: Math.max(0, Number(v) || 0) })), { type: 'number', min: 0 });
  for (const m of modelGroups.find((g) => g.provider.id === p.id)?.models ?? []) {
    const row = card.appendChild(div('provider-model'));
    row.appendChild(shownBox(p, m.id));
    row.appendChild(document.createElement('span')).textContent = m.name;
    row.title = 'Taille du contexte de ce modèle, en tokens. Vide : celle des réglages. Elle s’applique au message suivant.';
    const i = row.appendChild(document.createElement('input'));
    Object.assign(i, { type: 'number', min: 2048, step: 1024, placeholder: String(settings.config.numCtx), value: settings.modelContexts?.[m.id] ?? '' });
    i.onchange = () => changeProvider(window.api.setModelContext(m.id, Number(i.value) || null));
  }
  return card;
}
/** A Claude account: who it is logged in as; a name to tell it apart; the login. */
function claudeCard(p: Provider) {
  const card = providerCard(p);
  const head = card.querySelector<HTMLElement>('.provider-head')!;
  const a = claude.accounts.find((x) => x.id === p.id);
  head.querySelector<HTMLElement>('.provider-name')!.textContent = a ? accountLabel(a) : p.name || 'Compte Claude';
  if (p.id !== 'claude') {
    removeButton(head, p, 'Supprimer ce compte', 'Supprimer ce compte Claude de Poney ? Il y est déconnecté, et ses conversations ne pourront plus continuer (elles restent lisibles).');
  }
  const state = card.appendChild(div('muted'));
  state.textContent = !claude.installed ? 'Claude n’est pas installé sur cette machine.'
    : !a ? '' : a.loggedIn ? `Connecté : ${a.email ?? 'compte inconnu'}${a.plan ? ` (${a.plan})` : ''}` : 'Non connecté.';
  if (p.id === 'claude') state.title = 'Le compte de cette machine, partagé avec Claude Code et l’application Claude.';
  fieldIn(card, 'Nom', p.name === 'Claude' ? '' : p.name, (name) => changeProvider(window.api.updateProvider(p.id, { name: name || (p.id === 'claude' ? 'Claude' : '') })), { placeholder: a?.email ?? 'automatique' });
  if (claude.installed && a && (!a.loggedIn || p.id !== 'claude')) {
    const login = card.appendChild(document.createElement('button'));
    login.type = 'button';
    login.className = 'ghost provider-folder';
    login.textContent = a.loggedIn ? 'Changer de compte…' : 'Se connecter…';
    login.onclick = () => loginClaude(p.id);
  }
  // The plan's limits: the session (5 hours), the week.
  if (claude.installed && a?.loggedIn) limitsBox(card, async () => {
    const u = await window.api.claudeUsage(p.id);
    return u ? [{ rows: [{ name: 'Session (5 h)', used: u.utilization, resetsAt: u.resetsAt }, ...(u.weekly ? [{ name: 'Semaine', used: u.weekly.utilization, resetsAt: u.weekly.resetsAt }] : [])] }] : null;
  });
  modelChecks(card, p, a?.models.map((m) => ({ id: m.value, name: m.name })) ?? []);
  return card;
}

/** A plan's limits: a bar each, the share used, and when it starts again. */
interface LimitRow { name: string; used: number | null; resetsAt: string | number | null; note?: string }
function limitRows(box: HTMLElement, rows: LimitRow[]) {
  for (const r of rows) {
    const row = box.appendChild(div('limit-row'));
    row.innerHTML = '<span class="limit-name"></span><span class="limit-bar"><span class="limit-fill"></span></span><span class="limit-value"></span><span class="limit-reset"></span>';
    row.querySelector<HTMLElement>('.limit-name')!.textContent = r.name;
    const used = r.used === null ? null : Math.round(r.used);
    row.querySelector<HTMLElement>('.limit-fill')!.style.width = `${Math.min(100, used ?? 0)}%`;
    row.querySelector<HTMLElement>('.limit-value')!.textContent = used === null ? '—' : `${used} %`;
    row.querySelector<HTMLElement>('.limit-reset')!.textContent = r.note ?? (r.resetsAt ? `Remise à zéro le ${resetDate(r.resetsAt)}` : '');
    row.classList.toggle('warn', (used ?? 0) >= 80);
    row.classList.toggle('full', (used ?? 0) >= 100);
    row.classList.toggle('none', used === null);
  }
}
/** The limits of a provider, filled when they come (null: not known). */
function limitsBox(card: HTMLElement, load: () => Promise<{ title?: string; rows: LimitRow[] }[] | null>) {
  const box = card.appendChild(div('provider-limits'));
  box.appendChild(div('muted')).textContent = 'Utilisation…';
  load().catch(() => null).then((groups) => {
    box.replaceChildren();
    if (!groups?.length) {
      box.appendChild(div('muted')).textContent = 'Utilisation indisponible pour l’instant.';
      return;
    }
    for (const g of groups) {
      if (g.title) box.appendChild(div('limit-group')).textContent = g.title;
      limitRows(box, g.rows);
    }
  });
}

function antigravityCard(p: Provider) {
  const card = providerCard(p);
  card.querySelector<HTMLElement>('.provider-name')!.textContent = 'Antigravity';
  const state = card.appendChild(div('muted'));
  state.textContent = !antigravity.installed ? 'Antigravity n’est pas installé sur cette machine : installez sa ligne de commande (agy), puis lancez « agy » une fois dans un terminal pour vous connecter.'
    : !p.enabled ? '' : antigravity.error ?? `${antigravity.models.length} modèle${antigravity.models.length > 1 ? 's' : ''}, avec la connexion de cette machine.`;
  // The quota of each group of models: its 5 hours, its week.
  if (antigravity.installed && p.enabled) limitsBox(card, async () => (await window.api.antigravityUsageGroups()).map((g) => ({
    title: g.group,
    rows: [g.fiveHour, g.weekly].flatMap((l, i) => (!l ? [] : [{
      name: i ? 'Semaine' : 'Session (5 h)',
      used: l.disabled ? null : (1 - l.remaining) * 100,
      resetsAt: l.resetsAt,
      ...(l.disabled ? { note: 'Sans objet pour l’instant' } : {}),
    }])),
  })));
  if (antigravity.installed && p.enabled) agyBrowserSwitch(card);
  modelChecks(card, p, antigravity.models.map((m) => ({ id: m.value, name: m.name })));
  return card;
}

/** Poney's browser for Antigravity: a server in agy's global MCP configuration, said as such. */
function agyBrowserSwitch(card: HTMLElement) {
  const box = card.appendChild(div('provider-models'));
  const row = box.appendChild(document.createElement('label'));
  row.className = 'provider-check';
  const check = row.appendChild(document.createElement('input'));
  check.type = 'checkbox';
  check.className = 'switch';
  check.checked = settings.config.agyBrowser;
  row.appendChild(document.createElement('span')).textContent = 'Navigateur de Poney';
  const note = box.appendChild(div('muted'));
  note.textContent = 'Antigravity teste dans le panneau Navigateur de sa conversation, comme Claude. agy ne lit ses serveurs MCP que dans sa configuration globale : Poney y inscrit un serveur « poney » (~/.gemini/config/mcp_config.json), sans outil quand agy tourne hors de Poney, et le retire si vous désactivez ceci.';
  check.onchange = () => afterSlide(async () => {
    try {
      settings = await window.api.setConfig({ agyBrowser: check.checked });
    } catch (e) {
      check.checked = settings.config.agyBrowser;
      note.textContent = errorMessage(e);
    }
  });
}

// ---------- Claude login ----------
// Claude's page opens in the browser; the login comes back by itself, or with a code the page shows.
const loginDialog = $<HTMLDialogElement>('claudeLoginDialog');
async function loginClaude(id: string) {
  const a = claude.accounts.find((x) => x.id === id);
  const p = settings.providers.find((x) => x.id === id);
  $('claudeLoginAccount').textContent = a ? accountLabel(a) : p?.name || 'ce compte';
  $<HTMLInputElement>('claudeLoginCode').value = '';
  $('claudeLoginError').textContent = '';
  loginDialog.showModal();
  const ok = await window.api.claudeLogin(id).catch(() => false);
  claude = await window.api.claudeStatus().catch(() => claude);
  const now = claude.accounts.find((x) => x.id === id);
  if (ok && now?.loggedIn) {
    loginDialog.close();
    $('status').textContent = `Claude connecté : ${now.email ?? accountLabel(now)}`;
  } else if (loginDialog.open) $('claudeLoginError').textContent = 'La connexion n’a pas abouti. Réessayez, ou annulez.';
  renderChoice();
  if (settingsDialog.open) renderProviders();
}
$('claudeLoginForm').onsubmit = (e) => {
  e.preventDefault();
  const code = $<HTMLInputElement>('claudeLoginCode').value.trim();
  if (code) window.api.claudeLoginCode(code);
};
$<HTMLButtonElement>('claudeLoginCancel').onclick = () => {
  window.api.claudeLoginCancel();
  loginDialog.close();
};
loginDialog.addEventListener('cancel', () => window.api.claudeLoginCancel()); // (Escape)

async function renderProviders() {
  const cards = await Promise.all((settings.providers ?? []).map((p) => (p.type === 'poney' ? poneyCard(p) : p.type === 'claude' ? claudeCard(p) : p.type === 'antigravity' ? antigravityCard(p) : serverCard(p))));
  $('providersList').replaceChildren(...cards);
}
$<HTMLButtonElement>('addProvider').onclick = async () => {
  const before = new Set(settings.providers.map((p) => p.id));
  const after = await window.api.addProvider({ baseUrl: 'http://localhost:1234/v1' });
  for (const p of after.providers) if (!before.has(p.id)) openProviders.add(p.id);
  await changeProvider(Promise.resolve(after));
};
$<HTMLButtonElement>('addClaudeAccount').onclick = async () => {
  const added = await window.api.addClaudeAccount();
  openProviders.add(added.id);
  await changeProvider(Promise.resolve(added.settings));
  claude = await window.api.claudeStatus().catch(() => claude);
  loginClaude(added.id);
};
// ---------- Tor connection status ----------
let torTimer: ReturnType<typeof setTimeout> | undefined;

function renderTorStatus(s: TorStatus) {
  $('torStateBig').className = `tor-state ${s.state}`;
  for (const p of panes) inPane(p, () => {
    $('torState').className = `tor-state ${s.state}`;
    $('torState').textContent = s.state === 'bootstrapping' || s.state === 'stuck' ? ` ${s.progress} %`
      : s.state === 'reconnecting' ? ' reconnexion' : s.state === 'degraded' ? ' lent' : '';
    $('torToggleLabel').dataset.tip = s.state === 'disabled'
      ? 'Tor : recherche web et lecture de pages via Tor (réglages : ⚙︎ › Confidentialité)'
      : `Tor : ${s.detail}${s.proxy ? ` — ${s.proxy.replace('socks5h://', '')}` : ''}`;
  });
  $('torStatusLine').textContent = s.detail;
}

async function refreshTorStatus() {
  try {
    renderTorStatus(await window.api.torStatus());
  } catch {}
}

/** Polls Tor's state while it is enabled (local control port; a test connection at most every 30 s otherwise). */
function scheduleTorStatus() {
  clearInterval(torTimer);
  torTimer = undefined;
  if (!settings.config.torEnabled) {
    renderTorStatus({ state: 'disabled', detail: 'Tor désactivé' });
    return;
  }
  refreshTorStatus();
  torTimer = setInterval(refreshTorStatus, 3000);
}

$<HTMLButtonElement>('torNewnym').onclick = async () => {
  $('torResult').textContent = 'Demande de nouveaux circuits…';
  const r = await window.api.torNewCircuits();
  $('torResult').textContent = r.ok
    ? 'Nouveaux circuits demandés : les prochaines requêtes les utiliseront.'
    : '✗ Impossible : le port de contrôle de Tor n’est pas accessible.';
  refreshTorStatus();
};
$<HTMLButtonElement>('torTest').onclick = async () => {
  const out = $('torResult');
  out.textContent = 'Test en cours…';
  const r = await window.api.checkTor();
  out.textContent = r.ok
    ? (r.isTor ? `✓ Connecté via Tor (${r.proxy?.replace('socks5h://', '')}), IP de sortie ${r.ip}` : `⚠ Le proxy répond mais le trafic ne sort pas par Tor (IP ${r.ip})`)
    : `✗ ${r.error}`;
};
/** A dialog with its categories on the left: returns the function that shows one. */
function navDialog(dialog: HTMLElement) {
  const show = (page?: string) => {
    for (const b of dialog.querySelectorAll<HTMLElement>('.dialog-nav button')) b.classList.toggle('active', b.dataset.page === page);
    for (const p of dialog.querySelectorAll<HTMLElement>('.nav-page')) p.classList.toggle('hidden', p.dataset.page !== page);
    dialog.querySelector<HTMLElement>('.nav-pages')!.scrollTop = 0;
  };
  dialog.querySelector<HTMLElement>('.dialog-nav')!.onclick = (e) => { const { page } = (e.target as HTMLElement).dataset; if (page) show(page); };
  show(dialog.querySelector<HTMLElement>('.dialog-nav button')!.dataset.page);
  return show;
}
/** A click beside a dialog closes it; with changes not saved, it only nudges it. */
function closeOnOutside(dialog: HTMLDialogElement, unsaved: () => boolean = () => false) {
  let pressed = false; // (a selection dragged out of the dialog is not a click beside it)
  dialog.addEventListener('mousedown', (e) => { pressed = e.target === dialog; });
  dialog.addEventListener('click', (e) => {
    if (e.target !== dialog || !pressed || ctxMenu.matches(':popover-open')) return;
    if (!unsaved()) return dialog.close();
    dialog.animate([{ transform: 'none' }, { transform: 'scale(1.015)' }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
  });
}
const settingsDialog = $<HTMLDialogElement>('settingsDialog');
closeOnOutside(settingsDialog);
closeOnOutside($<HTMLDialogElement>('projectDialog'));
const showSettingsPage = navDialog(settingsDialog);
async function openSettings(page?: string) {
  changeRemotes(window.api.remotesStatus);
  void showKnowledge();
  if (page) showSettingsPage(page);
  const drawn = renderProviders();
  refreshModels(); // (a server started or stopped since)
  if (!settingsDialog.open) settingsDialog.showModal();
  await drawn;
}
/** A provider's settings, from its section of the model menu: its card opened, in view. */
async function openProviderSettings(id: string) {
  openProviders.add(id);
  await openSettings('providers');
  const card = [...$('providersList').querySelectorAll<HTMLElement>('.provider-card')].find((c) => c.dataset.provider === id);
  if (!card) return;
  card.scrollIntoView({ block: 'start', behavior: 'smooth' });
  card.classList.remove('flash');
  void card.offsetWidth; // (the flash starts again)
  card.classList.add('flash');
}
$<HTMLButtonElement>('settingsBtn').onclick = () => openSettings();
$<HTMLButtonElement>('closeSettings').onclick = () => settingsDialog.close();
window.api.onOpenSettings(() => openSettings()); // (the application menu, ⌘,)
/** A new project: a folder to choose, and a new conversation in it. */
async function addProject() {
  rememberScroll();
  await flushDraft();
  const before = activeDir();
  settings = await window.api.chooseWorkspace();
  renderSettings();
  if (activeDir() !== before) onWorkspaceChanged();
}
function onWorkspaceChanged() {
  setRunning(false); // a new conversation there (the one shown before goes on in the background)
  clearTranscript();
  setInput('');
  closeViewer();
  expanded.clear();
  refreshConversations();
  refreshTree();
  refreshPromptBadge();
  refreshGauge();
}

// A plan, in the conversation: its tasks, with the state of each. The sub-agent that
// carries out a task has no card of its own: a click on the task shows its work.
let planBlock: PlanBlock | null = null; // the plan being carried out: { el, tasks, agents (title -> action id) }
const planTitle = (t: PlanTask) => taskParts(t.text).head.slice(0, 60); // (the title of its sub-agent)

function startPlanBlock(card: HTMLElement) {
  const el = div('plan-panel', '<div class="plan-head" role="button"><span class="plan-title">Plan</span><span class="plan-count"></span><span class="plan-chev">▾</span></div><ol class="plan-list"></ol>');
  const resume = card.querySelector<HTMLElement>('.resume-btn');
  if (resume) el.querySelector<HTMLElement>('.plan-head')!.append(resume);
  el.querySelector<HTMLElement>('.plan-head')!.onclick = () => el.classList.toggle('collapsed');
  el.querySelector<HTMLElement>('.plan-list')!.onclick = (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-agent]');
    if (!li) return;
    if ((e.target as HTMLElement).closest<HTMLElement>('.resume-btn')) resumeFromAction(Number(li.dataset.agent));
    else openAgentPanel(Number(li.dataset.agent));
  };
  onWheelClick(el.querySelector<HTMLElement>('.plan-list')!, (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-agent]');
    if (li) openAgentPanel(Number(li.dataset.agent), { beside: true });
  });
  add(el);
  planBlock = { el, tasks: [], agents: new Map() };
}

function renderPlan(tasks: PlanTask[]) {
  if (!planBlock) return;
  planBlock.tasks = tasks;
  const { el, agents } = planBlock;
  const done = tasks.filter((t) => t.status === 'done').length;
  el.querySelector<HTMLElement>('.plan-count')!.textContent = `${done}/${tasks.length}`;
  el.querySelector<HTMLElement>('.plan-list')!.innerHTML = tasks.map((t) => {
    // (the commands of a step, which parsePlan puts in its task, as a list under it)
    const { head, parts } = taskParts(t.text);
    const sub = parts.length ? `<ul class="plan-parts">${parts.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '';
    const agent = agents.get(planTitle(t));
    const resume = agent !== undefined && cards.get(agent)?.querySelector<HTMLElement>('.resume-btn') ? '<button class="resume-btn" type="button" title="Relancer cette action et reprendre la conversation à partir d’elle (la suite est retirée)">↻ Reprendre d’ici</button>' : '';
    return `<li class="${t.status}${agent === shownAgent() && agent !== undefined ? ' shown' : ''}"${agent === undefined ? '' : ` data-agent="${agent}" title="Voir son travail dans le panneau de droite"`}><span class="plan-dot"></span><div class="plan-text"><span>${esc(head)}</span>${sub}</div>${t.parallel ? '<span class="tag">en parallèle</span>' : ''}${resume}</li>`;
  }).join('');
  markWaiting();
}
/** A sub-agent waiting for an approval: the state of its task says so. */
function markWaiting() {
  for (const li of chat.querySelectorAll<HTMLElement>('.plan-list li[data-agent]')) {
    li.classList.toggle('waiting', Boolean(agentViews.get(Number(li.dataset.agent))?.querySelector<HTMLElement>('.approval')));
  }
  // (a sub-agent's card: yellow while it waits for an approval)
  for (const [id, view] of agentViews) cards.get(id)?.classList.toggle('waiting', Boolean(view.querySelector('.approval')));
}

// ---------- a sub-agent's work, in a tab of the side panel ----------
// A click on its card replaces the conversation's last one, a middle click opens it in a tab of its own. The tab is its
// conversation's: it is in the bar while that one is shown.
function onWheelClick(el: HTMLElement, run: (e: MouseEvent) => void) {
  el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  el.addEventListener('auxclick', (e) => { if (e.button === 1) run(e); });
}
let agentTabs: AgentTab[] = [];
const lastAgent = new Map<string | null, AgentTab>(); // conversation -> its sub-agent shown last
let agentViews = new Map<number, HTMLElement>(); // sub-agent action id -> its view (task, log, report)
let panelAgent: number | null = null;
let panelPane: Pane | null = null; // (the pane of the sub-agent shown: action ids are each conversation's own)
/** The sub-agent shown in the side panel, if it is one of the pane worked in. */
const shownAgent = () => (panelPane === pane ? panelAgent : null);
const shownAgentTab = () => (panelPane ? agentTabs.find((t) => t.id === panelAgent && t.key === sessionOf(panelPane!)) : undefined);
/** The pane of a sub-agent's conversation, when it is shown there. */
const paneOfAgent = (t: AgentTab) => shownPanes().find((p) => sessionOf(p) === t.key && inPane(p, () => hasAgent(t.id)));
/** A sub-agent of the conversation of the pane worked in, its turn drawn or not. */
const hasAgent = (id: number) => agentViews.has(id) || pastTurnOf(id) !== undefined;
function pastTurnOf(agent: number) {
  const past = pasts.get(transcript);
  const turn = past?.agents.get(agent);
  return past && turn !== undefined && turn < past.drawn ? turn : undefined;
}

function renderAgentPanelHead() {
  const card = cards.get(shownAgent() ?? -1);
  $('agentPanelTitle').textContent = card?.querySelector<HTMLElement>('.summary')!.textContent || '';
  $('agentPanelInfo').textContent = card ? (card.classList.contains('running') ? 'en cours' : card.classList.contains('ok') ? 'terminé' : 'échec') : '';
  document.querySelectorAll<HTMLElement>('.card.subagent.shown').forEach((c) => c.classList.remove('shown'));
  card?.classList.add('shown');
  document.querySelectorAll<HTMLElement>('.plan-list li.shown').forEach((li) => li.classList.remove('shown'));
  for (const li of chat.querySelectorAll<HTMLElement>('.plan-list li[data-agent]')) li.classList.toggle('shown', Number(li.dataset.agent) === shownAgent());
  renderGauge(agentContext.get(shownAgent() ?? -1), $('agentPanelGauge'), { sub: true });
}

function openAgentPanel(id: number, { beside = false } = {}) {
  const view = agentViews.get(id);
  const turn = pastTurnOf(id);
  if (!view && turn !== undefined) { // (in a turn not drawn yet)
    const p = pane;
    return void drawPast(p, turn).then((drawn) => { if (drawn) inPane(p, () => openAgentPanel(id, { beside })); });
  }
  if (!view || !leaveEditor(null)) return; // (a file being edited stays: the user said so)
  const key = sessionOf(pane);
  const before = shownTab();
  let tab = agentTabs.find((t) => t.id === id && t.key === key);
  if (!tab) {
    const last = lastAgent.get(key);
    const title = cards.get(id)?.querySelector<HTMLElement>('.summary')?.textContent || 'Sous-agent';
    tab = { kind: 'agent', n: !beside && last ? last.n : before?.dir === activeDir() ? placeAfter(before.n) : placeAfter(), dir: activeDir(), key, id, title };
    if (!beside && last) agentTabs = agentTabs.filter((t) => t !== last);
    agentTabs.push(tab);
  }
  if (before) swapPanel();
  keepAgentScroll();
  lastAgent.set(key, tab);
  closeViewer(); // (one side panel at a time)
  if (liveBubble) closeLivePanel();
  closeBrowser({ now: true });
  panelAgent = id;
  panelPane = pane;
  const body = $('agentPanelBody');
  body.replaceChildren(view);
  $('agentPanel').classList.remove('hidden');
  renderAgentPanelHead();
  body.scrollTop = tab.scroll ?? body.scrollHeight; // (at the end: what it is doing now)
  renderTabs();
}
/** Where the sub-agent shown is scrolled to, for its tab; none at the end, which it goes on following. */
function keepAgentScroll() {
  const tab = shownAgentTab();
  const body = $('agentPanelBody');
  if (tab && body.firstChild) tab.scroll = body.scrollHeight - body.scrollTop - body.clientHeight < 80 ? undefined : body.scrollTop;
}

function closeAgentPanel() {
  keepAgentScroll();
  panelAgent = null;
  panelPane = null;
  $('agentPanel').classList.add('hidden');
  $('agentPanelBody').replaceChildren();
  document.querySelectorAll<HTMLElement>('.card.subagent.shown, .plan-list li.shown').forEach((c) => c.classList.remove('shown'));
}

// ---------- the conversation's memory (notes kept with <remember>) ----------
let memoryNotes: string[] = [];
function renderMemory(notes: string[] = memoryNotes) {
  memoryNotes = notes;
  $('memoryCount').textContent = String(notes.length);
  $<HTMLButtonElement>('memoryBtn').classList.toggle('has-notes', notes.length > 0);
  const list = $('memoryList');
  list.innerHTML = notes.length ? '' : '<li class="empty-note">Aucune note pour l’instant.</li>';
  notes.forEach((n, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="memory-text"></span><button class="ghost icon" type="button" title="Retirer cette note">✕</button>';
    li.querySelector<HTMLElement>('.memory-text')!.textContent = n;
    li.querySelector<HTMLElement>('button')!.onclick = () => saveMemory(memoryNotes.filter((_, k) => k !== i));
    list.appendChild(li);
  });
}
async function saveMemory(notes: string[]) {
  try {
    renderMemory(await window.api.setMemory(notes));
  } catch (e) {
    $('status').textContent = errorText(e);
  }
}

function clearTranscript() {
  closeQuestionnaire();
  closePanelsOfPane();
  pasts.delete(transcript);
  agentViews.clear();
  agentContext.clear();
  renderMemory([]);
  planBlock = null;
  transcript.innerHTML = '';
  bubbles.clear();
  cards.clear();
  renderWelcome();
}

// ---------- new conversation page ----------
const GEAR_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.1"/><path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6"/><circle cx="8" cy="8" r="4.6"/></svg>';
const CHEVRON = '<svg class="picker-chev" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/** The project of the conversation shown (OFF_KEY outside projects), null if none. */
const activeProject = () => offMode() ? OFF_KEY : activeDir() || null;
/** The project of the last conversation looked at, for the next new one. */
function rememberProject() {
  const key = activeProject();
  try { if (key) localStorage.setItem('lastProject', key); } catch {}
}
/** Where a new conversation goes: the project listed in the sidebar, else that of the last conversation looked at, else outside projects. */
function defaultProject() {
  if (projectFilter !== ALL) return projectFilter;
  let last = null;
  try { last = localStorage.getItem('lastProject'); } catch {}
  return last && projectKeys().includes(last) ? last : OFF_KEY;
}

// The same at launch and for a new conversation: a title, the project it will
// work in (a picker like the sidebar's), and the input just below, higher up in
// the page until the conversation starts.
function renderWelcome() {
  const el = document.createElement('div');
  el.id = 'empty';
  el.className = 'empty';
  el.innerHTML = `<h1>Que dois-je construire ?</h1>
    <p>L’agent lit et modifie les fichiers du projet, lance des commandes, cherche sur le web, et teste son code avant de conclure.</p>
    <div class="welcome-project"><span class="muted">Dans</span>
      <div class="welcome-picker-wrap">
        <button id="welcomePicker" class="project-picker" type="button"><span class="picker-icon"></span><span class="picker-name"></span>${CHEVRON}</button>
        <div id="welcomeMenu" class="project-menu hidden"></div>
      </div>
    </div>
    <p class="welcome-hint muted"></p>`;
  transcript.appendChild(el);
  chat.classList.add('fresh');
  $('welcomePicker').onclick = (e) => {
    e.stopPropagation();
    if ($('welcomeMenu').classList.contains('hidden')) openWelcomeMenu(); else closeWelcomeMenu();
  };
  $('welcomeMenu').onclick = (e) => e.stopPropagation();
  renderWelcomeProject();
}

function renderWelcomeProject() {
  const picker = $('welcomePicker');
  if (!picker || !settings) return;
  const key = activeProject();
  picker.querySelector<HTMLElement>('.picker-icon')!.innerHTML = key ? projectGlyph(key) : '';
  picker.querySelector<HTMLElement>('.picker-name')!.textContent = key ? projectLabel(key) : 'Choisir un projet…';
  picker.title = key && key !== OFF_KEY ? key : '';
  chat.querySelector<HTMLElement>('#empty .welcome-hint')!.textContent = key === OFF_KEY
    ? 'Hors projet : les fichiers de l’agent restent dans un dossier propre à cette conversation.'
    : '';
}

function openWelcomeMenu() {
  const menu = $('welcomeMenu');
  menu.innerHTML = '';
  const row = (icon: string, name: string, title: string, onclick: () => unknown, selected = false) => {
    const r = document.createElement('div');
    r.className = `pm-row${selected ? ' selected' : ''}`;
    r.innerHTML = `<span class="pm-icon">${icon}</span><span class="pm-name"></span>`;
    r.querySelector<HTMLElement>('.pm-name')!.textContent = name;
    r.title = title;
    r.onclick = () => { closeWelcomeMenu(); onclick(); };
    menu.appendChild(r);
  };
  for (const key of projectKeys().filter((k) => k !== ALL)) {
    row(projectGlyph(key), projectLabel(key), key === OFF_KEY ? '' : key,
      () => key !== activeProject() && newConversationIn(key === OFF_KEY ? null : key, { keepText: true }), key === activeProject());
  }
  menu.appendChild(div('pm-sep'));
  row('＋', 'Ajouter un projet…', 'Choisir un dossier', addProject);
  row(CLONE_ICON, 'Ajouter depuis un dépôt distant…', 'Cloner un dépôt Git dans un nouveau dossier', openCloneDialog);
  menu.classList.remove('hidden');
  $('welcomePicker').classList.add('open');
}
function closeWelcomeMenu() {
  for (const p of panes) {
    p.root.querySelector('#welcomeMenu')?.classList.add('hidden');
    p.root.querySelector('#welcomePicker')?.classList.remove('open');
  }
}
document.addEventListener('click', closeWelcomeMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeWelcomeMenu(); });

/** A user message: plain text, with the quoted lines ("> …") shown as quotes. */
function fillUserBubble(bubble: HTMLElement, text: string) {
  bubble.textContent = '';
  const lines = text.split('\n');
  for (let i = 0; i < lines.length;) {
    if (/^>\s?/.test(lines[i])) {
      const quoted = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quoted.push(lines[i++].replace(/^>\s?/, ''));
      bubble.appendChild(document.createElement('blockquote')).textContent = quoted.join('\n');
      if (lines[i] === '') i++; // the blank line after a quote is the quote's margin
    } else {
      const plain = [];
      while (i < lines.length && !/^>\s?/.test(lines[i])) plain.push(lines[i++]);
      bubble.appendChild(document.createTextNode(plain.join('\n')));
    }
  }
}

function addUserMessage(text: string, turnId?: string) {
  transcript.querySelectorAll<HTMLElement>('.retry-row').forEach((r) => r.remove()); // (taken up, or a new message)
  if (!target) planBlock = null; // a plan is the plan of one request
  const m = div('msg user');
  const { body, skills, files } = splitMessage(text);
  m.dataset.prompt = promptLine(text); // (the turn's tooltip, in the timeline)
  const bubble = m.appendChild(div('bubble'));
  fillUserBubble(bubble, body);
  if (skills.length || files.length) {
    // The skills and files attached: pills under the text, the files opened in the viewer.
    const pills = bubble.appendChild(div('attached-files'));
    for (const name of skills) {
      const pill = pills.appendChild(document.createElement('span'));
      pill.className = 'attached-pill skill';
      pill.dataset.skill = name;
      pill.innerHTML = SKILL_ICON;
      pill.appendChild(document.createElement('span')).textContent = name;
      pill.title = `Skill ${name}`;
    }
    for (const ref of files.filter((f) => !isImageRef(f))) {
      const pill = pills.appendChild(document.createElement('button'));
      pill.type = 'button';
      pill.className = 'attached-pill';
      pill.innerHTML = fileIconSvg(ref.split('/').pop() ?? ref);
      pill.appendChild(document.createElement('span')).textContent = ref.split('/').pop() ?? ref;
      pill.title = `${ref} (cliquer pour l’ouvrir)`;
      pill.onclick = () => openFile(ref);
    }
    pills.classList.toggle('hidden', !pills.childElementCount);
    // (the images as thumbnails, on their own line below)
    const pics = files.filter(isImageRef);
    if (pics.length) {
      const row = bubble.appendChild(div('attached-thumbs'));
      for (const ref of pics) row.appendChild(thumbnail(ref, ref.split('/').pop() ?? ref, () => openFile(ref)));
    }
  }
  if (turnId) {
    // Messages sent before this feature have no rewind point: no edit button.
    const btn = document.createElement('button');
    btn.className = 'edit-msg';
    btn.textContent = '✎ Modifier';
    btn.title = 'Modifier ce message et relancer la conversation à partir d’ici';
    btn.onclick = () => startEditMessage(m, turnId, text);
    m.appendChild(btn);
  }
  add(m);
  if (replaying || target) scrollDown(true);
  else giveRoom(transcript, m); // (sent now: at the top of the view, room for its answer below)
  return m;
}

/** Inline editor on a previous user message; "Relancer" restarts the conversation from it. */
function startEditMessage(m: HTMLElement, turnId: string, text: string) {
  if ((running && !asking()) || m.classList.contains('editing')) return; // (a questionnaire waiting is given up on relaunch)
  m.classList.add('editing');
  const editor = div('msg-editor');
  editor.innerHTML = `<textarea rows="3"></textarea>
    <p class="edit-note">Les messages qui suivent seront supprimés de la conversation. ${usesNotebook() ? 'Le notebook, lui, garde ces échanges dans sa discussion.' : 'Les fichiers déjà modifiés par l’agent ne sont pas restaurés.'}${choice().engine === 'antigravity' ? ' Antigravity reprendra dans une nouvelle conversation, avec le récit des échanges précédents.' : ''}</p>
    <div class="edit-actions"><button class="ghost cancel">Annuler</button><button class="primary relaunch">Relancer</button></div>`;
  const area = editor.querySelector<HTMLTextAreaElement>('textarea')!;
  area.value = text;
  m.appendChild(editor);
  const fit = () => { area.style.height = 'auto'; area.style.height = `${Math.min(area.scrollHeight, 360)}px`; };
  fit();
  area.addEventListener('input', fit);
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
  const close = () => { editor.remove(); m.classList.remove('editing'); };
  const relaunch = async () => {
    const newText = area.value.trim();
    if (!newText || !(await stopAsking())) return;
    try {
      const { events } = await window.api.rewind(turnId);
      replayTranscript(events);
    } catch (e) {
      // The editor stays open with the text: nothing typed is lost.
      editor.querySelector<HTMLElement>('.edit-error')?.remove();
      editor.querySelector<HTMLElement>('.edit-actions')!.before(div('edit-error error', esc(errorText(e))));
      return;
    }
    refreshGauge();
    if (!(await sendMessage(newText))) {
      input.value = newText;
      autosize();
    }
  };
  editor.querySelector<HTMLElement>('.cancel')!.onclick = close;
  editor.querySelector<HTMLElement>('.relaunch')!.onclick = relaunch;
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); relaunch(); }
  });
}

/** "Resume from here" on the agent's own actions (not the app's checks, not inside a sub-agent). */
function addResumeButton(card: HTMLElement, ev: EventOf<'action_start'>) {
  if (target || ev.auto || external()) return; // (only Poney's harness can resume from an action)
  const btn = document.createElement('button');
  btn.className = 'resume-btn';
  btn.textContent = '↻ Reprendre d’ici';
  btn.title = 'Relancer cette action et reprendre la conversation à partir d’elle (la suite est retirée)';
  btn.onclick = (e) => { e.stopPropagation(); resumeFromAction(ev.id); };
  const head = card.querySelector<HTMLElement>('.card-head')!;
  if (EDIT_FIELDS[ev.tool]) {
    const edit = document.createElement('button');
    edit.className = 'resume-btn';
    edit.textContent = '✎ Modifier';
    edit.title = 'Modifier cet appel, puis le relancer et reprendre la conversation à partir de lui (la suite est retirée)';
    edit.onclick = (e) => { e.stopPropagation(); startEditAction(card, ev); };
    head.appendChild(edit);
  }
  head.appendChild(btn);
}

/** The arguments of a tool call the user can change before running it again, multi-line ones marked. */
const EDIT_FIELDS: Record<string, [key: string, label: string, multiline?: boolean][]> = {
  run: [['command', 'Commande', true]],
  read: [['path', 'Fichier'], ['start', 'Première ligne'], ['end', 'Dernière ligne']],
  write: [['path', 'Fichier'], ['content', 'Contenu', true]],
  edit: [['path', 'Fichier'], ['body', 'Modifications', true]],
  list: [['path', 'Dossier'], ['depth', 'Profondeur']],
  search: [['query', 'Recherche'], ['pattern', 'Motif de fichiers'], ['path', 'Dossier']],
  web_search: [['query', 'Recherche']],
  fetch: [['url', 'Adresse']],
  notebook: [['name', 'Notebook'], ['question', 'Question', true]],
  agent: [['title', 'Titre'], ['task', 'Tâche', true]],
  remember: [['note', 'Note', true]],
  forget: [['id', 'Numéro de la note']],
  recall: [['query', 'Recherche']],
};

/** Inline editor on a past tool call: "Relancer" runs it as edited and the conversation goes on from it. */
function startEditAction(card: HTMLElement, ev: EventOf<'action_start'>) {
  if ((running && !asking()) || card.querySelector('.action-editor')) return;
  const args = ev.args ?? {};
  const editor = div('msg-editor action-editor');
  editor.innerHTML = `${EDIT_FIELDS[ev.tool].map(([key, label, multi]) => `<label><span>${esc(label)}</span>${multi ? `<textarea data-key="${key}" rows="2"></textarea>` : `<input data-key="${key}">`}</label>`).join('')}
    <p class="edit-note">L’appel modifié sera relancé, et tout ce qui le suit sera retiré de la conversation. Les fichiers déjà modifiés ne sont pas restaurés.</p>
    <div class="edit-actions"><button class="ghost cancel">Annuler</button><button class="primary relaunch">Relancer</button></div>`;
  const fields = [...editor.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-key]')];
  for (const f of fields) f.value = args[f.dataset.key!] ?? '';
  editor.onclick = (e) => e.stopPropagation(); // (a sub-agent card opens its panel on click)
  card.querySelector<HTMLElement>('.card-head')!.after(editor);
  const fit = (area: HTMLTextAreaElement) => { area.style.height = 'auto'; area.style.height = `${Math.min(area.scrollHeight, 360)}px`; };
  for (const area of editor.querySelectorAll('textarea')) { fit(area); area.addEventListener('input', () => fit(area)); }
  fields[0].focus();
  const close = () => editor.remove();
  const relaunch = () => {
    const edited: ToolArgs = { ...args };
    for (const f of fields) {
      const v = f instanceof HTMLTextAreaElement ? f.value : f.value.trim();
      if (v.trim()) edited[f.dataset.key!] = v;
      else delete edited[f.dataset.key!];
    }
    void resumeFromAction(ev.id, { ask: false, edited });
  };
  editor.querySelector<HTMLElement>('.cancel')!.onclick = close;
  editor.querySelector<HTMLElement>('.relaunch')!.onclick = relaunch;
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); relaunch(); }
  });
}

/** Takes up a turn that ended on an error. */
async function retryTurn() {
  if (running) return;
  await sendMessage(await window.api.retryText());
}

async function resumeFromAction(id: number, { ask = true, edited }: { ask?: boolean; edited?: ToolArgs } = {}) {
  if (running && !asking()) return;
  if (ask && !confirm('Reprendre à partir de cette action ?\n\nElle sera relancée, et tout ce qui la suit sera retiré de la conversation. Les fichiers déjà modifiés ne sont pas restaurés.')) return;
  if (!(await stopAsking())) return;
  // A questionnaire asked again starts from the answers given: they can be changed.
  const card = cards.get(id);
  const given = askAnswers.get(id);
  if (card?.dataset.tool === 'ask' && given) {
    const draft = { key: askKey(parseQuestions(card.dataset.body)), answers: given, step: 0 };
    askDrafts.set(draft.key, draft);
    saveAskDraft(draft);
  }
  try {
    const { events } = await window.api.resumeFrom(id, edited);
    replayTranscript(events);
    setRunning(true);
    refreshGauge();
  } catch (e) {
    add(div('error', esc(errorText(e))));
  }
}

function replayTranscript(events: AgentEvent[]) {
  closeQuestionnaire(); // (drawn again with the approvals, if it still waits)
  if (livePane === pane) closeLivePanel(); // (the answers are drawn again)
  const agentShown = shownAgent();
  agentViews.clear();
  agentContext.clear();
  planBlock = null;
  renderMemory(events.findLast((e): e is EventOf<'memory'> => e.type === 'memory' && !e.agentId)?.notes ?? []);
  transcript.innerHTML = '';
  dropRoom(transcript);
  chat.classList.remove('fresh');
  bubbles.clear();
  cards.clear();
  if (!events.length) renderWelcome();
  replaying = true;
  try {
    const turns = turnsOf(events);
    const from = drawFrom(turns, turns.length);
    const agents = new Map<number, number>();
    let turn = -1;
    for (const e of events) {
      if (e.type === 'user_message' && !e.agentId) turn++;
      if (e.type === 'action_start' && e.tool === 'agent') agents.set(e.id, Math.max(0, turn));
    }
    if (turns.length) pasts.set(transcript, { events, turns, from, drawn: from, held: document.createDocumentFragment(), prompts: turns.map((t) => promptLine(t.text)), agents });
    else pasts.delete(transcript);
    for (const ev of from ? events.slice(turns[from].start) : events) onEvent(ev);
  } finally {
    replaying = false;
  }
  groupRuns(transcript, chat.classList.contains('running')); // (before the view is placed)
  transcript.scrollTop = transcript.scrollHeight;
  while (pasts.get(transcript)?.from && transcript.clientHeight && transcript.scrollHeight < 2 * transcript.clientHeight) addPastTurns(); // (short turns: something to scroll)
  // The side panel showed a sub-agent: shown again from the redrawn conversation, or closed.
  if (agentShown && hasAgent(agentShown)) openAgentPanel(agentShown);
  else if (panelPane === pane) closeAgentPanel();
  renderTabs(); // (its sub-agents')
}

// ---------- the turns before those drawn ----------
// A long conversation takes seconds to draw: its last turns are, then the ones before as the
// user scrolls up to them, or all those needed when they go further back (the timeline, a
// search, a sub-agent), a few at a time so that the window goes on answering.
/** Draws the turns just before the first one drawn (pane worked in), out of the page. */
function drawPastTurns() {
  const past = pasts.get(transcript);
  if (!past?.drawn) return;
  const from = drawFrom(past.turns, past.drawn);
  const events = past.events.slice(past.turns[from].start, past.turns[past.drawn].start);
  // (drawn apart, as a conversation of their own: what is under way in the last turn stays as it is)
  const t = transcript;
  const now = { bubbles, cards, agentViews, agentContext, planBlock, promptProgress, liveGen, heldNotes, target };
  const wasReplaying = replaying;
  const old = { bubbles: new Map<number, Bubble>(), cards: new Map<number, HTMLElement>(), agentViews: new Map<number, HTMLElement>(), agentContext: new Map<number, ContextStats>() };
  const box = div('');
  transcript = box;
  ({ bubbles, cards, agentViews, agentContext } = old);
  planBlock = null;
  heldNotes = [];
  target = null;
  replaying = true;
  try {
    for (const ev of events) if (ev.type !== 'memory') onEvent(ev);
    addHeldNotes();
  } finally {
    transcript = t;
    ({ bubbles, cards, agentViews, agentContext, planBlock, promptProgress, liveGen, heldNotes, target } = now);
    replaying = wasReplaying;
    past.drawn = from;
  }
  const merge = <T>(into: Map<number, T>, more: Map<number, T>) => { for (const [id, x] of more) if (!into.has(id)) into.set(id, x); };
  merge(bubbles, old.bubbles);
  merge(cards, old.cards);
  merge(agentViews, old.agentViews);
  merge(agentContext, old.agentContext);
  // (long over, whatever their events say)
  for (const el of box.querySelectorAll('.retry-row')) el.remove();
  for (const el of box.querySelectorAll('.step.running:not(.subagent)')) el.classList.remove('running');
  for (const el of box.querySelectorAll('.plan-list li.running')) el.classList.replace('running', 'pending');
  for (const el of box.querySelectorAll('.bubble.cursor')) el.classList.remove('cursor');
  // (an old answer is laid out once near the view: until then its height is a guess, from its text)
  for (const el of box.querySelectorAll<HTMLElement>(':scope > .msg.assistant')) {
    el.classList.add('past');
    el.style.containIntrinsicHeight = `auto ${Math.round(40 + (answerText.get(el)?.length ?? 0) * 0.35)}px`;
  }
  groupRuns(box, false);
  past.held.prepend(...box.childNodes);
}
/** Puts the turns drawn above those in the page: the view does not move. */
function placePast(t: HTMLElement) {
  const past = pasts.get(t);
  if (!past || past.from === past.drawn) return;
  const below = t.scrollHeight - t.scrollTop;
  t.prepend(past.held);
  past.from = past.drawn;
  t.scrollTop = t.scrollHeight - below;
}
function addPastTurns() {
  drawPastTurns();
  placePast(transcript);
}

const drawingSoon = new WeakSet<Pane>();
/** Scrolled near the first turn drawn: the ones before it. */
function drawPastSoon(p: Pane) {
  if (drawingSoon.has(p) || !pasts.get(p.transcript)?.from) return;
  drawingSoon.add(p);
  requestAnimationFrame(() => {
    drawingSoon.delete(p);
    if (p.transcript.scrollTop < 1.5 * p.transcript.clientHeight) inPane(p, addPastTurns);
  });
}

/** The turns from this one on: drawn a few at a time, put in the page at once (each addition lays it out again). False: another conversation is shown meanwhile. */
async function drawPast(p: Pane, to: number): Promise<boolean> {
  const past = pasts.get(p.transcript);
  if (!past) return false;
  while (past.drawn > to) {
    inPane(p, drawPastTurns);
    await new Promise((r) => setTimeout(r)); // (the window answers in between)
    if (pasts.get(p.transcript) !== past) return false;
  }
  placePast(p.transcript);
  return true;
}

const loads = new WeakMap<Pane, number>();
/** Something long before a conversation can be read: a loading screen in its place, if it lasts. */
async function whileLoading<T>(p: Pane, work: () => Promise<T>): Promise<T> {
  loads.set(p, (loads.get(p) ?? 0) + 1);
  p.root.classList.add('loading');
  p.root.setAttribute('aria-busy', 'true');
  try {
    return await work();
  } finally {
    const left = loads.get(p)! - 1;
    loads.set(p, left);
    p.root.classList.toggle('loading', left > 0);
    if (!left) p.root.removeAttribute('aria-busy');
  }
}
for (const p of panes) p.root.appendChild(div('conv-loading', '<span class="conv-spinner"></span><span>Chargement de la conversation…</span>'));

/** Goes to a turn not drawn yet; `offset`: how far below its request. */
async function goToPast(p: Pane, turn: number, offset = 4 - parseFloat(getComputedStyle(p.transcript).paddingTop)) {
  await whileLoading(p, async () => {
    if (!(await drawPast(p, turn))) return;
    const t = p.transcript;
    const m = turnsDrawn(t)[turn - pasts.get(t)!.from];
    // (again once what is around it has its true height)
    for (let i = 0; i < 3; i++) {
      t.scrollTop = m.offsetTop + offset;
      await new Promise((r) => setTimeout(r, 30));
    }
  });
}
/** A smooth scroll, corrected at its end: the old answers passed on the way take their true height. */
function scrollSmoothly(t: HTMLElement, top: () => number) {
  const stop = new AbortController();
  for (const type of ['wheel', 'pointerdown', 'keydown']) t.addEventListener(type, () => stop.abort(), { passive: true, signal: stop.signal });
  t.addEventListener('scrollend', () => {
    stop.abort();
    const place = (left: number) => {
      if (Math.abs(t.scrollTop - top()) <= 2) return;
      t.scrollTop = top();
      if (left) requestAnimationFrame(() => place(left - 1)); // (what comes into view there too)
    };
    place(3);
  }, { signal: stop.signal });
  t.scrollTo({ top: top(), behavior: calm ? 'auto' : 'smooth' });
}

// ---------- the text of the input, kept as the conversation's draft ----------
let draftTimer: Timer | undefined;
let draftChanged = false;
/** Sends the main process what is typed, now (before leaving the conversation). */
function flushDraft() {
  clearTimeout(draftTimer);
  draftTimer = undefined;
  if (!draftChanged) return;
  draftChanged = false;
  return window.api.setDraft(input.value);
}
function noteDraft() {
  draftChanged = true;
  clearTimeout(draftTimer);
  const c = lastConversations.find((x) => x.id === currentConversation());
  const p = pane;
  // (a card that changes follows the keys, without waiting for the list: a new conversation's title, a draft begun or erased)
  if (c && !c.titleFromDraft && c.draft === Boolean(input.value.trim())) draftTimer = setTimeout(() => inPane(p, flushDraft), 250);
  else {
    if (c?.titleFromDraft) showDraftTitle(c);
    flushDraft();
  }
}
/** The title of a conversation named by its input, as typed now (the list may be a key behind). */
function showDraftTitle(c: ConversationSummary) {
  c.title = input.value.replace(/\s+/g, ' ').trim().slice(0, 80) || c.title;
  const title = document.querySelector<HTMLElement>(`#convList .title[data-conv="${CSS.escape(c.id)}"]`);
  if (title) title.textContent = c.title;
  renderConvHead();
}
function setInput(text: string) {
  clearTimeout(draftTimer);
  draftChanged = false;
  input.value = text;
  autosize();
}

// ---------- sending ----------
async function submit() {
  if (running) {
    await window.api.stop();
    return;
  }
  // (a skill named with /name in the text: attached instead, the command leaves the text;
  // a file named with @path: attached, and named in the text still)
  const p0 = pane;
  const typed = await skillsTyped(p0);
  await filesTyped(p0, typed);
  const files = inPane(p0, attachedNow);
  const skills = inPane(p0, skillsNow);
  if (!typed && !files.length && !skills.length) return;
  if (usesNotebook() && (files.length || skills.length)) {
    $('status').textContent = 'Un notebook ne lit que ses propres sources : retirez les fichiers et les skills joints.';
    return;
  }
  // (named at the end of the message: the skills by /name, the files by the path the agent reads)
  const text = joinMessage(typed, skills.map((x) => x.name), files.map((f) => f.ref));
  if (!activeDir()) {
    settings = await window.api.chooseWorkspace();
    renderSettings();
    if (!activeDir()) return;
    onWorkspaceChanged();
    setInput(text);
  }
  if (settings.active?.blocked) {
    $('status').textContent = settings.active.blocked;
    setTimeout(openModelMenu); // (after this click, which closes menus)
    return;
  }
  if (!external() && !choice().model && !settings.config.model) {
    openSettings('providers');
    $('status').textContent = 'Choisissez un modèle.';
    return;
  }
  setInput('');
  const p = pane;
  attachments.delete(p);
  renderAttachments();
  // Not sent: the text and the files go back into the box (unless something new was typed).
  if (!(await sendMessage(text)) && !input.value) {
    setInput(typed);
    noteDraft();
    if (files.length || skills.length) attachments.set(p, { session: sessionOf(p), items: files, skills });
    inPane(p, renderAttachments);
  }
}

// ---------- files attached to the next message ----------
const LONG_PASTE = 4000; // characters: a text pasted beyond it, or beyond so many lines, goes in a file
const LONG_PASTE_LINES = 80;
const stamp = () => new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(/:/g, '.');
/** A pasted image's name: its own, unless it is the clipboard's "image.png". */
const pastedName = (f: File) => (f.name && f.name !== 'image.png' ? f.name : `image collée ${stamp()}.${f.type.split('/')[1]?.replace('jpeg', 'jpg').replace(/\W.*$/, '') || 'png'}`);
/** An image, shown as a thumbnail when attached. */
const isImageRef = (ref: string) => /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(ref);
// (read once per conversation: `.poney/…` names a file of that conversation)
const thumbs = new Map<string, Promise<string | null>>();
function thumbnail(ref: string, name: string, onOpen: () => void): HTMLElement {
  const t = document.createElement('button');
  t.type = 'button';
  t.className = 'attach-thumb';
  t.title = `${name} (cliquer pour l’ouvrir)`;
  t.onclick = onOpen;
  const img = t.appendChild(document.createElement('img'));
  img.alt = name;
  const key = `${sessionOf(pane) ?? ''}|${ref}`;
  if (!thumbs.has(key)) thumbs.set(key, window.api.readImage(ref).catch(() => null));
  thumbs.get(key)!.then((data) => { if (data) img.src = data; else t.classList.add('missing'); });
  return t;
}
// Each pane its own, for its conversation (another conversation in the pane: they are dropped).
const attachments = new Map<Pane, { session: string | null; items: Attached[]; skills: ListedSkill[] }>();
const SKILL_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2l1.5 4.3 4.3 1.5-4.3 1.5L8 13.8l-1.5-4.3L2.2 8l4.3-1.5z"/></svg>';
function attachedNow(): Attached[] {
  const a = attachments.get(pane);
  if (a && a.session && a.session !== sessionOf(pane)) attachments.delete(pane);
  return attachments.get(pane)?.items ?? [];
}
function skillsNow(): ListedSkill[] {
  attachedNow(); // (dropped with another conversation)
  return attachments.get(pane)?.skills ?? [];
}
/** A skill attached in a pane, once. */
function attachSkill(p: Pane, skill: ListedSkill) {
  inPane(p, () => {
    const a = attachments.get(p) ?? { session: sessionOf(p), items: attachedNow(), skills: [] };
    if (!a.skills.some((x) => x.name === skill.name)) a.skills = [...a.skills, skill];
    attachments.set(p, a);
    renderAttachments();
  });
}
/**
 * The text typed, without the skills it names with /name: those are attached instead.
 * (Not a path: /name stands alone, as the harnesses read it.)
 */
async function skillsTyped(p: Pane): Promise<string> {
  const typed = input.value.trim();
  if (!/(?:^|\s)\/[a-z0-9]/i.test(typed)) return typed;
  const known = await window.api.listSkills().catch((): ListedSkill[] => []);
  let out = typed;
  for (const m of [...typed.matchAll(/(?:^|\s)\/([a-z0-9][a-z0-9-]*)(?=$|[\s.,:;!?)])/g)]) {
    const skill = known.find((k) => k.name === m[1]);
    if (!skill) continue;
    attachSkill(p, skill);
    out = out.replace(new RegExp(`(^|\\s)/${m[1]}(?=$|[\\s.,:;!?)])`), '$1');
  }
  return out.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/gm, '').trim();
}
function renderAttachments() {
  const list = $('attachList');
  const items = attachedNow();
  const skills = skillsNow();
  list.classList.toggle('hidden', !items.length && !skills.length);
  list.innerHTML = '';
  // (the images as thumbnails, on their own line above the other chips)
  const pics = list.appendChild(div('attach-thumbs'));
  const chips = list.appendChild(div('attach-chips'));
  for (const f of items.filter((x) => isImageRef(x.ref))) {
    const t = pics.appendChild(thumbnail(f.ref, f.name, () => openFile(f.ref)));
    const remove = t.appendChild(document.createElement('span'));
    remove.className = 'thumb-remove';
    remove.textContent = '✕';
    remove.setAttribute('role', 'button');
    remove.setAttribute('aria-label', `Retirer ${f.name}`);
    const p = pane;
    remove.onclick = (e) => {
      e.stopPropagation();
      const a = attachments.get(p);
      if (a) a.items = a.items.filter((x) => x !== f);
      inPane(p, renderAttachments);
    };
  }
  pics.classList.toggle('hidden', !pics.childElementCount);
  for (const sk of skills) {
    const chip = chips.appendChild(div('attach-chip skill'));
    chip.title = sk.description || `Skill ${sk.name}`;
    chip.innerHTML = SKILL_ICON;
    chip.appendChild(document.createElement('span')).className = 'attach-name';
    chip.querySelector<HTMLElement>('.attach-name')!.textContent = sk.name;
    const remove = chip.appendChild(document.createElement('button'));
    remove.type = 'button';
    remove.textContent = '✕';
    remove.setAttribute('aria-label', `Retirer le skill ${sk.name}`);
    const p = pane;
    remove.onclick = (e) => {
      e.stopPropagation();
      const a = attachments.get(p);
      if (a) a.skills = a.skills.filter((x) => x !== sk);
      inPane(p, renderAttachments);
    };
  }
  for (const f of items.filter((x) => !isImageRef(x.ref))) {
    const chip = chips.appendChild(div('attach-chip'));
    chip.title = `${f.ref} (cliquer pour l’ouvrir)`;
    chip.onclick = () => openFile(f.ref);
    chip.appendChild(document.createElement('span')).className = 'attach-name';
    chip.querySelector<HTMLElement>('.attach-name')!.textContent = f.name;
    const remove = chip.appendChild(document.createElement('button'));
    remove.type = 'button';
    remove.textContent = '✕';
    remove.setAttribute('aria-label', `Retirer ${f.name}`);
    const p = pane;
    remove.onclick = (e) => {
      e.stopPropagation();
      const a = attachments.get(p);
      if (a) a.items = a.items.filter((x) => x !== f);
      inPane(p, renderAttachments);
    };
  }
  chips.classList.toggle('hidden', !chips.childElementCount);
}
/** Files attached in a pane: added to its list, once each. */
async function attach(p: Pane, ask: () => Promise<Attached[]>) {
  let got: Attached[];
  try { got = await inPane(p, ask); } catch (e) { return alert(errorText(e)); }
  if (!got.length) return;
  inPane(p, () => {
    const items = attachedNow().filter((x) => !got.some((g) => g.ref === x.ref));
    attachments.set(p, { session: sessionOf(p), items: [...items, ...got], skills: skillsNow() });
    renderAttachments();
    input.focus();
  });
}

// The paperclip: a file (the Finder's dialog), or a skill saved in Poney.
const PAPERCLIP = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 7.4 8 12.6a3.3 3.3 0 0 1-4.7-4.7l5.6-5.6a2.2 2.2 0 0 1 3.1 3.1L6.4 11a1.1 1.1 0 0 1-1.6-1.6l5.1-5.1"/></svg>';
function closeAttachMenu() {
  for (const m of document.querySelectorAll<HTMLElement>('.attach-menu')) m.classList.add('hidden');
}
function toggleAttachMenu(p: Pane) {
  const box = p.root.querySelector<HTMLElement>('.composer-box')!;
  let menu = box.querySelector<HTMLElement>('.attach-menu');
  if (menu && !menu.classList.contains('hidden')) return closeAttachMenu();
  menu ??= box.appendChild(div('skill-menu attach-menu hidden'));
  const m = menu;
  m.innerHTML = `<button type="button" class="skill-row choice" data-pick="file">${PAPERCLIP}<span class="skill-name">Un fichier…</span><span class="skill-desc">depuis le Finder (ou glissé dans la zone)</span></button>`
    + `<button type="button" class="skill-row choice" data-pick="skill">${SKILL_ICON}<span class="skill-name">Un skill…</span><span class="skill-desc">enregistré dans Poney (ou / dans la zone)</span></button>`;
  m.querySelector<HTMLElement>('[data-pick="file"]')!.onclick = () => {
    closeAttachMenu();
    attach(p, () => window.api.attachPick());
  };
  m.querySelector<HTMLElement>('[data-pick="skill"]')!.onclick = async () => {
    const skills = await window.api.listSkills().catch((): ListedSkill[] => []);
    m.innerHTML = skills.length ? '' : '<div class="empty-row">Aucun skill enregistré.</div>';
    for (const sk of skills) {
      const row = m.appendChild(document.createElement('button'));
      row.type = 'button';
      row.className = 'skill-row';
      row.innerHTML = `<span class="skill-name">${esc(sk.name)}</span><span class="skill-desc">${esc(sk.description)}</span>${sk.author ? `<span class="skill-author">${esc(sk.author)}</span>` : ''}`;
      row.title = sk.description;
      row.onclick = () => {
        closeAttachMenu();
        attachSkill(p, sk);
        p.input.focus();
      };
    }
  };
  fitBelowBar(m, box);
  m.classList.remove('hidden');
}
// (closed by a click elsewhere, or Escape)
document.addEventListener('pointerdown', (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (!t?.closest('.attach-menu, .attach-btn')) closeAttachMenu();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.querySelector('.attach-menu:not(.hidden)')) { e.preventDefault(); closeAttachMenu(); }
}, true);

async function sendMessage(text: string) {
  const turnId = crypto.randomUUID();
  rememberProject();
  const startsHere = chat.classList.contains('fresh');
  const top = composer.getBoundingClientRect().top;
  const sent = addUserMessage(text, turnId);
  // (it rises from the input, from its right corner)
  if (!calm) sent.querySelector('.bubble')?.animate([{ opacity: 0, transform: 'translateY(18px) scale(0.97)', transformOrigin: 'right bottom' }, { opacity: 1, transform: 'none', transformOrigin: 'right bottom' }], { duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  if (startsHere) { // (from the middle of the page to its place at the bottom)
    const from = `translateY(${top - composer.getBoundingClientRect().top}px)`;
    if (!calm) composer.animate([{ transform: from }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  }
  setRunning(true);
  driveShownTab();
  try {
    await window.api.send(text, turnId, viewing());
    viewerSelection = null; // (said once)
    return true;
  } catch (e) {
    add(div('error', esc(errorMessage(e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))));
    setRunning(false);
    return false;
  }
}


// ---------- /skill: suggestions while typing ----------
let skillMatches: ListedSkill[] = [];
let skillPick = 0;
let skillList: ListedSkill[] | null = null;

/** The /word being typed where the cursor is, if any. */
function skillToken() {
  const before = input.value.slice(0, input.selectionStart);
  const m = before.match(/(?:^|\s)\/([a-z0-9-]*)$/i);
  return m ? { query: m[1].toLowerCase(), start: before.length - m[1].length - 1 } : null;
}
function hideSkillMenu() {
  skillMenu.classList.add('hidden');
  skillList = null; // (read again next time: the project may have changed)
}
async function updateSkillMenu() {
  const token = skillToken();
  if (!token) return updateFileMenu();
  menuKind = 'skill';
  skillList ??= await window.api.listSkills().catch(() => []);
  const { query } = token;
  skillMatches = [
    ...skillList.filter((s) => s.name.startsWith(query)),
    ...skillList.filter((s) => !s.name.startsWith(query) && query && `${s.name} ${s.description}`.toLowerCase().includes(query)),
  ];
  if (!skillMatches.length) return skillMenu.classList.add('hidden');
  skillPick = 0;
  renderSkillMenu();
  fitBelowBar(skillMenu, skillMenu.parentElement!);
  skillMenu.classList.remove('hidden');
}
// ---------- @file: the project's files while typing ----------
// The file picked is attached, and @path stays in the text: the request can speak of it.
let menuKind: 'skill' | 'file' = 'skill';
let fileMatches: string[] = [];
let fileList: { at: number; dir: string; files: string[] } | null = null;
/** The project's files (read again after a while: the project changes). */
async function projectFileList(): Promise<string[]> {
  const dir = viewDir() || activeDir();
  if (!fileList || fileList.dir !== dir || Date.now() - fileList.at > 10_000) fileList = { at: Date.now(), dir, files: await window.api.projectFiles().catch((): string[] => []) };
  return fileList.files;
}
/** The @path being typed where the cursor is, if any. */
function fileToken() {
  const before = input.value.slice(0, input.selectionStart);
  const m = before.match(/(?:^|\s)@([^\s@]*)$/);
  return m ? { query: m[1], start: before.length - m[1].length - 1 } : null;
}
async function updateFileMenu() {
  const token = fileToken();
  if (!token) return hideSkillMenu();
  const files = await projectFileList();
  if (fileToken()?.query !== token.query) return; // (typed on meanwhile: that call shows it)
  fileMatches = rankFiles(files, token.query);
  if (!fileMatches.length) return skillMenu.classList.add('hidden');
  menuKind = 'file';
  skillPick = 0;
  renderSkillMenu();
  fitBelowBar(skillMenu, skillMenu.parentElement!);
  skillMenu.classList.remove('hidden');
}
function renderSkillMenu() {
  if (menuKind === 'file') {
    skillMenu.innerHTML = fileMatches.map((f, i) => {
      const cut = f.lastIndexOf('/');
      return `<button type="button" class="skill-row file-row${i === skillPick ? ' active' : ''}" data-i="${i}">${fileIconSvg(f.slice(cut + 1))}<span class="skill-name">${esc(f.slice(cut + 1))}</span><span class="skill-desc">${esc(cut > 0 ? f.slice(0, cut) : '')}</span></button>`;
    }).join('');
    skillMenu.querySelector<HTMLElement>('.active')?.scrollIntoView({ block: 'nearest' });
    return;
  }
  skillMenu.innerHTML = skillMatches.map((s, i) => `<button type="button" class="skill-row${i === skillPick ? ' active' : ''}" data-i="${i}"><span class="skill-name">/${esc(s.name)}</span><span class="skill-desc">${esc(s.description)}</span>${s.author ? `<span class="skill-author">${esc(s.author)}</span>` : ''}</button>`).join('');
  skillMenu.querySelector<HTMLElement>('.active')?.scrollIntoView({ block: 'nearest' });
}
/** The skill picked: attached to the message, and its /command leaves the text. */
function acceptSkill(i: number) {
  if (menuKind === 'file') return acceptFile(i);
  const token = skillToken();
  if (!token) return hideSkillMenu();
  input.setRangeText('', token.start, input.selectionStart, 'end');
  attachSkill(pane, skillMatches[i]);
  hideSkillMenu();
  autosize();
  noteDraft();
  input.focus();
}
/** The file picked: @path in the text, and the file attached. */
function acceptFile(i: number) {
  const token = fileToken();
  const rel = fileMatches[i];
  if (!token || !rel) return hideSkillMenu();
  input.setRangeText(`@${rel} `, token.start, input.selectionStart, 'end');
  hideSkillMenu();
  autosize();
  noteDraft();
  input.focus();
  void attach(pane, () => window.api.attachFiles([], [rel]));
}
/** The files named with @path in a text typed (not picked in the menu): attached too. */
async function filesTyped(p: Pane, typed: string) {
  const named = [...typed.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1].replace(/[.,;:!?)]+$/, ''));
  if (!named.length) return;
  const files = new Set(await projectFileList());
  const known = new Set(inPane(p, attachedNow).map((a) => a.ref));
  const rels = [...new Set(named)].filter((r) => files.has(r) && !known.has(r));
  if (rels.length) await attach(p, () => window.api.attachFiles([], rels));
}
/** The keys of the open menu; true when it used the key. */
function skillKey(e: KeyboardEvent) {
  if (skillMenu.classList.contains('hidden') || e.isComposing) return false;
  const moves: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
  if (e.key in moves) {
    const n = menuKind === 'file' ? fileMatches.length : skillMatches.length;
    skillPick = (skillPick + moves[e.key] + n) % n;
    renderSkillMenu();
  } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) acceptSkill(skillPick);
  else if (e.key === 'Escape') hideSkillMenu();
  else return false;
  e.preventDefault();
  return true;
}
function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  input.style.overflowY = input.scrollHeight > 220 ? 'auto' : 'hidden';
}

type Lines = { from: number; to: number };
/**
 * A link of an answer to a file ("src/a.ts", "./a.md", "file:///…/a.ts", an absolute path), and the
 * lines it points at ("a.ts:12", "a.ts:12-20", "a.ts#L12-L20"). The path is relative to the project
 * when inside it; outside, the viewer shows it read-only. Null: not a file.
 */
function linkedFile(href: string, cwd: string): { path: string; lines?: Lines } | null {
  if (/^[a-z][a-z\d+.-]*:(?!\d)/i.test(href) && !/^file:/i.test(href)) return null; // (another scheme; "a.ts:12" is a line)
  let p = href.replace(/^file:\/\//i, '');
  try { p = decodeURIComponent(p); } catch {}
  const at = /(?:#L|:)(\d+)(?:-L?(\d+))?(?::\d+)?$/.exec(p);
  const lines = at ? { from: Number(at[1]), to: Math.max(Number(at[1]), Number(at[2] ?? at[1])) } : undefined;
  if (at) p = p.slice(0, at.index);
  p = p.replace(/^\.\//, '');
  if (!p || p.startsWith('#')) return null;
  const root = cwd.replace(/\/$/, '');
  if (root && p.startsWith(`${root}/`)) p = p.slice(root.length + 1);
  return { path: p, lines };
}

// Links in the answers: web pages in the browser, never in this window; files of the
// project in the side panel (in a tab of their own).
for (const area of [...panes.map((p) => p.transcript), $('agentPanelBody')]) {
  area.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('.bubble a[href]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (/^(https?:|mailto:)/i.test(href)) return void window.open(href);
    const p = panes.find((x) => x.transcript === area) ?? focused;
    const link = inPane(p, () => linkedFile(href, activeDir()));
    if (!link) return;
    if (p !== focused) focusPane(p);
    void openFile(link.path, { tab: true, lines: link.lines, link: true });
  });
  // On a link to lines of a file: the passage, in a floating bubble.
  area.addEventListener('mouseover', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('.bubble a[href]');
    if (!a || a === peekFor) return;
    hidePeek();
    const link = linkedFile(a.getAttribute('href') ?? '', inPane(panes.find((x) => x.transcript === area) ?? focused, activeDir));
    if (!link?.lines) return;
    peekFor = a;
    const p = panes.find((x) => x.transcript === area) ?? focused;
    const lines = link.lines;
    peekTimer = setTimeout(() => void showPeek(a, p, link.path, lines), 250);
  });
  area.addEventListener('mouseout', (e) => {
    // (not shown yet: the link left, no bubble; shown: the pointer may be on its way to it)
    if (peekFor && !peek.matches(':popover-open') && !peekFor.contains(e.relatedTarget as Node | null)) hidePeek();
  });
}

const PEEK_MAX = 40; // (lines shown at most: the rest in the side panel)
const peek = document.body.appendChild(div('line-peek'));
peek.popover = 'manual';
let peekFor: HTMLElement | null = null;
let peekTimer: ReturnType<typeof setTimeout> | null = null;
let peekWatch: ReturnType<typeof setInterval> | null = null;
let peekSeen = 0; // (when the pointer was last on the link or the bubble)
let peekOpen: (() => void) | null = null; // (a click on the bubble: the file at these lines)
const PEEK_GRACE = 300; // (ms to cross from the link to the bubble)
/** The point (page pixels) is on the link hovered, or on its bubble. */
function onPeek(x: number, y: number) {
  const inside = (c: DOMRect, slack: number) => x >= c.left - slack && x <= c.right + slack && y >= c.top - slack && y <= c.bottom + slack;
  return Boolean(peekFor?.isConnected && [...peekFor.getClientRects()].some((c) => inside(c, 2)))
    || (peek.matches(':popover-open') && inside(peek.getBoundingClientRect(), 0));
}
function hidePeek() {
  if (peekTimer) clearTimeout(peekTimer);
  if (peekWatch) clearInterval(peekWatch);
  peekTimer = peekWatch = null;
  peekFor = null;
  peekOpen = null;
  if (peek.matches(':popover-open')) peek.hidePopover();
}
peek.addEventListener('click', () => { const open = peekOpen; hidePeek(); open?.(); });
async function showPeek(a: HTMLElement, p: Pane, path: string, { from, to }: Lines) {
  const f = await inPane(p, () => window.api.readFile(path)).catch(() => null);
  if (peekFor !== a) return; // (the pointer left meanwhile)
  const all = f?.kind === 'text' ? f.content.split('\n') : null;
  const name = path.split('/').pop() ?? path;
  let body: string;
  if (!all) body = `<div class="peek-none">${f ? 'Aperçu indisponible pour ce fichier.' : 'Fichier introuvable.'}</div>`;
  else if (from > all.length) body = `<div class="peek-none">Le fichier n’a que ${all.length} lignes.</div>`;
  else {
    const last = Math.min(to, all.length, from + PEEK_MAX - 1);
    const text = all.slice(from - 1, last).join('\n');
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : name.toLowerCase();
    const lang = EXT_LANG[ext];
    const html = lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value : esc(text);
    // (a row per line: a long one wraps, its number stays beside it)
    const rows = htmlLines(html).map((line, i) => `<span class="peek-n">${from + i}</span><code>${line || ' '}</code>`).join('');
    const more = Math.min(to, all.length) > last ? `<div class="peek-more">… ${Math.min(to, all.length) - last} lignes de plus</div>` : '';
    body = `<div class="peek-code hljs">${rows}</div>${more}`;
  }
  const where = from === to ? `ligne ${from}` : `lignes ${from}–${to}`;
  peek.innerHTML = `<div class="peek-head"><span class="peek-name"></span><span class="peek-lines">${where}</span></div><div class="peek-body">${body}</div>`;
  peek.querySelector<HTMLElement>('.peek-name')!.textContent = f?.outside ? shortPath(f.path) : path;
  peek.showPopover();
  const r = a.getBoundingClientRect();
  const t = peek.getBoundingClientRect();
  const below = r.bottom + 8 + t.height <= innerHeight - 6 || r.top - 8 - t.height < 6;
  peek.style.top = `${below ? Math.min(r.bottom + 8, innerHeight - t.height - 6) : r.top - 8 - t.height}px`;
  peek.style.left = `${Math.max(6, Math.min(r.left, innerWidth - t.width - 6))}px`;
  peekOpen = () => { if (p !== focused) focusPane(p); void openFile(path, { tab: true, lines: { from, to } }); };
  peekSeen = performance.now();
  // While it shows: the pointer's real place, asked of the app (the page's events can miss it
  // leaving). On the link or the bubble it stays; off both a moment, it goes.
  peekWatch = setInterval(() => {
    void window.api.cursor().then((at) => {
      if (peekFor !== a) return;
      if (at && onPeek(at.x, at.y)) peekSeen = performance.now();
      else if (performance.now() - peekSeen > PEEK_GRACE) hidePeek();
    }, () => {});
  }, 100);
}
/** Highlighted HTML cut at its line breaks, each line with its spans closed and opened again. */
function htmlLines(html: string): string[] {
  const out: string[] = [];
  const open: string[] = [];
  let line = '';
  for (const part of html.split(/(<span[^>]*>|<\/span>|\n)/)) {
    if (part === '\n') {
      out.push(line + '</span>'.repeat(open.length));
      line = open.join('');
    } else {
      if (part.startsWith('<span')) open.push(part);
      else if (part === '</span>') open.pop();
      line += part;
    }
  }
  out.push(line);
  return out;
}
// (the link and its bubble left by any way, even redrawn under the pointer: the bubble goes,
// after a moment to cross from one to the other once it shows)
document.addEventListener('mousemove', (e) => {
  if (!peekFor) return;
  if (onPeek(e.clientX, e.clientY)) peekSeen = performance.now();
  else if (!peek.matches(':popover-open') || performance.now() - peekSeen > PEEK_GRACE) hidePeek();
});
document.addEventListener('scroll', (e) => { if (!peek.contains(e.target as Node)) hidePeek(); }, true); // (its own scroll: it stays)
window.addEventListener('blur', hidePeek);

// ---------- ⌘F: search the conversation worked in, the file in the viewer or the page of the browser (the one clicked last) ----------
let findZone: 'chat' | 'viewer' | 'browser' = 'chat';
document.addEventListener('pointerdown', (e) => {
  const t = e.target as HTMLElement;
  if (t.closest('.find-bar')) return;
  findZone = t.closest('#viewer') ? 'viewer' : t.closest('#browserPanel') ? 'browser' : t.closest('.chat') ? 'chat' : findZone;
}, true);
const findBar = document.body.appendChild(div('find-bar hidden', '<input type="text" spellcheck="false" autocomplete="off" placeholder="Rechercher"><span class="find-count"></span><button type="button" class="ghost icon find-prev" title="Précédent (⇧↩)">↑</button><button type="button" class="ghost icon find-next" title="Suivant (↩)">↓</button><button type="button" class="ghost icon find-close" title="Fermer (Échap)">✕</button>'));
const findInput = findBar.querySelector('input')!;
let findRoot: HTMLElement | null = null; // (what is searched)
let findPage: Webview | null = null; // (the browser's page, when it is what is searched: Chromium finds in it)
let found: Range[] = [];
let foundAt = 0;

function openFind() {
  closeFind(); // (what was searched before, if it is something else)
  // (a page that has the keyboard: a PDF takes it as it opens, without a click)
  const typing = document.activeElement;
  if (typing && typing === shownPdf()) findZone = 'viewer';
  else if (typing && typing === currentPage() && browserShown()) findZone = 'browser';
  const page = findZone === 'browser' && browserShown() ? currentPage() : findZone === 'viewer' ? shownPdf() : undefined;
  findPage = page && ready.has(page) && !/^(about:blank)?$/.test(pageUrl(page)) && !failures.has(page) ? page : null;
  findRoot = findPage ? findPage.parentElement : findZone === 'viewer' && !$('viewer').classList.contains('hidden') ? $('viewerBody') : focused.transcript;
  const sel = (findPage ? quoteFromPage?.text.trim() : window.getSelection()?.toString())?.trim();
  if (quoteFromPage) hideQuoteBtn();
  if (sel && !sel.includes('\n')) findInput.value = sel;
  findBar.classList.remove('hidden');
  placeFind();
  findInput.focus();
  findInput.select();
  runFind(false);
  // (in a conversation: its turns not drawn yet are, then searched)
  const p = panes.find((x) => x.transcript === findRoot);
  if (p && pasts.get(p.transcript)?.from) void drawPast(p, 0).then((all) => { if (all && findRoot === p.transcript) runFind(false); });
}
function closeFind() {
  findBar.classList.add('hidden');
  CSS.highlights.delete('find');
  CSS.highlights.delete('find-current');
  if (findPage?.isConnected) findPage.stopFindInPage('clearSelection');
  findPage = null;
  findRoot = null;
  found = [];
}
/** At the top right of what is searched, under the bar of the window. */
function placeFind() {
  if (!findRoot) return;
  const r = findRoot.getBoundingClientRect();
  findBar.style.top = `${Math.max(r.top, topbar.getBoundingClientRect().bottom) + 8}px`;
  findBar.style.left = `${Math.max(r.left + 8, r.right - findBar.offsetWidth - 18)}px`;
}
/** The matches, again; step: to the next (1) or previous (-1) one, or false for a new text (the first one on screen). */
function runFind(step: number | false) {
  if (!findRoot) return;
  if (findPage) return findInPage(findPage, step);
  const root = findRoot;
  found = findRanges(root, findInput.value, '.gutter');
  if (step === false) {
    const top = root.getBoundingClientRect().top;
    foundAt = Math.max(0, found.findIndex((r) => r.getBoundingClientRect().bottom >= top));
  } else foundAt = found.length ? (foundAt + step + found.length) % found.length : 0;
  CSS.highlights.set('find', new Highlight(...found));
  const cur = found[foundAt];
  if (cur) {
    revealStep(cur.startContainer); // (in a run of tool calls folded)
    CSS.highlights.set('find-current', new Highlight(cur));
    const r = cur.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    if (r.top < box.top + 50 || r.bottom > box.bottom - 30) root.scrollTop += r.top - box.top - box.height / 3;
  } else CSS.highlights.delete('find-current');
  findBar.querySelector<HTMLElement>('.find-count')!.textContent = found.length ? `${foundAt + 1}/${found.length}` : findInput.value.trim() ? 'Aucun' : '';
}
const findCount = findBar.querySelector<HTMLElement>('.find-count')!;
let pageSearch = 0; // (the last search asked of the page: the counts of an older one are not shown)
function findInPage(page: Webview, step: number | false) {
  const text = findInput.value;
  if (text.trim()) return void (pageSearch = page.findInPage(text, { forward: step !== -1, findNext: step === false }));
  pageSearch = 0;
  page.stopFindInPage('clearSelection');
  findCount.textContent = '';
}
function onFoundInPage(page: Webview, e: Event) {
  const r = rec(rec(e).result);
  if (page !== findPage || num(r.requestId) !== pageSearch || r.finalUpdate !== true) return;
  findCount.textContent = num(r.matches) ? `${num(r.activeMatchOrdinal)}/${num(r.matches)}` : 'Aucun';
}
/** Closes the search; one made in the browser's page gives it the keyboard back. */
function leaveFind() {
  const page = findPage;
  closeFind();
  page?.focus();
}
findInput.addEventListener('input', () => runFind(false));
findInput.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); runFind(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); leaveFind(); }
});
findBar.querySelector<HTMLElement>('.find-prev')!.onclick = () => runFind(-1);
findBar.querySelector<HTMLElement>('.find-next')!.onclick = () => runFind(1);
findBar.querySelector<HTMLElement>('.find-close')!.onclick = leaveFind;
document.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'f' || e.shiftKey || e.altKey || !(MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return;
  e.preventDefault();
  openFind();
});
window.api.onFind(openFind); // (the application's menu)
window.addEventListener('resize', placeFind);

// ---------- quote a passage of the conversation (select it, then "Citer") ----------
const quoteBtn = document.createElement('button');
quoteBtn.className = 'quote-btn hidden';
quoteBtn.type = 'button';
quoteBtn.textContent = '❝ Citer';
quoteBtn.title = 'Citer ce passage dans votre message';
document.body.appendChild(quoteBtn);
let quoteRange: Range | null = null;
let quoteFile = false; // (the passage is of the file in the viewer)
let quoteFromPage: { text: string; from: string; key: string | null } | null = null; // (a passage of a page of the browser panel, or of a PDF)

/** The selected text; formulas give back their LaTeX source instead of their rendering. */
function selectionText(range: Range) {
  const box = document.createElement('div');
  box.appendChild(range.cloneContents());
  box.querySelectorAll<HTMLElement>('.katex').forEach((k) => {
    const src = k.querySelector<HTMLElement>('annotation')?.textContent;
    const display = Boolean(k.closest<HTMLElement>('.katex-display'));
    k.replaceWith(src ? (display ? `$$${src}$$` : `$${src}$`) : k.textContent);
  });
  box.querySelectorAll<HTMLElement>('.edit-msg, .resume-btn, button').forEach((b) => b.remove());
  box.style.cssText = 'position:fixed;left:-10000px;top:0;white-space:pre-wrap;width:600px';
  document.body.appendChild(box);
  const text = box.innerText;
  box.remove();
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function hideQuoteBtn() {
  quoteBtn.classList.add('hidden');
  quoteRange = null;
  quoteFromPage = null;
}

/** The "Citer" button under a selection of the conversation or of the viewer. */
function showQuoteBtn(range: Range, file: boolean) {
  const rects = range.getClientRects();
  const r = rects[rects.length - 1] || range.getBoundingClientRect();
  showQuoteAt(r.right, r.bottom);
  quoteRange = range.cloneRange();
  quoteFile = file;
}

/** The button under a point (the end of a selection); `page`: the passage, when it is of a page of the browser. */
function showQuoteAt(x: number, y: number, page: typeof quoteFromPage = null) {
  quoteRange = null;
  quoteFromPage = page;
  quoteBtn.classList.remove('hidden');
  const w = quoteBtn.offsetWidth;
  quoteBtn.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2))}px`;
  quoteBtn.style.top = `${Math.min(window.innerHeight - 40, y + 6)}px`;
}

document.addEventListener('mousedown', (e) => { if (e.target !== quoteBtn) hideQuoteBtn(); });
for (const p of panes) p.transcript.addEventListener('scroll', hideQuoteBtn);
quoteBtn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
quoteBtn.onclick = () => {
  if (quoteFromPage) {
    const { text, from, key } = quoteFromPage;
    const p = shownPanes().find((x) => sessionOf(x) === key) ?? focused; // (the conversation of the page's project)
    focusPane(p);
    return inPane(p, () => quoteText(text, from));
  }
  if (quoteRange) quoteFile ? quoteViewer(quoteRange) : quote(quoteRange);
};

/** The passage (a range of the conversation) goes into the input, as a quote; `from`: the file it comes from, first. */
function quote(range: Range, from = '') {
  const text = selectionText(range);
  window.getSelection()?.removeAllRanges();
  quoteText(text, from);
}

/** A text into the input, as a quote, after what is typed; `from` (where it comes from) on its first line. */
function quoteText(text: string, from = '') {
  hideQuoteBtn();
  if (!text) return;
  const quote = [...(from ? [from] : []), ...text.split('\n')].map((l) => `> ${l}`.trimEnd()).join('\n');
  const cur = input.value;
  const sep = !cur ? '' : cur.endsWith('\n\n') ? '' : cur.endsWith('\n') ? '\n' : '\n\n';
  input.value = `${cur}${sep}${quote}\n\n`;
  autosize();
  noteDraft();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// ---------- generation timing ----------

/** A share of the plan's session: "+2 %", "+0,4 %", "< 0,1 %" (tenths only below 10, when there are some). */
const fmtSession = (p: number) => (p < 0.05 ? '< 0,1 %' : `+${fmtNum(p, Number.isInteger(p) || p >= 10 ? 0 : 1)} %`);

function formatStats(s: TurnStats) {
  if (!s.tokens && !s.exact) return fmtDuration(s.totalMs); // (not counted: a notebook)
  return [fmtDuration(s.totalMs), `${s.exact ? '' : '≈'}${s.tokens} tokens`, s.session === undefined ? '' : `${fmtSession(s.session)} de session`, `${fmtNum(s.tps ?? 0)} tok/s`].filter(Boolean).join(' · ');
}

function statsDetails(s: TurnStats) {
  if (!s.tokens && !s.exact) return `Durée totale de la réponse : ${fmtDuration(s.totalMs)}`;
  return [
    `Durée totale de la réponse : ${fmtDuration(s.totalMs)} (${s.steps} appel${s.steps > 1 ? 's' : ''} au modèle, outils compris)`,
    `Génération : ${fmtDuration(s.genMs)} pour ${s.tokens} tokens${s.exact ? '' : ' (en partie estimés : le flux est arrêté après chaque action)'}`,
    `Vitesse moyenne de génération : ${fmtNum(s.tps ?? 0)} tokens/s`,
    `Lecture du prompt : ${fmtDuration(s.promptMs)}`,
    ...(s.session === undefined ? [] : [`Session de l’abonnement utilisée par cette réponse : ${fmtSession(s.session)} (fenêtre de 5 heures)`]),
  ].join('\n');
}

// Progress of the prompt reading (before the first token), when the server reports it.
let promptProgress: Pane['promptProgress'] = null; // { id, value, t0 }
let modelStatus = ''; // what the call waits for: its turn, the model

function promptProgressText() {
  if (!promptProgress) return '';
  const { value, t0 } = promptProgress;
  let text = `lecture du prompt ${Math.floor(value * 100)} %`;
  if (value >= 0.03 && value < 1) {
    const remaining = ((performance.now() - t0) * (1 - value)) / value;
    if (remaining >= 1000) text += `, encore ≈ ${fmtDuration(remaining)}`;
  }
  return text;
}

/** What the agent kept before a compaction: its memory notes, and the lines added to the project's notes file. */
function keptCard(ev: EventOf<'kept'>): HTMLElement {
  const d = div('kept');
  d.appendChild(div('kept-title', '🧠 Retenu avant le compactage'));
  const row = (text: string, where: string, title: string, quoted = true) => {
    const r = d.appendChild(div('kept-row'));
    r.title = title;
    r.append(div('kept-text', quoted ? `« ${esc(text)} »` : `<code>${esc(text)}</code>`), div('kept-where', esc(where)));
  };
  for (const note of ev.memory) row(note, 'dans la mémoire', 'Gardé pour toute la conversation. Retirable via 🧠 sous la zone de saisie.');
  if (ev.update) row(ev.update, 'confié à un sous-agent', 'Mis à jour par un sous-agent avant le résumé : il reçoit tout ce qu’il faut savoir, et a la place de lire le fichier.', false);
  for (const { fact, section } of ev.project) row(fact, `ajouté à ${ev.file} › ${section}`, `Ajouté à ${ev.file}, section « ${section} » : lu au début de chaque conversation de ce projet.`);
  return d;
}

function onPromptProgress(ev: EventOf<'prompt_progress'>) {
  if (!promptProgress || promptProgress.id !== ev.id) promptProgress = { id: ev.id, t0: performance.now(), value: 0 };
  promptProgress.value = ev.progress;
  if (ev.progress >= 1) promptProgress = null;
  // Manual compaction has no running timer: show it directly.
  if (!runTimer && running) $('status').textContent = `Compactage… ${promptProgressText()}`;
}

// Generation in progress (after the prompt was read).
let liveGen: Bubble | null = null;

function liveGenText() {
  if (!liveGen || promptProgress) return '';
  const secs = (performance.now() - (liveGen.firstAt ?? 0)) / 1000;
  const rate = secs > 1 ? ` · ${fmtNum((liveGen.pieces ?? 0) / secs)} tok/s` : '';
  return `génération ${liveGen.pieces} tokens${rate}`;
}

// Live timer for the whole answer, in the status line.
let runTimer: Pane['runTimer'];
/** since: when the turn started (Date.now()), for a turn under way found again; else now. */
function startRunTimer(since?: number | null) {
  const t0 = performance.now() - (since ? Math.max(0, Date.now() - since) : 0);
  const p = pane;
  clearInterval(runTimer);
  const tick = () => inPane(p, () => {
    const extra = modelStatus || promptProgressText() || liveGenText();
    $('status').textContent = `L’agent travaille… ${fmtDuration(performance.now() - t0)}${extra ? ` · ${extra}` : ''}`;
  });
  tick();
  runTimer = setInterval(tick, 100);
}
function stopRunTimer() {
  modelStatus = '';
  clearInterval(runTimer);
  runTimer = undefined;
}

// ---------- rendering agent events ----------
/** What a harness does in the browser panel, as its card says it. */
const BROWSER_ACTIONS: Record<string, string> = {
  navigate: 'Ouvrir', snapshot: 'Lire la page', click: 'Cliquer', type: 'Saisir', press: 'Touches', scroll: 'Défiler',
  screenshot: 'Capture d’écran', evaluate: 'Script', console: 'Console', wait: 'Attendre',
};
function summarize(tool: string, args: ToolArgs = {}) {
  switch (tool) {
    case 'run': return args.command || '';
    case 'web_search': return args.query || '';
    case 'fetch': return args.url || '';
    case 'notebook': return [args.name, args.question].filter(Boolean).join(' · ');
    case 'browser': return `${BROWSER_ACTIONS[args.action ?? ''] ?? args.action ?? ''} ${args.detail ?? ''}`.trim();
    case 'search': return `${args.query || args.pattern || ''}  ${args.path && args.path !== '.' ? `in ${args.path}` : ''}`;
    case 'read': return `${args.path || ''}${args.start ? `:${args.start}-${args.end || ''}` : ''}`;
    case 'recall': return args.query || '';
    case 'remember': return args.note || '';
    case 'forget': return `note ${args.id || ''}`;
    case 'ask': {
      const n = parseQuestions(args.body).length;
      return `${n} question${n > 1 ? 's' : ''}`;
    }
    case 'plan': {
      const n = parsePlan(args.body).length; // (as the agent counts them: a step's commands are part of it)
      return `${n} tâche${n > 1 ? 's' : ''}`;
    }
    default: return args.path || '.';
  }
}

// ---------- steps: reasoning, assessments, compactions, tool calls ----------
// Each a row: its icon (its state's color: blue and shimmering while it runs, yellow while it
// waits for the user, red when it failed, grey when done), its title, and what it read and
// wrote, shown on a click. Rows that follow each other are linked, as a vertical stepper.
function stepHead(kind: string, title: string, path = '') {
  return `<span class="step-icon">${stepIconSvg(kind, path)}</span><div class="card-head"><span class="tool">${esc(title)}</span><span class="summary"></span></div>`;
}
/** A row that opens on a click on its head (not when text of it is being selected). */
/** A warning of the app (what it did when the model went wrong): a row of the steps, under the one it is about. */
function noteRow(text: string) {
  const el = div('card step note');
  el.innerHTML = `${stepHead('note', '')}`;
  const line = el.querySelector<HTMLElement>('.tool')!;
  line.textContent = text;
  if (!replaying) line.classList.add('fresh');
  return el;
}
/** Warnings about the action that comes next, held until its row is drawn (or the turn moves on). */
let heldNotes: string[] = [];
function addHeldNotes() {
  const notes = heldNotes;
  heldNotes = [];
  for (const text of notes) add(noteRow(text));
}
/** The row of a step under way (one of a kind at a time), replaced by its result where it was. */
function pendingStep(kind: string) {
  const rows = [...(target ?? transcript).querySelectorAll<HTMLElement>(`.${kind}.pending`)];
  for (const r of rows.slice(1)) r.remove();
  return rows[0] ?? null;
}
function placeStep<T extends HTMLElement>(pending: HTMLElement | null, el: T): T {
  if (!pending && replaying) {
    // (a conversation drawn again has no rows under way: the step goes above the warnings of its attempts)
    let first: Element | null = null;
    for (let n = (target ?? transcript).lastElementChild; n?.classList.contains('note'); n = n.previousElementSibling) first = n;
    if (first) {
      first.before(el);
      return el;
    }
  }
  if (!pending) return add(el);
  pending.replaceWith(el); // (the warnings drawn while it ran stay under it)
  return el;
}
function stepRow(className: string, kind: string, title: string, body = '') {
  const el = div(`card step ${className}`);
  el.innerHTML = `${stepHead(kind, title)}<div class="card-body">${body}</div>`;
  el.querySelector<HTMLElement>('.card-head')!.onclick = () => !getSelection()?.toString() && el.classList.toggle('open');
  return el;
}
/** A reasoning: a row before its answer. */
function thinkingStep(b: Bubble): HTMLElement {
  const el = stepRow('thinking running', 'thinking', 'Réflexion', '<div class="thinking-text"></div>');
  b.el.before(el);
  return el;
}
function setThinking(el: HTMLElement, summary: string, text: string) {
  el.querySelector<HTMLElement>('.summary')!.textContent = summary;
  el.querySelector<HTMLElement>('.thinking-text')!.textContent = text;
}

const TOOL_LABEL: Record<string, string> = { list: 'Lister', read: 'Lire', search: 'Chercher', write: 'Écrire', edit: 'Modifier', run: 'Exécuter', web_search: 'Web', fetch: 'Page web', agent: 'Sous-agent', plan: 'Plan', remember: 'Mémoriser', forget: 'Oublier', recall: 'Retrouver', ask: 'Questions', image: 'Image', browser: 'Navigateur', notebook: 'Notebook' };

function renderDiff(diff: string) {
  const lines = diff.split('\n');
  const kind = (l: string) => (l.startsWith('@@') || l.startsWith('+++') || l.startsWith('---') ? 'hunk' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx');
  // The words changed inside a line: lines removed then added, taken in pairs (the first removed with the first added…).
  const marks = new Map<number, Piece[]>();
  for (let i = 0; i < lines.length;) {
    if (kind(lines[i]) !== 'del') { i++; continue; }
    const del = i;
    while (i < lines.length && kind(lines[i]) === 'del') i++;
    const add = i;
    while (i < lines.length && kind(lines[i]) === 'add') i++;
    for (let k = 0; k < Math.min(add - del, i - add); k++) {
      const d = wordDiff(lines[del + k].slice(1), lines[add + k].slice(1));
      if (!d) continue;
      marks.set(del + k, d.before);
      marks.set(add + k, d.after);
    }
  }
  return `<pre class="diff">${lines.map((l, i) => {
    const pieces = marks.get(i);
    const text = pieces ? esc(l[0]) + pieces.map(([t, changed]) => (changed ? `<span class="wd">${esc(t)}</span>` : esc(t))).join('') : esc(l);
    return `<span class="${kind(l)}">${text || ' '}</span>`;
  }).join('')}</pre>`;
}

function streamingDisplay(raw: string) {
  // Hide tool tags while streaming; show only the prose.
  // Complete native calls become our tags; one still left is not complete yet: hide it.
  let visible = normalizeToolCalls(splitThinking(raw).text);
  const open = visible.indexOf('<|tool_call>');
  const nativePending = open >= 0;
  if (nativePending) visible = visible.slice(0, open);
  const { text, actions } = parseActions(visible, { final: false });
  const pending = nativePending || actions.some((a) => !a.complete);
  return { text: holdUnfinishedLink(text.replace(/<\|?[a-z_]*$/, '')), pending };
}

// Streaming redraws are batched: redrawing a long answer (Markdown, KaTeX) and
// its reflection at every token saturates the window over a long generation.
const dirty = new Set<Bubble>();
let drawTimer: ReturnType<typeof setTimeout> | null = null;
let drawCost = 0;

function scheduleDraw(b: Bubble) {
  dirty.add(b);
  if (drawTimer) return;
  // At most ~10 redraws per second, fewer when a redraw is slow.
  drawTimer = setTimeout(drawStreaming, Math.max(100, drawCost * 4));
}

function drawStreaming() {
  drawTimer = null;
  const t0 = performance.now();
  for (const b of dirty) {
    if (b.ended) continue;
    // Reasoning written in the answer itself (<think>, or <reasoning> as in the
    // notes of the history, which the model imitates after a tool result): shown
    // live too, not only once the generation is over.
    const inline = splitThinking(b.raw).thinking;
    if (inline.trim() && !b.thinkingEl) b.thinkingEl = thinkingStep(b);
    if (b.thinkingEl) setThinking(b.thinkingEl, b.thinkPieces ? `${b.thinkPieces} tokens` : '', b.thinking + inline);
    const { text, pending } = streamingDisplay(b.raw);
    const tool = b.toolPending && b.toolName ? ` (${esc(b.toolName)})` : '';
    // A file being written or edited: a card to follow it in the side panel.
    b.live = liveAction(normalizeToolCalls(splitThinking(b.raw).text));
    const live = b.live ? liveCard(b) : '';
    b.bubble.innerHTML = markdown(text) + (live || (pending || b.toolPending ? `<p class="muted"><span class="spin">◌</span> prépare une action${tool}…</p>` : ''));
    showImages(b.bubble);
    fadeInText(b);
    placeCaret(b.bubble);
    if (liveBubble === b) renderLivePanel();
  }
  dirty.clear();
  drawCost = performance.now() - t0;
  forPanes(() => scrollDown());
}

/** The blinking caret right after the last character written (not alone on a line under the last block). */
function placeCaret(bubble: HTMLElement) {
  const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => n.parentElement?.closest('.muted, .live-action, .katex, .math') ? NodeFilter.FILTER_REJECT
      : n.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  });
  let last: Node | null = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) last = n;
  if (!last || bubble.querySelector('.muted, .live-action')) return; // (nothing yet, or an action being prepared: its own sign)
  const caret = document.createElement('span');
  caret.className = 'caret';
  const after = last.parentElement?.classList.contains('fresh') ? last.parentElement : last; // (out of the fade of the text just come)
  after.parentNode?.insertBefore(caret, after.nextSibling);
}

// The text of an answer comes in at each redraw: its new pieces fade in. The bubble is drawn
// again from scratch at each one, so a piece still fading is wrapped again, its animation
// set back by its age to go on where it was.
const TEXT_FADE = 360;
function fadeInText(b: Bubble) {
  if (calm) return;
  const settled = replaying || b.drawnBefore;
  b.drawnBefore = false;
  const now = performance.now();
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(b.bubble, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => n.parentElement?.closest('.muted, .live-action, pre') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const length = nodes.reduce((sum, n) => sum + n.data.length, 0);
  if (settled) { // (only what comes from now on fades)
    b.shown = length;
    b.arrivals = [];
    return;
  }
  const shown = Math.min(b.shown ?? 0, length); // (a piece of markdown that closes may shorten the text)
  b.arrivals = (b.arrivals ?? []).filter((a) => a.from < shown);
  if (length > shown) b.arrivals.push({ from: shown, at: now });
  b.shown = length;
  // (the oldest piece still fading starts the zone to wrap; before it, all is in place)
  const recent = b.arrivals.findIndex((a) => now - a.at < TEXT_FADE);
  b.arrivals = recent < 0 ? [] : b.arrivals.slice(Math.max(0, recent - 1));
  const live = b.arrivals.filter((a) => now - a.at < TEXT_FADE);
  if (!live.length) return;
  let offset = 0;
  for (const node of nodes) {
    const start = offset;
    offset += node.data.length;
    if (offset <= live[0].from) continue;
    // Cut the node at each piece's start, from its end (the offsets before stay right).
    const cuts = live.filter((a) => a.from < offset).map((a) => ({ ...a, from: Math.max(a.from, start) }));
    let rest: Text = node;
    for (let i = cuts.length - 1; i >= 0; i--) {
      const piece = cuts[i].from > start ? rest.splitText(cuts[i].from - start) : rest;
      if (!piece.data) continue;
      const span = document.createElement('span');
      span.className = 'fresh';
      span.style.animationDelay = `${-Math.round(now - cuts[i].at)}ms`;
      piece.replaceWith(span);
      span.appendChild(piece);
      if (piece === rest) break;
    }
  }
}

// ---------- images the agent shows ----------
// ![…](path) in an answer: the file is read by the app (an absolute path, file://, or a path
// in the project), never by the page; web addresses stay links. Read once: an answer being
// written is drawn again at each piece.
const images = new Map<string, string | null>();
const imagesAsked = new Map<string, Promise<string | null>>();
function showImages(root: HTMLElement) {
  for (const img of root.querySelectorAll<HTMLImageElement>('img[data-src]')) {
    const src = img.dataset.src ?? '';
    const known = images.get(src);
    if (known) img.src = known;
    else if (known === null) missingImage(img);
    else {
      if (!imagesAsked.has(src)) imagesAsked.set(src, window.api.readImage(src).catch(() => null).then((data) => { images.set(src, data); return data; }));
      imagesAsked.get(src)!.then((data) => { if (data) img.src = data; else missingImage(img); });
    }
    img.onclick = () => { if (img.src) openLightbox(img.src, img.alt); };
    // (dropped on the files panel: saved in the project)
    img.draggable = true;
    img.ondragstart = (e) => {
      draggedImage = src;
      e.dataTransfer?.setData('text/plain', src);
    };
    img.ondragend = () => { draggedImage = null; };
    // In its top right corner: the button that saves it.
    if (!img.parentElement?.classList.contains('img-wrap')) {
      const wrap = document.createElement('span');
      wrap.className = 'img-wrap';
      img.replaceWith(wrap);
      wrap.appendChild(img);
      const save = wrap.appendChild(document.createElement('button'));
      save.type = 'button';
      save.className = 'img-save';
      save.innerHTML = DOWNLOAD_ICON;
      save.dataset.tip = 'Télécharger l’image';
      save.onclick = async (e) => {
        e.stopPropagation();
        const saved = await window.api.saveImage(src).catch((err: unknown) => { $('status').textContent = String(err); return null; });
        if (saved) $('status').textContent = `Image enregistrée : ${saved}`;
      };
    }
  }
}
const DOWNLOAD_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v8m0 0L4.8 7.3M8 10.5l3.2-3.2M3 13.5h10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
let draggedImage: string | null = null; // (an image of an answer being dragged: its address)
/** An image that cannot be shown: its name and where it was said to be. */
function missingImage(img: HTMLImageElement) {
  if (!img.isConnected) return;
  if (img.parentElement?.classList.contains('img-wrap')) img.parentElement.replaceWith(img); // (nothing to save)
  const src = img.dataset.src ?? '';
  const link = /^https?:/i.test(src);
  const el = document.createElement(link ? 'a' : 'span');
  el.className = 'missing-img';
  el.textContent = `🖼 ${img.alt || src.split('/').pop() || 'image'}`;
  el.title = link ? src : `Image introuvable : ${src}`;
  if (el instanceof HTMLAnchorElement) el.href = src;
  img.replaceWith(el);
}
/** An image at full size, over the window; a click or Escape closes it. */
function openLightbox(src: string, alt: string) {
  const box = document.body.appendChild(div('lightbox'));
  const img = box.appendChild(document.createElement('img'));
  img.src = src;
  img.alt = alt;
  const close = () => { box.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  box.onclick = close;
  document.addEventListener('keydown', onKey, true);
}

// ---------- a file being written or edited, followed live in the side panel ----------
let liveBubble: Bubble | null = null;
let livePane: Pane | null = null; // (the pane of the answer followed)
let viewerPane: Pane | null = null; // (the pane whose project the file shown is from: its reads go through it)
/** The side panels of the pane worked in are closed (its conversation is drawn again, or another one shown). */
function closePanelsOfPane() {
  if (livePane === pane) closeLivePanel();
  if (panelPane === pane) closeAgentPanel();
}

function liveCard(b: Bubble) {
  const a = b.live;
  if (!a) return '';
  const lines = (s?: string) => (s ? s.split('\n').length : 0);
  let info = '';
  if (a.tool === 'write') info = `${lines(a.content)} ligne${lines(a.content) > 1 ? 's' : ''}`;
  else {
    const pairs = partialEditPairs(a.body);
    const found = pairs.map((_, k) => b.located[k]).filter(Boolean);
    info = !pairs.length ? 'bloc à remplacer…' : found.length ? `bloc trouvé (l. ${found.map((f) => (f.startLine === f.endLine ? f.startLine : `${f.startLine}–${f.endLine}`)).join(', ')})` : 'recherche du bloc…';
  }
  const label = a.tool === 'write' ? 'Écriture' : 'Modification';
  return `<div class="live-action${liveBubble === b ? ' shown' : ''}" title="Suivre dans le panneau de droite">${a.complete ? '✓' : '<span class="spin">◌</span>'} <b>${label}</b> <code>${esc(a.path || '…')}</code> <span class="muted">· ${esc(info)}</span><span class="sub-open">›</span></div>`;
}

async function openLivePanel(b: Bubble) {
  if (!b.live) return;
  closeViewer();
  closeAgentPanel();
  liveBubble = b;
  livePane = pane;
  $('livePanelBody').dataset.scrolled = '';
  $('livePanel').classList.remove('hidden');
  // An edit: the file as it is, to show the block found and its replacement.
  if (b.live.tool === 'edit' && b.live.path && b.liveFile?.path !== b.live.path) {
    try {
      const f = await window.api.readFile(b.live.path);
      b.liveFile = { path: b.live.path, text: f.kind === 'text' ? f.content.replace(/\r\n/g, '\n') : null };
    } catch { b.liveFile = { path: b.live.path, text: null }; }
  }
  renderLivePanel(true);
  scheduleDraw(b);
}

function closeLivePanel() {
  liveBubble = null;
  livePane = null;
  $('livePanel').classList.add('hidden');
  $('livePanelBody').replaceChildren();
}

// ---------- the browser panel: each project's web pages, in the same tabs as its files ----------
// The harness of a conversation drives one of its project's tabs (its own, or the one the user shows it).
/** The <webview> element's methods used here (Electron's tag; its type is not in the window's). */
interface Webview extends HTMLElement {
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  loadURL(url: string): Promise<void>;
  findInPage(text: string, options: { forward: boolean; findNext: boolean }): number;
  stopFindInPage(action: 'clearSelection'): void;
  getWebContentsId(): number;
}
const browserPanel = $('browserPanel');
const browserBody = $('browserBody');
const browserUrlInput = $<HTMLInputElement>('browserUrl');
/** A web page in a tab; `page` is null while it sleeps (not opened since the launch, or let go for others): shown, it loads. `agent`: opened by a harness, not kept across launches (else they pile up). `notebook`: of the knowledge base, with its own login; no harness drives it. */
interface PageTab { kind: 'page'; n: number; dir: string; url: string; title: string; page: Webview | null; usedAt: number; agent?: boolean; notebook?: boolean }
let pageTabs: PageTab[] = [];
let shownPage: PageTab | null = null; // the tab the browser panel shows
const lastPage = new Map<string, PageTab>(); // project folder -> its page shown last
const drivers = new Map<string, PageTab>(); // conversation -> the tab its harness drives
const ready = new WeakSet<Webview>(); // (its methods answer from its first dom-ready)
// The last load of a page, when it failed: Electron draws nothing then, not even an error page.
const failures = new WeakMap<Webview, { url: string; code: number; name: string }>();
/** What the panel says of a failed load, by Chromium's error code. */
function failureText(code: number) {
  if (code === -102 || code === -101 || code === -100) return 'Rien ne répond à cette adresse. Le serveur est-il lancé ?';
  if (code === -105 || code === -137) return 'Cette adresse est introuvable.';
  if (code === -106) return 'Pas de connexion Internet.';
  if (code === -118 || code === -7) return 'Le serveur ne répond pas.';
  if (code <= -200 && code > -300) return 'Le certificat de ce site n’est pas valide.';
  return 'La page n’a pas pu s’ouvrir.';
}
let parkTimer: ReturnType<typeof setTimeout> | undefined;
const MAX_PAGES = 8; // (awake at once; the tabs themselves have no limit)
const browserShown = () => !browserPanel.classList.contains('hidden');
const currentPage = () => shownPage?.page ?? undefined;
const pageUrl = (w: Webview | undefined) => (w && ready.has(w) ? w.getURL() : w?.getAttribute('src') ?? '');

// The tabs and the pages visited are kept across launches (the tabs asleep until they are shown).
let visited: VisitedPage[] = [];
try {
  visited = list(JSON.parse(localStorage.getItem('browserHistory') ?? '[]')).map(rec).map((p) => ({ url: str(p.url), title: str(p.title), dir: str(p.dir), at: num(p.at), count: num(p.count) })).filter((p) => p.url);
  pageTabs = list(JSON.parse(localStorage.getItem('browserTabs') ?? '[]')).map(rec).filter((t) => str(t.url)).map((t, i) => ({ kind: 'page', n: i, dir: str(t.dir), url: str(t.url), title: str(t.title), page: null, usedAt: 0, notebook: t.notebook === true }));
} catch {}
let keepTimer: ReturnType<typeof setTimeout> | undefined;
function keepPages() {
  clearTimeout(keepTimer);
  keepTimer = setTimeout(() => {
    try {
      localStorage.setItem('browserHistory', JSON.stringify(visited));
      localStorage.setItem('browserTabs', JSON.stringify(pageTabs.filter((t) => !t.agent && /^https?:/.test(t.url)).map(({ dir, url, title, notebook }) => ({ dir, url, title, notebook }))));
    } catch {}
  }, 300);
}
const isBlank = (t: PageTab) => !t.url || t.url === 'about:blank';
const isRunning = (key: string) => Boolean(everyConversation.find((c) => c.id === key)?.running);
/** The conversation whose harness is at work in a tab, if any. */
const busyIn = (t: PageTab) => [...drivers].map(([key, x]) => (x === t ? askerOf(key) : '')).find((key) => key && isRunning(key));
/** The conversation behind a key of the main process: a notebook's page has its own (see notebookKey in src/browser.ts). */
const askerOf = (key: string) => (key.startsWith('notebook:') ? key.split(':').slice(2).join(':') : key);

function newPageTab(dir: string, { url = '', beside }: { url?: string; beside?: Tab } = {}): PageTab {
  const tab: PageTab = { kind: 'page', n: beside ? placeAfter(beside.n) : placeAfter(), dir, url, title: '', page: null, usedAt: Date.now(), notebook: isNotebookSite(url) };
  pageTabs.push(tab);
  return tab;
}

/** The page of a tab, made if it sleeps (the main process is told its id, for the harness that drives it). */
function wake(tab: PageTab): Webview {
  tab.usedAt = Date.now();
  if (tab.page) return tab.page;
  const page = document.createElement('webview') as Webview;
  page.setAttribute('partition', tab.notebook ? 'persist:notebooks' : 'persist:browser'); // (the harnesses have no access to the first)
  page.setAttribute('plugins', ''); // (Chromium's PDF viewer)
  page.setAttribute('allowpopups', ''); // (asked of the main process, which denies the window: the page opens in a tab)
  page.setAttribute('src', tab.url || 'about:blank');
  page.addEventListener('dom-ready', () => {
    const first = !ready.has(page);
    ready.add(page);
    if (first) for (const [key, t] of drivers) if (t === tab) void window.api.browserAttach(key, page.getWebContentsId());
    if (page === currentPage()) renderBrowserHead();
  });
  page.addEventListener('did-start-loading', () => failures.delete(page)); // (before the panel is drawn again)
  page.addEventListener('did-fail-load', (e) => {
    const f = rec(e);
    if (f.isMainFrame !== true || num(f.errorCode) === -3) return; // (-3: cut short by another load)
    failures.set(page, { url: str(f.validatedURL), code: num(f.errorCode), name: str(f.errorDescription) });
    tab.url = str(f.validatedURL);
    tab.title = '';
    renderTabs();
    if (page === currentPage()) renderBrowserHead();
  });
  const moved = (e: Event) => {
    const url = str(rec(e).url);
    if (rec(e).isMainFrame === false || !url) return;
    if (url !== tab.url) tab.title = '';
    tab.url = url;
    if (/^https?:/.test(url) && !failures.has(page)) visited = noteVisit(visited, { url, title: tab.title, dir: tab.dir, at: Date.now() });
    keepPages();
    renderTabs();
  };
  page.addEventListener('did-navigate', moved);
  page.addEventListener('did-navigate-in-page', moved);
  page.addEventListener('page-title-updated', (e) => {
    if (isBlank(tab) || failures.has(page)) return;
    tab.title = str(rec(e).title);
    const visit = visited.find((v) => v.url === tab.url && v.dir === tab.dir);
    if (visit) visit.title = tab.title;
    keepPages();
    renderTabs();
  });
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) {
    page.addEventListener(ev, () => { if (page === currentPage()) renderBrowserHead(); });
  }
  page.addEventListener('ipc-message', (e) => onPageMessage(page, e));
  page.addEventListener('focus', () => { findZone = 'browser'; hideAddressMenu(); }); // (a click in the page is not seen here)
  page.addEventListener('found-in-page', (e) => onFoundInPage(page, e));
  page.addEventListener('did-navigate', () => { if (page === findPage) closeFind(); }); // (another page: its matches are gone)
  browserBody.appendChild(page);
  tab.page = page;
  // (too many awake: the least used sleeps, never the one shown nor one a harness is at work in)
  const idle = pageTabs.filter((t) => t.page && t !== tab && t !== shownPage && !busyIn(t)).sort((a, b) => a.usedAt - b.usedAt);
  for (let n = pageTabs.filter((t) => t.page).length; n > MAX_PAGES && idle.length; n--) sleepPage(idle.shift()!);
  return page;
}
function sleepPage(tab: PageTab) {
  if (tab.page && tab.page === findPage) closeFind();
  tab.page?.remove();
  tab.page = null;
}

function renderBrowserHead() {
  const page = currentPage();
  const url = pageUrl(page) || shownPage?.url || '';
  const blank = !url || url === 'about:blank';
  if (document.activeElement !== browserUrlInput) browserUrlInput.value = blank ? '' : url;
  const live = Boolean(page && ready.has(page));
  $<HTMLButtonElement>('browserBack').disabled = !live || !page!.canGoBack();
  $<HTMLButtonElement>('browserForward').disabled = !live || !page!.canGoForward();
  const loading = live && page!.isLoading() && !blank;
  const reload = $<HTMLButtonElement>('browserReload');
  reload.textContent = loading ? '✕' : '↻';
  reload.dataset.tip = loading ? 'Arrêter' : 'Recharger';
  reload.disabled = blank;
  $<HTMLButtonElement>('browserExternal').disabled = !/^https?:/.test(url);
  $('browserProgress').classList.toggle('loading', loading);
  browserBody.classList.toggle('has-page', !blank);
  const failed = page && failures.get(page);
  const error = $('browserError');
  error.hidden = !failed;
  if (failed) {
    error.querySelector('.browser-error-title')!.textContent = failureText(failed.code);
    error.querySelector('.browser-error-detail')!.textContent = `${failed.url.replace(/\/$/, '')} · ${failed.name}`;
  }
  for (const t of pageTabs) t.page?.classList.toggle('current', t.page === page);
}

/** The folder whose tabs a new page joins: the project looked at. */
const panelDir = () => viewDir() || activeDir();

/** Opens the browser: at an address (its server's tab if one is open), else on the project's last page, or a new one. */
function openBrowser({ url }: { url?: string } = {}) {
  const dir = panelDir();
  const own = pageTabs.filter((t) => t.dir === dir);
  const last = lastPage.get(dir);
  if (!url) return showPage(last && own.includes(last) ? last : own[0] ?? newPageTab(dir), { typing: true });
  const same = own.find((t) => t.url.startsWith(`${new URL(url).origin}/`));
  if (!same) return openPage(url);
  const again = same === shownPage && browserShown();
  showPage(same);
  if (again || (same.page && failures.has(same.page))) loadInPage(wake(same), url);
}
/** An address in a tab of its own (the one shown, if it is blank). */
function openPage(url: string, { dir = panelDir(), beside, behind = false }: { dir?: string; beside?: Tab; behind?: boolean } = {}) {
  const empty = !beside && shownPage?.dir === dir && isBlank(shownPage) ? shownPage : null;
  const id = isNotebookSite(url) ? notebookId(url) : null;
  const open = id && notebookTab(id, dir);
  if (open) return showPage(open);
  const blank = isNotebookSite(url) ? null : empty;
  const tab = blank ?? newPageTab(dir, { url, beside });
  if (blank) loadInPage(wake(blank), url);
  if (!behind) {
    showPage(tab);
    if (empty && empty !== tab) closeTab(empty); // (a notebook has another login: another tab takes its place)
    return;
  }
  wake(tab);
  keepPages();
  renderTabs();
}

/** The tab of a notebook in a project. */
const notebookTab = (id: string, dir: string) => pageTabs.find((t) => t.notebook && t.dir === dir && notebookId(t.url) === id);
/** A notebook of the knowledge base, by the name an agent gave it, in the side panel. */
function openNotebook(name?: string) {
  try { openPage(notebookUrl(findNotebook(settings.config.notebooks, name).id), { dir: activeDir() }); } catch {} // (taken out of the knowledge base since)
}

/** The panel on a page's tab. `typing`: a blank one, asked for by the user, puts the cursor in the address bar. */
function showPage(tab: PageTab, { typing = false } = {}) {
  if (shownFile() && !leaveEditor(null)) return; // (a file being edited stays: the user said so)
  if (shownTab()) swapPanel();
  closeViewer();
  closeAgentPanel();
  if (liveBubble) closeLivePanel();
  if (findPage && findPage !== tab.page) closeFind();
  if (quoteFromPage) hideQuoteBtn();
  hideAddressMenu();
  if (tab !== shownPage) browserUrlInput.blur(); // (what was typed there was for the other tab)
  shownPage = tab;
  lastPage.set(tab.dir, tab);
  wake(tab);
  clearTimeout(parkTimer);
  browserPanel.classList.remove('parked', 'hidden');
  renderBrowserHead();
  renderTabs();
  if (typing && isBlank(tab)) setTimeout(() => { if (shownPage === tab && browserShown()) browserUrlInput.focus(); }, 60);
}

/** From a tab to one of the other kind, the panel stays in place: no slide of one out and the other in. */
function swapPanel() {
  layout.classList.add('swapping');
  requestAnimationFrame(() => requestAnimationFrame(() => layout.classList.remove('swapping')));
}

/** `now`: another panel takes its place at once. */
function closeBrowser({ now = false } = {}) {
  if (!browserShown()) return;
  if (quoteFromPage) hideQuoteBtn();
  if (findPage) closeFind();
  hideAddressMenu();
  browserPanel.classList.add('hidden');
  currentPage()?.blur(); // (else the keys still go to the page, out of sight)
  clearTimeout(parkTimer);
  if (now) browserPanel.classList.add('parked');
  else parkTimer = setTimeout(() => browserPanel.classList.add('parked'), 300); // (after it faded out)
  renderBrowserHead();
}

/** A conversation's harness drives this tab from now on (and no other conversation's does). */
function drive(key: string, tab: PageTab) {
  for (const [k, t] of drivers) if (t === tab && k !== key) drivers.delete(k);
  drivers.set(key, tab);
  const page = wake(tab);
  if (ready.has(page)) void window.api.browserAttach(key, page.getWebContentsId());
}
/** A message sent with a page of the project in view: that page is the one the harness is asked about. */
function driveShownTab() {
  const key = sessionOf(pane);
  if (!key || !shownPage || shownPage.notebook || !browserShown() || shownPage.dir !== activeDir()) return;
  const other = busyIn(shownPage);
  if (!other || other === key) drive(key, shownPage);
}

function loadInPage(page: Webview, input: string) {
  const url = browserUrl(input);
  if (ready.has(page)) void page.loadURL(url).catch(() => {}); // (a failed load says so in the panel: did-fail-load)
  else page.setAttribute('src', url);
}

$<HTMLButtonElement>('browserBack').onclick = () => currentPage()?.goBack();
$<HTMLButtonElement>('browserForward').onclick = () => currentPage()?.goForward();
$<HTMLButtonElement>('browserReload').onclick = () => {
  const page = currentPage();
  if (!page || !ready.has(page)) return;
  if (page.isLoading()) page.stop();
  else page.reload();
};
$<HTMLButtonElement>('browserRetry').onclick = () => {
  const page = currentPage();
  const failed = page && failures.get(page);
  if (page && failed) loadInPage(page, failed.url);
};
$<HTMLButtonElement>('browserExternal').onclick = () => void window.api.browserExternal(pageUrl(currentPage()));
// Another side panel opening: the browser makes room for it (one side panel at a time).
const browserMakesRoom = new MutationObserver(() => {
  if (!browserShown() || !['viewer', 'agentPanel', 'diffPanel', 'livePanel'].some((id) => !$(id).classList.contains('hidden'))) return;
  swapPanel();
  closeBrowser({ now: true });
});
for (const id of ['viewer', 'agentPanel', 'diffPanel', 'livePanel']) browserMakesRoom.observe($(id), { attributes: true, attributeFilter: ['class'] });

// A harness needs a page (made here, parked if the panel is closed): the tab it drives, else the project's last one
// if no other conversation drives it, else a new one.
window.api.onBrowserEnsure((key) => {
  const asker = askerOf(key);
  const shown = shownPanes().find((p) => sessionOf(p) === asker);
  const dir = shown ? inPane(shown, activeDir) : everyConversation.find((c) => c.id === asker)?.workspace ?? panelDir();
  if (asker !== key) { // (a notebook of the knowledge base: its tab in this project)
    const id = key.split(':')[1];
    drive(key, notebookTab(id, dir) ?? newPageTab(dir, { url: notebookUrl(id) }));
    return renderTabs();
  }
  const own = drivers.get(key);
  const last = lastPage.get(dir);
  const free = last && !last.notebook && pageTabs.includes(last) && ![...drivers].some(([k, t]) => t === last && k !== key);
  let tab = own && pageTabs.includes(own) ? own : free ? last : undefined;
  if (!tab) {
    tab = newPageTab(dir);
    tab.agent = true;
  }
  drive(key, tab);
  renderTabs();
});
window.api.onBrowserUsed(({ key }) => {
  const tab = drivers.get(key);
  if (!tab) return;
  if (browserShown() && shownPage === tab) return renderBrowserHead();
  // (its conversation in view, and no other panel open: the user sees it work)
  // (a notebook as the conversation's model answers in the chat: its page opens on request only)
  const inView = shownPanes().some((p) => sessionOf(p) === askerOf(key) && !(key !== askerOf(key) && inPane(p, usesNotebook)));
  const panelOpen = browserShown() || ['viewer', 'agentPanel', 'diffPanel', 'livePanel'].some((id) => !$(id).classList.contains('hidden'));
  if (inView && !panelOpen) showPage(tab);
});
// A page opens another (target="_blank", ⌘ click): a tab beside its own.
window.api.onBrowserOpen(({ id, url, behind }) => {
  const from = pageTabs.find((t) => t.page && ready.has(t.page) && t.page.getWebContentsId() === id);
  if (from) return openPage(url, { dir: from.dir, beside: from, behind: behind || from !== shownPage || !browserShown() });
  const file = shownFile(); // (a link of the PDF in view)
  if (file?.pdf && isPage(file.pdf.page, id)) openPage(url, { dir: file.dir, beside: file, behind });
});

// ⌘F typed in a page: the window does not see its keys, the app passes it on.
window.api.onBrowserFind((id) => {
  if (browserShown() && isPage(currentPage(), id)) findZone = 'browser';
  else if (isPage(shownPdf(), id)) findZone = 'viewer';
  else return;
  openFind();
});

// A selection in a page: the "Citer" button under it; the passage goes to the input of its project's conversation, its page first.
function onPageMessage(page: Webview, e: Event) {
  const { channel, args } = rec(e);
  if (channel !== 'selection') return;
  const sel = rec(list(args)[0]);
  const text = str(sel.text).trim();
  if (!text || page !== currentPage() || !browserShown()) return void (quoteFromPage && hideQuoteBtn());
  const box = page.getBoundingClientRect();
  const title = str(sel.title).replace(/[[\]]/g, '').trim() || str(sel.url);
  showQuoteAt(box.left + num(sel.right), box.top + num(sel.bottom), { text, from: `[${title}](${str(sel.url)})`, key: sessionOf(paneOfDir(shownPage?.dir ?? '') ?? focused) });
}

/** Draws the panel: the content being written, or the file with the block found and the new text. */
function renderLivePanel(first = false) {
  const b = liveBubble;
  const a = b?.live;
  if (!a) return;
  const body = $('livePanelBody');
  const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  $('livePanelTool').textContent = a.tool === 'write' ? 'Écriture' : 'Modification';
  $('livePanelPath').textContent = a.path || '…';
  $('livePanelInfo').textContent = b.ended ? 'terminé' : 'en cours';
  const row = (n: string | number, text: string, cls = '') => `<div class="ln ${cls}"><span class="no">${n}</span><span class="tx">${esc(text) || ' '}</span></div>`;
  let html;
  if (a.tool === 'write') {
    html = (a.content || '').split('\n').map((l, i) => row(i + 1, l)).join('');
  } else {
    const pairs = partialEditPairs(a.body);
    const file = b.liveFile?.text;
    if (file == null) {
      html = `<div class="center">${b.liveFile ? 'Fichier illisible ou introuvable.' : 'Lecture du fichier…'}</div>`;
    } else {
      const lines = file.split('\n');
      const marks = new Map<number, { p: (typeof pairs)[number]; loc: (typeof b.located)[number] }>(); // last line of a block -> its pair
      pairs.forEach((p, k) => { const loc = b.located[k]; if (loc) marks.set(loc.endLine, { p, loc }); });
      const inBlock = (n: number) => pairs.some((_, k) => b.located[k] && n >= b.located[k].startLine && n <= b.located[k].endLine);
      html = lines.map((l, i) => {
        const n = i + 1;
        let out = row(n, l, inBlock(n) ? 'old-block' : '');
        const m = marks.get(n);
        if (m && m.p.newOpen) out += `<div class="new-block">${m.p.new.replace(/^\n/, '').replace(/\n$/, '').split('\n').map((x: string) => row('+', x, 'new')).join('')}</div>`;
        return out;
      }).join('');
      // A block still being written or not found yet: shown under the file.
      const waiting = pairs.filter((p, k) => !b.located[k]);
      if (waiting.length) html += `<div class="seeking"><div class="muted">${b.ended ? 'Bloc non trouvé' : 'Bloc à remplacer, recherché dans le fichier'} :</div>${waiting.map((p) => `<pre>${esc(p.old)}</pre>`).join('')}</div>`;
    }
  }
  body.innerHTML = `<div class="live-code">${html}</div>`;
  const firstBlock = body.querySelector<HTMLElement>('.old-block');
  if (first && firstBlock) firstBlock.scrollIntoView({ block: 'center' });
  else if (a.tool === 'write' ? (first || atEnd) : false) body.scrollTop = body.scrollHeight;
  else if (firstBlock && !body.dataset.scrolled) { firstBlock.scrollIntoView({ block: 'center' }); body.dataset.scrolled = '1'; }
}

function onEvent(ev: SessionEvent) {
  // A sub-agent's events are drawn in its view (shown in the side panel), with the same rendering;
  // its card in the conversation shows its latest activity.
  if (ev.agentId) {
    const card = cards.get(ev.agentId);
    const log = agentViews.get(ev.agentId)?.querySelector<HTMLElement>('.sub-log');
    if (!card || !log || ev.type === 'final' || ev.type === 'plan' || ev.type === 'memory') return; // (a sub-agent's own plan/memory are not shown)
    if (ev.type === 'context') {
      // Its own context: on its card, and in the panel when it is the one shown.
      agentContext.set(ev.agentId, ev);
      renderGauge(ev, card.querySelector<HTMLElement>('.sub-gauge')!, { sub: true });
      if (shownAgent() === ev.agentId) renderGauge(ev, $('agentPanelGauge'), { sub: true });
      return;
    }
    if (ev.type === 'delta') {
      card.dataset.tokens = String(Number(card.dataset.tokens || 0) + 1);
      card.querySelector<HTMLElement>('.sub-tokens')!.textContent = `${card.dataset.tokens} tokens`;
    }
    if (ev.type === 'action_start') card.querySelector<HTMLElement>('.sub-line')!.textContent = `${TOOL_LABEL[ev.tool] || ev.tool} · ${summarize(ev.tool, ev.args)}`;
    const saved = target;
    target = log;
    try {
      onEvent({ ...ev, agentId: undefined });
      markWaiting();
    } finally {
      target = saved;
    }
    return;
  }
  // (warnings held for an action that did not come: where they are)
  if (heldNotes.length && ['assistant_start', 'error', 'turn_end', 'user_message'].includes(ev.type)) addHeldNotes();
  switch (ev.type) {
    case 'assistant_start': {
      const el = div('msg assistant');
      const bubble = div('bubble cursor');
      el.appendChild(bubble);
      add(el);
      const b = { el, bubble, raw: '', thinking: '', thinkingEl: null, located: [] };
      bubbles.set(ev.id, b);
      bubble.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest<HTMLElement>('.live-action')) openLivePanel(b); });
      break;
    }
    case 'edit_located': {
      // The <old> block of the edit being written was found: its lines, to show it.
      const b = bubbles.get(ev.id);
      if (!b) break;
      b.located[ev.pair] = ev;
      if (liveBubble === b) renderLivePanel();
      scheduleDraw(b);
      break;
    }
    case 'delta': {
      // Bubble missing: the window was reloaded during this generation.
      if (!bubbles.has(ev.id)) onEvent({ type: 'assistant_start', id: ev.id });
      const b = bubbles.get(ev.id)!;
      if (promptProgress?.id === ev.id) promptProgress = null; // first token: reading is over
      // Live counter (one streamed piece ≈ one token): makes a long generation visible.
      b.pieces = (b.pieces || 0) + 1;
      b.firstAt ??= performance.now();
      liveGen = b;
      if (ev.kind === 'tool') {
        // Native tool call being generated: parsed at the end, show that something is coming.
        b.toolName = ev.name || b.toolName;
        b.toolPending = true;
        scheduleDraw(b);
        break;
      }
      if (ev.kind === 'thinking') {
        b.thinking += ev.text;
        if (!ev.summary) b.thinkPieces = (b.thinkPieces || 0) + 1; // (a summary's pieces say nothing of the tokens spent)
        b.thinkingEl ??= thinkingStep(b);
      } else {
        b.raw += ev.text;
      }
      scheduleDraw(b);
      break;
    }
    case 'assistant_end': {
      const b = bubbles.get(ev.id);
      if (!b) break;
      if (liveGen === b) liveGen = null;
      b.ended = true;
      dirty.delete(b);
      if (liveBubble === b) renderLivePanel();
      b.bubble.classList.remove('cursor');
      const thinking = (b.thinking + (ev.thinking && !b.thinking ? ev.thinking : '')).trim();
      if (thinking) {
        // (a reasoning that ends at once was never drawn; written in the answer: as kept)
        b.thinkingEl ??= thinkingStep(b);
        setThinking(b.thinkingEl, b.thinkPieces ? `${b.thinkPieces} tokens` : '', thinking);
        b.thinkingEl.classList.replace('running', 'ok');
      } else b.thinkingEl?.remove();
      if (ev.text) {
        answerText.set(b.el, ev.text);
        b.bubble.innerHTML = markdown(ev.text);
        showImages(b.bubble);
        fadeInText(b); // (its last piece goes on fading)
      } else b.el.remove(); // (its reasoning, if any, is a step before it)
      break;
    }
    case 'action_start': {
      if (ev.tool === 'agent') {
        // Sub-agent card: compact (its latest activity, then the start of its report); a click shows
        // its whole work in the side panel (its task, a live log, its report).
        const card = div('card step subagent running');
        card.innerHTML = `<span class="step-icon">${stepIconSvg('agent')}</span><div class="card-head"><span class="tool">Sous-agent</span><span class="summary"></span><span class="tag sub-tokens"></span><span class="gauge sub-gauge hidden"><span class="gauge-bar"><span class="gauge-fill"></span><span class="gauge-mark"></span></span></span><span class="sub-open">›</span></div><div class="sub-line">démarre…</div>`;
        card.querySelector<HTMLElement>('.summary')!.textContent = ev.args?.title || 'sous-agent';
        card.title = 'Voir son travail dans le panneau de droite';
        const view = div('agent-view');
        view.innerHTML = '<details class="sub-task"><summary>Tâche</summary><pre></pre></details><div class="sub-log"></div><div class="sub-report"></div>';
        view.querySelector<HTMLElement>('.sub-task pre')!.textContent = ev.args?.task || '';
        agentViews.set(ev.id, view);
        watchRuns(view.querySelector<HTMLElement>('.sub-log')!, () => card.classList.contains('running'));
        card.onclick = () => openAgentPanel(ev.id);
        onWheelClick(card, () => openAgentPanel(ev.id, { beside: true }));
        card.dataset.tool = 'agent';
        addResumeButton(card, ev);
        cards.set(ev.id, card);
        if (!target && planBlock?.tasks.some((t) => planTitle(t) === ev.args?.title)) { // (shown by its task)
          planBlock.agents.set(ev.args?.title ?? '', ev.id);
          renderPlan(planBlock.tasks);
        } else add(card);
        break;
      }
      const card = div('card step running');
      card.innerHTML = `<span class="step-icon">${stepIconSvg(ev.tool, ev.args?.path)}</span><div class="card-head"><span class="tool">${esc(TOOL_LABEL[ev.tool] || ev.tool)}</span><span class="summary"></span>${ev.auto ? '<span class="tag">vérification auto</span>' : ''}</div><div class="card-body"><pre class="out"></pre></div>`;
      const summaryEl = card.querySelector<HTMLElement>('.summary')!;
      summaryEl.textContent = summarize(ev.tool, ev.args);
      if (['read', 'write', 'edit'].includes(ev.tool) && ev.args?.path && !/^@turn\//.test(ev.args.path.trim())) { // (@turn/n: a step of the main agent, not a file)
        summaryEl.classList.add('link');
        summaryEl.title = 'Ouvrir dans le visualiseur';
        summaryEl.onclick = (e) => { e.stopPropagation(); openFile(String(ev.args?.path).trim()); };
      }
      if (ev.tool === 'notebook') {
        summaryEl.classList.add('link');
        summaryEl.title = 'Voir le notebook dans le panneau latéral';
        summaryEl.onclick = (e) => { e.stopPropagation(); openNotebook(ev.args?.name); };
      }
      // (selecting text in the head, e.g. a long command, does not close the card)
      card.querySelector<HTMLElement>('.card-head')!.onclick = () => !getSelection()?.toString() && card.classList.toggle('open');
      if (ev.tool === 'run' || ev.tool === 'ask') {
        card.classList.add('open');
        summaryEl.title = ev.args?.command || '';
      }
      card.dataset.tool = ev.tool;
      card.dataset.path = ev.args?.path || '';
      if (ev.tool === 'ask') card.dataset.body = ev.args?.body || '';
      addResumeButton(card, ev);
      cards.set(ev.id, card);
      if (ev.tool === 'plan' && !target) startPlanBlock(card);
      else add(card);
      addHeldNotes();
      break;
    }
    case 'action_output': {
      const card = cards.get(ev.id);
      if (!card) break;
      const pre = card.querySelector<HTMLElement>('.out')!;
      pre.textContent += ev.text;
      if (pre.textContent.length > 60000) pre.textContent = pre.textContent.slice(-50000);
      pre.scrollTop = pre.scrollHeight;
      scrollDown();
      break;
    }
    case 'action_end': {
      const card = cards.get(ev.id);
      if (!card) break;
      card.classList.remove('running');
      card.classList.add(ev.ok ? 'ok' : 'fail');
      card.querySelector<HTMLElement>('.approval, .ask-wait')?.remove();
      closeQuestionnaire(ev.id);
      if (card.dataset.tool === 'ask' && ev.meta?.answers) askAnswers.set(ev.id, cleanAnswers(parseQuestions(card.dataset.body), ev.meta.answers));
      if (card.dataset.tool === 'agent') {
        // The report in its view; its first line on the card; the figures.
        const view = agentViews.get(ev.id);
        // (the report is usually its last message, already in the log: not shown twice)
        const last = view && [...view.querySelectorAll<HTMLElement>('.sub-log > .msg.assistant .bubble')].pop()?.textContent.trim();
        if (view && (ev.output || '').trim() && last !== (ev.output || '').trim()) showImages(Object.assign(view.querySelector<HTMLElement>('.sub-report')!, { innerHTML: markdown(ev.output || '') }));
        card.querySelector<HTMLElement>('.sub-line')!.textContent = (ev.output || '').replace(/\s+/g, ' ').trim().slice(0, 160) || (ev.ok ? 'terminé' : 'échec');
        const m = ev.meta || {};
        const parts = [m.ms ? fmtDuration(num(m.ms)) : '', m.steps ? `${m.steps} étapes` : ''].filter(Boolean);
        if (parts.length) card.querySelector<HTMLElement>('.sub-tokens')!.textContent = parts.join(' · ');
        if (isStats(m.context)) {
          agentContext.set(ev.id, m.context);
          renderGauge(m.context, card.querySelector<HTMLElement>('.sub-gauge')!, { sub: true });
        }
        if (view) groupRuns(view.querySelector<HTMLElement>('.sub-log')!, false);
        if (shownAgent() === ev.id) renderAgentPanelHead();
        break;
      }
      const body = card.querySelector<HTMLElement>('.card-body')!;
      if (ev.diff) {
        body.innerHTML = renderDiff(ev.diff) + (ev.ok ? '' : `<pre class="out">${esc(ev.output)}</pre>`);
        const added = (ev.diff.match(/^\+(?!\+\+)/gm) || []).length;
        const removed = (ev.diff.match(/^-(?!--)/gm) || []).length;
        card.querySelector<HTMLElement>('.card-head')!.insertAdjacentHTML('beforeend', `<span class="tag">+${added} −${removed}</span>`);
      } else if (card.dataset.tool === 'notebook' && ev.ok) {
        body.innerHTML = `<div class="notebook-answer">${markdown(ev.output || '')}</div>`;
      } else {
        body.innerHTML = `<pre class="out">${esc(ev.output)}</pre>`;
      }
      if (ev.meta?.tor) card.querySelector<HTMLElement>('.card-head')!.insertAdjacentHTML('beforeend', '<span class="tag" title="Requête passée par Tor">🧅 Tor</span>');
      if (ev.meta?.exit !== undefined) {
        card.querySelector<HTMLElement>('.card-head')!.insertAdjacentHTML('beforeend', `<span class="tag">exit ${ev.meta.exit}</span>`);
      }
      if (card.dataset.tool === 'run' && ev.ok) card.classList.remove('open');
      if (!replaying && ['write', 'edit', 'run'].includes(card.dataset.tool ?? '')) {
        onFilesChanged(str(ev.meta?.path) || (card.dataset.tool !== 'run' ? card.dataset.path : undefined));
      }
      if (!ev.ok) card.classList.add('open');
      scrollDown();
      break;
    }
    case 'notice':
      if (ev.about === 'next') heldNotes.push(ev.text); // (under the action that comes next)
      else add(noteRow(ev.text));
      break;
    case 'plan':
      renderPlan(ev.tasks);
      break;
    case 'memory':
      renderMemory(ev.notes);
      break;
    case 'step': {
      if (ev.phase === 'before') {
        // The step asked first, shown under the user message.
        const msg = [...(target || transcript).querySelectorAll<HTMLElement>('.msg.user')].pop();
        if (msg) msg.appendChild(div('fetched', `⤷ étape avant de répondre : ${esc(ev.text)}`));
      } else add(noteRow(`Étape avant de conclure : ${ev.text}`));
      break;
    }
    case 'triage_start': {
      if (replaying) break;
      add(stepRow('triage pending running', 'triage', ev.update ? 'Mise à jour du bilan…' : 'Bilan avant d’agir…'));
      break;
    }
    case 'triage': {
      // The assessment before acting, under the user message (its updates after outside
      // results, where they were made): what the model knows, doubts and does not know,
      // and the route the app chose.
      const pendingTriage = pendingStep('triage');
      if (ev.failed) {
        const f = placeStep(pendingTriage, stepRow('triage fail', 'triage', ev.update ? 'Mise à jour du bilan illisible' : 'Bilan illisible'));
        f.querySelector<HTMLElement>('.summary')!.textContent = ev.update ? 'le bilan précédent reste en vigueur' : 'l’agent devra vérifier au moins une source avant de répondre';
        break;
      }
      const routes: Record<string, string> = { direct: 'agir directement', check: 'vérifier d’abord', investigate: 'lire plusieurs sources' };
      const route = routes[ev.route ?? ''];
      const count = (n: number, one: string, many: string) => (n ? `${n} ${n > 1 ? many : one}` : '');
      const parts = [count(ev.known?.length ?? 0, 'acquis', 'acquis'), count(ev.doubts?.length ?? 0, 'doute', 'doutes'), count(ev.unknowns?.length ?? 0, 'inconnue', 'inconnues')].filter(Boolean);
      const list = (title: string, items: (string | TriageItem)[] = []) => (items.length ? `<div class="triage-sec"><b>${title}</b><ul>${items.map((x) => `<li>${esc(typeof x === 'string' ? x : x.point)}${typeof x !== 'string' && x.why ? ` <span class="muted">— ${esc(x.why)}</span>` : ''}</li>`).join('')}</ul></div>` : '');
      if (ev.questions?.length) parts.push(count(ev.questions.length, 'question', 'questions'));
      const d = stepRow(`triage ok route-${ev.route}`, 'triage', ev.update ? 'Bilan mis à jour' : 'Bilan', `<div class="triage-body">${list('Sait', ev.known)}${list('Doute', ev.doubts)}${list('Ignore', ev.unknowns)}${list('À demander', ev.questions)}</div>`);
      d.querySelector<HTMLElement>('.summary')!.textContent = `${parts.length ? `${parts.join(', ')} ` : ''}→ ${route}`;
      placeStep(pendingTriage, d);
      break;
    }
    case 'fetching':
      if (!replaying) $('status').textContent = `Lecture de ${ev.urls.length > 1 ? 'des liens' : 'la page'} du message…`;
      break;
    case 'fetched': {
      // Links of the user message, read by the app before the model answers.
      const msg = [...(target || transcript).querySelectorAll<HTMLElement>('.msg.user')].pop();
      if (!msg) break;
      const d = div('fetched');
      const host = (u: string) => { try { const x = new URL(u); return `${x.hostname}${x.pathname === '/' ? '' : x.pathname}`.slice(0, 70); } catch { return u; } };
      d.textContent = ev.pages.map((p) => (p.ok
        ? `🌐 page lue pour l’agent : ${host(p.url)} (${fmtNum(p.chars ?? 0)} caractères)`
        : `⚠ page non lue : ${host(p.url)} (${p.error})`)).join('\n');
      msg.appendChild(d);
      break;
    }
    case 'noted': {
      // Lasting instructions of the user message, noted in the memory by the app.
      const msg = [...(target || transcript).querySelectorAll<HTMLElement>('.msg.user')].pop();
      if (!msg) break;
      const d = div('noted');
      d.textContent = `🧠 Noté dans la mémoire : ${ev.notes.map((n) => `« ${n} »`).join(', ')}`;
      d.title = 'Gardé pour toute la conversation (malgré le compactage). Retirable via 🧠 sous la zone de saisie.';
      msg.appendChild(d);
      break;
    }
    case 'hint': {
      // What the app told the agent with the message: files changed without it, the file looked at.
      const msg = [...(target || transcript).querySelectorAll<HTMLElement>('.msg.user')].pop();
      if (!msg) break;
      const d = div('noted');
      d.textContent = `${ev.kind === 'changes' ? '✎' : '👁'} ${ev.text}`;
      msg.appendChild(d);
      break;
    }
    case 'skill': {
      // The skills added to the last user message.
      const msg = [...(target || transcript).querySelectorAll<HTMLElement>('.msg.user')].pop();
      if (!msg) break;
      // (the ones attached are already its pills)
      const pilled = new Set([...msg.querySelectorAll<HTMLElement>('.attached-pill.skill')].map((x) => x.dataset.skill));
      const added = ev.skills.filter((s) => !pilled.has(s.name));
      if (!added.length) break;
      const d = div('skills-used');
      for (const s of added) {
        const name = document.createElement(s.source ? 'a' : 'span');
        name.textContent = s.name;
        if (s.source) {
          (name as HTMLAnchorElement).href = s.source;
          name.onclick = (e) => { e.preventDefault(); window.open(s.source); }; // (in the browser: the window stays on the app)
        }
        name.title = [s.description, s.author ? `par ${s.author}` : '', s.auto ? 'Ajouté automatiquement' : ''].filter(Boolean).join('\n');
        d.append(name, ' ');
      }
      d.prepend(added.length > 1 ? 'Skills : ' : 'Skill : ');
      msg.appendChild(d);
      scrollDown();
      break;
    }
    case 'recalled': {
      // Passages of the older history attached to the last user message.
      const msg = [...(target || transcript).querySelectorAll<HTMLElement>('.msg.user')].pop();
      if (!msg) break;
      const d = document.createElement('details');
      d.className = 'recalled';
      d.innerHTML = `<summary>↩ ${ev.passages.length} passage${ev.passages.length > 1 ? 's' : ''} ancien${ev.passages.length > 1 ? 's' : ''} joint${ev.passages.length > 1 ? 's' : ''} pour l’agent</summary>`;
      for (const p of ev.passages) {
        const q = document.createElement('blockquote');
        q.textContent = `${p.role === 'assistant' ? 'Agent' : 'Vous'} (message ${p.n}) : ${p.excerpt}`;
        d.appendChild(q);
      }
      msg.appendChild(d);
      break;
    }
    case 'context':
      if (!replaying) renderGauge(ev);
      break;
    case 'model_status':
      if (!replaying) modelStatus = ev.text;
      break;
    case 'prompt_progress':
      if (!replaying) onPromptProgress(ev);
      break;
    case 'keep_start':
      if (replaying) break;
      (target ?? transcript).querySelector<HTMLElement>('.compaction.pending')?.remove();
      add(stepRow('compaction pending running', 'compaction', 'Avant le compactage : ce qui mérite d’être retenu…'));
      break;
    case 'kept': {
      const pendingKeep = pendingStep('compaction');
      if (ev.memory.length || ev.project.length || ev.update) placeStep(pendingKeep, keptCard(ev));
      // (nothing kept: said all the same, so the review is not taken for one that did not run)
      else placeStep(pendingKeep, noteRow(ev.failed ? `Bilan avant le compactage impossible : ${ev.failed}.` : `Avant le compactage : rien de nouveau à retenir${ev.dropped ? ` (${ev.dropped} proposition${ev.dropped > 1 ? 's' : ''} écartée${ev.dropped > 1 ? 's' : ''} : déjà en mémoire ou trop vague${ev.dropped > 1 ? 's' : ''})` : ''}.`));
      break;
    }
    case 'compaction_start':
      (target ?? transcript).querySelector<HTMLElement>('.compaction.pending')?.remove();
      add(stepRow('compaction pending running', 'compaction', 'Compactage du contexte : résumé des anciens messages…'));
      break;
    case 'compaction': {
      if (promptProgress?.id === 'compaction') promptProgress = null;
      const pendingCompaction = pendingStep('compaction');
      const d = stepRow('compaction ok', 'compaction', 'Contexte compacté', `${ev.fallback ? `<p class="compaction-why">Le modèle n’a pas pu écrire le résumé (${esc(ev.failure || 'raison inconnue')}) : un résumé de secours a été construit à partir des demandes, du résumé précédent et des dernières notes de l’agent.</p>` : ''}<pre></pre>`);
      d.querySelector<HTMLElement>('.summary')!.textContent = `${fmtTokens(ev.before)} → ${fmtTokens(ev.after)} tokens (${ev.removed} messages résumés)${ev.fallback ? ' · résumé de secours' : ''}`;
      d.querySelector<HTMLElement>('pre')!.textContent = ev.summary;
      placeStep(pendingCompaction, d);
      break;
    }
    case 'error':
      add(div('error', esc(ev.message)));
      break;
    case 'user_message':
      addUserMessage(ev.text, ev.turnId);
      break;
    case 'turn_end':
      promptProgress = null;
      liveGen = null;
      if (ev.reason === 'error') {
        const row = div('retry-row');
        const retry = row.appendChild(document.createElement('button'));
        retry.type = 'button';
        retry.className = 'ghost';
        retry.textContent = '↻ Reprendre';
        retry.onclick = retryTurn;
        add(row);
      }
      if (!target) {
        if (replaying && ev.reason === 'done') raiseLateThinking();
        addAnswerActions();
      }
      // One timing line for the whole answer, not one per tool call.
      if (ev.stats) {
        const meta = div('gen-meta', esc(formatStats(ev.stats) + (ev.reason === 'stopped' ? ' · interrompu' : '')));
        meta.title = statsDetails(ev.stats);
        add(meta);
      }
      if (replaying) break;
      setRunning(false);
      refreshUsage();
      for (const b of bubbles.values()) b.bubble.classList.remove('cursor');
      if (pane === focused) input.focus();
      break;
  }
}

/** The Markdown of each answer drawn: what its copy and save buttons take. */
const answerText = new WeakMap<HTMLElement, string>();
/** Conversations saved when Antigravity's reasoning could come after its answer: put back before it. */
function raiseLateThinking() {
  const answer = [...transcript.querySelectorAll<HTMLElement>(':scope > .msg')].at(-1);
  if (!answer?.classList.contains('assistant')) return;
  for (let n = answer.nextElementSibling; n?.matches('.step.thinking'); n = answer.nextElementSibling) answer.before(n);
}
/** Under the turn's last answer: copy it, save it in a file. */
function addAnswerActions() {
  const t = transcript;
  const answers = [...t.querySelectorAll<HTMLElement>(':scope > .msg')];
  const last = answers.at(-1);
  const text = last?.classList.contains('assistant') ? answerText.get(last) : undefined;
  if (!last || !text || last.nextElementSibling?.classList.contains('answer-actions')) return;
  const row = div('answer-actions');
  const button = (glyph: MenuGlyph, label: string, run: (b: HTMLButtonElement) => void) => {
    const b = row.appendChild(document.createElement('button'));
    b.type = 'button';
    b.className = 'ghost icon';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = menuIconSvg(glyph);
    b.onclick = () => run(b);
  };
  button('copy', 'Copier la réponse', (b) => {
    void window.api.copyText(text).then(() => {
      b.innerHTML = menuIconSvg('check');
      b.title = 'Copiée';
      setTimeout(() => { b.innerHTML = menuIconSvg('copy'); b.title = 'Copier la réponse'; }, 1500);
    }, (err: unknown) => { $('status').textContent = `Copie impossible : ${String(err)}`; });
  });
  const title = lastConversations.find((x) => x.id === currentConversation())?.title || 'Réponse';
  button('save', 'Enregistrer la réponse dans un fichier…', () => {
    void window.api.saveText(text, title).then((file) => { if (file) $('status').textContent = `Réponse enregistrée : ${file}`; },
      (err: unknown) => { $('status').textContent = String(err); });
  });
  last.after(row);
}

// A quote of a message, pointed at: one button, put in it, copies its content.
const quoteCopy = document.createElement('button');
quoteCopy.type = 'button';
quoteCopy.className = 'ghost copy-quote';
let quoteCopied = 0; // (the timer of its check mark)
function resetQuoteCopy() {
  clearTimeout(quoteCopied);
  quoteCopy.innerHTML = menuIconSvg('copy');
  quoteCopy.title = 'Copier la citation';
  quoteCopy.setAttribute('aria-label', quoteCopy.title);
}
resetQuoteCopy();
document.addEventListener('mouseover', (e) => {
  let quote = e.target instanceof Element ? e.target.closest<HTMLElement>('.bubble blockquote') : null;
  for (let q = quote; q; q = q.parentElement?.closest<HTMLElement>('.bubble blockquote') ?? null) quote = q; // (a quote in a quote: the whole)
  if (quote === quoteCopy.parentElement) return;
  quoteCopy.remove();
  resetQuoteCopy();
  if (!quote) return;
  quote.classList.add('copyable');
  quote.append(quoteCopy);
});
quoteCopy.onclick = (e) => {
  e.stopPropagation();
  const quote = quoteCopy.parentElement;
  if (!quote) return;
  void window.api.copyText(quote.dataset.md ?? quote.textContent ?? '').then(() => {
    clearTimeout(quoteCopied);
    quoteCopy.innerHTML = menuIconSvg('check');
    quoteCopy.title = 'Copiée';
    quoteCopied = window.setTimeout(resetQuoteCopy, 1500);
  }, (err: unknown) => { $('status').textContent = `Copie impossible : ${String(err)}`; });
};

function onApproval(req: SessionApproval) {
  const card = cards.get(req.id);
  if (!card) return;
  if (req.questions) return showQuestionnaire(card, req.id, req.questions);
  // A sub-agent's command: its view is shown, or the question would go unseen.
  for (const [id, view] of agentViews) if (view.contains(card) && shownAgent() !== id) openAgentPanel(id, { beside: true });
  card.classList.add('open');
  setTimeout(markWaiting);
  const bar = div('approval');
  bar.innerHTML = '<span></span><button class="no">Refuser</button><button class="always">Toujours autoriser</button><button class="yes">Exécuter</button>';
  if (req.claude) bar.querySelector<HTMLElement>('.always')!.remove(); // (its own rules are the mode's)
  bar.querySelector<HTMLElement>('span')!.textContent = req.claude ? 'Autoriser cette action ?' : req.agentTitle ? `Sous-agent « ${req.agentTitle} » : exécuter cette commande ?` : 'Exécuter cette commande ?';
  bar.querySelector<HTMLElement>('.yes')!.onclick = () => { bar.remove(); window.api.approve(req.id, true, false); };
  // Refusing asks why (optional): the model is told, and can change its approach.
  bar.querySelector<HTMLElement>('.no')!.onclick = () => {
    const why = div('approval refuse');
    why.innerHTML = '<input type="text" placeholder="Pourquoi ? (facultatif, transmis au modèle)"><button class="back">Annuler</button><button class="no">Refuser</button>';
    const input = why.querySelector<HTMLInputElement>('input')!;
    const refuse = () => { why.remove(); window.api.approve(req.id, false, false, input.value.trim()); };
    why.querySelector<HTMLElement>('.no')!.onclick = refuse;
    why.querySelector<HTMLElement>('.back')!.onclick = () => { why.replaceWith(bar); bar.querySelector<HTMLElement>('.no')!.focus(); };
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); refuse(); }
      if (e.key === 'Escape') why.querySelector<HTMLElement>('.back')!.click();
    };
    bar.replaceWith(why);
    input.focus();
  };
  if (!req.claude) bar.querySelector<HTMLElement>('.always')!.onclick = async () => {
    bar.remove();
    settings = await window.api.approve(req.id, true, true);
    renderSettings();
  };
  card.appendChild(bar);
  bar.querySelector<HTMLElement>('.yes')!.focus();
  scrollDown(true);
}

// The agent's questions (<ask>): proposed answers to pick (one, or several), and a field
// for the user's own words under each. The turn waits for them like an approval. They
// take the place of the message field (its draft is kept); the card says it waits.
// One question at a time, with a stepper: going back keeps the answers, and so does
// drawing the conversation again (another one shown, then this one).
// (by its questions: a questionnaire asked again, resumed or after a restart, has another id)
let askDrafts = new Map<string, AskState>();
const askKey = (questions: Question[]) => JSON.stringify(questions);
let askAnswers = new Map<number, QuestionAnswer[]>(); // the answers given, by card (resuming from it starts from them)
let askSaveTimer: Timer | undefined;

/** The questionnaire's state, kept with the conversation (soon, not at each key). */
function saveAskDraft(draft: AskDraft | null) {
  clearTimeout(askSaveTimer);
  if (!draft) return void window.api.setAskDraft(null);
  const p = pane;
  askSaveTimer = setTimeout(() => inPane(p, () => window.api.setAskDraft(draft)), 300);
}

/** The questionnaires folded to a bar (by their questions): drawn again folded, until unfolded. */
const foldedAsks = new Set<string>();
try { const kept: unknown = JSON.parse(localStorage.getItem('foldedAsks') ?? '[]'); if (Array.isArray(kept)) for (const k of kept) if (typeof k === 'string') foldedAsks.add(k); } catch {}
const keepFolded = () => { try { localStorage.setItem('foldedAsks', JSON.stringify([...foldedAsks].slice(-20))); } catch {} };
function showQuestionnaire(card: HTMLElement, id: number, questions: Question[]) {
  closeQuestionnaire();
  if (!card.querySelector('.ask-wait')) card.appendChild(div('ask-wait', 'En attente de vos réponses, dans la zone de saisie'));
  const form = document.createElement('form');
  form.className = 'questionnaire';
  form.dataset.id = String(id);
  const n = questions.length;
  const key = askKey(questions);
  form.innerHTML = `<button type="button" class="q-fold" data-tip="Replier les questions" aria-label="Replier les questions">${CHEV_DOWN}</button>` +
    `<button type="button" class="q-unfold" aria-label="Déplier les questions"><span class="q-unfold-title">Questions</span><span class="q-unfold-where"></span><span class="q-unfold-text"></span>${CHEV_UP}</button>` +
    questions.map((q, i) => `<fieldset class="q" data-step="${i}"><legend>${esc(q.question)}${q.multiple || !q.options.length ? '' : ' <span class="muted">(un seul choix)</span>'}</legend>${
    q.options.map((o) => `<label class="q-opt"><input type="${q.multiple ? 'checkbox' : 'radio'}" name="q${i}" value="${esc(o)}"><span>${esc(o)}</span></label>`).join('')
  }<input type="text" class="q-other" name="other${i}" placeholder="${q.options.length ? 'Autre réponse ou précision…' : 'Votre réponse…'}"></fieldset>`).join('') +
    `<div class="q-actions"><button type="button" class="ghost q-skip">Ignorer</button><div class="q-steps" role="group">${questions.map((q, i) => `<button type="button" class="q-step" data-step="${i}" title="${esc(q.question)}">${i + 1}</button>`).join('<span class="q-link"></span>')}</div><div class="q-nav"><button type="button" class="ghost q-prev">${CHEV_LEFT}<span>Précédent</span></button><button type="submit" class="primary q-next"></button></div></div>`;
  const field = (i: number) => form.querySelector<HTMLInputElement>(`input[name="other${i}"]`)!;
  const answers = (): QuestionAnswer[] => questions.map((_, i) => ({
    choices: [...form.querySelectorAll<HTMLInputElement>(`input[name="q${i}"]:checked`)].map((x) => x.value),
    other: field(i).value.trim(),
  }));
  const answered = (a: QuestionAnswer) => Boolean(a.choices.length || a.other);
  // (what was answered before: drawn again, resumed from its card, or before a restart)
  const kept = askDrafts.get(key);
  kept?.answers.slice(0, n).forEach((a, i) => {
    form.querySelectorAll<HTMLInputElement>(`input[name="q${i}"]`).forEach((x) => { x.checked = a.choices.includes(x.value); });
    field(i).value = a.other;
  });
  let step = Math.min(kept?.step ?? 0, n - 1);
  let shownStep = step; // (the question shown before: going back, the next one slides the other way)
  let reached = Math.max(step, ...answers().map((a, i) => (answered(a) ? i : 0))); // the furthest question seen
  const keep = () => {
    const draft = { key, answers: answers(), step };
    askDrafts.set(key, draft);
    saveAskDraft(draft);
  };
  const go = (to: number) => {
    step = Math.max(0, Math.min(n - 1, to));
    reached = Math.max(reached, step);
    const given = answers();
    form.querySelectorAll<HTMLElement>('.q').forEach((f, i) => {
      f.classList.toggle('hidden', i !== step);
      f.classList.toggle('back', i === step && i < shownStep);
    });
    shownStep = step;
    // (a question already seen or answered can be gone back to; the next ones, through Next)
    form.querySelectorAll<HTMLButtonElement>('.q-step').forEach((b, i) => {
      b.classList.toggle('current', i === step);
      b.classList.toggle('done', i !== step && answered(given[i]));
      b.disabled = i === step || (i > reached && !answered(given[i]));
    });
    form.querySelector<HTMLElement>('.q-steps')!.ariaLabel = `Question ${step + 1} sur ${n}`;
    form.querySelector<HTMLButtonElement>('.q-prev')!.disabled = step === 0;
    form.querySelector<HTMLElement>('.q-next')!.innerHTML = step === n - 1 ? `<span>Envoyer</span>${SEND_ICON}` : `<span>Suivant</span>${CHEV_RIGHT}`;
    form.querySelectorAll<HTMLElement>('.q-link').forEach((l, i) => l.classList.toggle('done', i < step));
    form.querySelector<HTMLElement>('.q-steps')!.classList.toggle('hidden', n < 2);
    form.querySelector<HTMLElement>('.q-prev')!.classList.toggle('hidden', n < 2);
    form.querySelector<HTMLElement>('.q-unfold-where')!.textContent = n > 1 ? `${step + 1}/${n}` : '';
    form.querySelector<HTMLElement>('.q-unfold-text')!.textContent = questions[step].question;
    keep();
    if (form.classList.contains('folded')) { fitComposer(); return; }
    (form.querySelector<HTMLElement>(`.q[data-step="${step}"] input:checked`) ?? form.querySelector<HTMLElement>(`.q[data-step="${step}"] input`))?.focus();
    fitComposer();
  };
  // (a radio picked again is unpicked: a single choice can be left empty)
  form.querySelectorAll<HTMLInputElement>('input[type=radio]').forEach((r) => {
    r.onpointerdown = () => { r.dataset.was = String(r.checked); };
    r.onclick = () => {
      const was = r.dataset.was;
      delete r.dataset.was; // (set by a pointer only: arrow keys also click, and only move among the choices)
      if (was === 'true') { r.checked = false; keep(); return; }
      // A single choice picked: the next question (not on the last one: sending stays the user's click).
      const from = step;
      if (was && from < n - 1) setTimeout(() => { if (step === from && r.checked) go(from + 1); }, 220);
    };
  });
  form.oninput = keep;
  form.onchange = keep;
  const send = (given: QuestionAnswer[] | null) => {
    askDrafts.delete(key);
    foldedAsks.delete(key);
    keepFolded();
    saveAskDraft(null);
    closeQuestionnaire();
    window.api.answer(id, given);
  };
  // (Enter, or the button: the next question, then sending on the last one)
  form.onsubmit = (e) => {
    e.preventDefault();
    if (form.classList.contains('folded')) return;
    if (step < n - 1) go(step + 1);
    else send(answers());
  };
  form.querySelector<HTMLElement>('.q-prev')!.onclick = () => go(step - 1);
  form.querySelectorAll<HTMLElement>('.q-step').forEach((b) => { b.onclick = () => go(Number(b.dataset.step)); });
  form.querySelector<HTMLElement>('.q-skip')!.onclick = () => send(null);
  // (folded: a bar with the question shown, to read the conversation above; unfolded where it was)
  const fold = (folded: boolean) => {
    form.classList.toggle('folded', folded);
    if (folded) foldedAsks.add(key); else foldedAsks.delete(key);
    keepFolded();
    hideTip();
    fitComposer();
    if (folded) form.querySelector<HTMLElement>('.q-unfold')!.focus();
    else (form.querySelector<HTMLElement>(`.q[data-step="${step}"] input:checked`) ?? form.querySelector<HTMLElement>(`.q[data-step="${step}"] input`))?.focus();
  };
  form.querySelector<HTMLElement>('.q-fold')!.onclick = () => fold(true);
  // (the whole line of the question folds too, unless text of it is being selected)
  form.querySelectorAll<HTMLElement>('legend').forEach((l) => { l.onclick = () => { if (!getSelection()?.toString()) fold(true); }; });
  form.querySelector<HTMLElement>('.q-unfold')!.onclick = () => fold(false);
  form.classList.toggle('folded', foldedAsks.has(key));
  form.onkeydown = (e) => {
    // (Escape in a field: back to the previous question)
    if (e.key === 'Escape' && step > 0) { e.preventDefault(); go(step - 1); }
  };
  input.before(form);
  chat.querySelector<HTMLElement>('.composer-box')!.classList.add('asking');
  go(step);
  scrollDown(true);
}

/** A questionnaire waiting is given up (its turn stops), so that the conversation can be rewound or resumed. */
const asking = () => Boolean(chat.querySelector('.composer .questionnaire'));

async function stopAsking(): Promise<boolean> {
  if (!running) return true;
  if (!asking()) return false;
  // (its answers go with it: what follows a rewind starts clean)
  askDrafts.clear();
  saveAskDraft(null);
  closeQuestionnaire();
  await window.api.stop();
  for (let i = 0; i < 100 && running; i++) await new Promise((r) => setTimeout(r, 50));
  return !running;
}

/** The message field back (answered, or another conversation shown). */
function closeQuestionnaire(id?: number) {
  const form = chat.querySelector<HTMLElement>('.composer .questionnaire');
  if (!form || (id !== undefined && form.dataset.id !== String(id))) return;
  form.remove();
  chat.querySelector<HTMLElement>('.composer-box')!.classList.remove('asking');
  autosize(); // (its height, measured while hidden, was none)
  fitComposer();
}

// Only the events of the conversations shown are drawn, each in its pane (the others are replayed when opened).
const paneOf = (x: { session?: string }) => (!x.session ? focused : shownPanes().find((p) => sessionOf(p) === x.session));
window.api.onEvent((ev) => { const p = paneOf(ev); if (p) inPane(p, () => onEvent(ev)); });
window.api.onConversationsChanged(() => refreshConversations());
window.api.onSessionsChanged(() => refreshConversations());
window.api.onApproval((req) => { const p = paneOf(req); if (p) inPane(p, () => onApproval(req)); });

// ---------- project actions: context menu and shortcuts ----------
// The same actions from a right click on the sidebar (or a project's dot) and
// from the keyboard; the menu shows their shortcuts. ⌘ on macOS, Ctrl elsewhere.
const MAC = window.api.platform === 'darwin';
const SHORTCUTS: Record<string, Shortcut> = {
  newConversation: { keys: ['n', 't'] },
  markRead: { keys: ['u'], shift: true },
  projectSettings: { keys: ['p'], shift: true },
  addProject: { keys: ['o'], shift: true },
  swapDeck: { keys: ['e'], shift: true },
  showFiles: { keys: ['f'], shift: true },
  showGit: { keys: ['g'], shift: true },
  showScripts: { keys: ['x'], shift: true },
  togglePanel: { keys: ['b'], shift: true },
  toggleSidebar: { keys: ['s'], shift: true },
};
const shortcutText = ({ keys: [k], shift }: Shortcut) => MAC ? `${shift ? '⇧' : ''}⌘${k.toUpperCase()}` : `Ctrl+${shift ? 'Maj+' : ''}${k.toUpperCase()}`;
$<HTMLButtonElement>('projectSettingsBtn').dataset.tip = `Paramètres des projets (${shortcutText(SHORTCUTS.projectSettings)})`;
$<HTMLButtonElement>('sidebarBtn').dataset.tip = `Afficher / masquer la barre latérale (${shortcutText(SHORTCUTS.toggleSidebar)})`;
$<HTMLButtonElement>('panelBtn').dataset.tip = `Afficher / masquer le panneau latéral (${shortcutText(SHORTCUTS.togglePanel)})`;

/** The conversations of a project (all of them for 'Tous') that have answers to read or just finished. */
const toRead = (key: string) => lastConversations.filter((c) => (key === ALL || projectOf(c) === key) && (c.unread || c.finished));

const projectActions: Record<string, (key: string) => unknown> = {
  newConversation: async (key) => { await putPairAside(); return key === ALL ? newConversationHere() : newConversationIn(key === OFF_KEY ? null : key); },
  markRead: async (key) => {
    const ids = toRead(key).map((c) => c.id);
    if (ids.length) await window.api.markConversationsRead(ids);
  },
  projectSettings: (key) => openProjectSettings(key),
  addProject: () => addProject(),
  swapDeck: () => swapOrShowDeck(),
  showFiles: () => showSection('files'),
  showGit: () => showSection('git'),
  showScripts: () => showSection('scripts'),
  togglePanel: () => togglePanel(),
  toggleSidebar: () => document.body.classList.toggle('no-sidebar'),
};

window.addEventListener('keydown', (e) => {
  const mod = MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod || e.altKey) return;
  // (by the key's place, not its character: on an AZERTY keyboard, the top row gives &, é…)
  const digit = e.code.match(/^Digit([1-9])$/);
  if (digit && !e.shiftKey) {
    e.preventDefault();
    hideContextMenu();
    showProjectAt(Number(digit[1]) - 1);
    return;
  }
  const name = Object.keys(SHORTCUTS).find((n) => SHORTCUTS[n].keys.includes(e.key.toLowerCase()) && Boolean(SHORTCUTS[n].shift) === e.shiftKey);
  if (!name) return;
  e.preventDefault();
  hideContextMenu();
  projectActions[name](projectFilter); // (the project listed in the sidebar)
});

const ctxMenu = document.body.appendChild(document.createElement('div'));
ctxMenu.className = 'ctx-menu';
ctxMenu.popover = 'manual'; // (in the top layer: above an open dialog)
ctxMenu.addEventListener('click', (e) => e.stopPropagation());
ctxMenu.addEventListener('mousedown', (e) => e.preventDefault()); // (the focus stays in the field: cut, copy and paste act on it)
function hideContextMenu() { if (ctxMenu.matches(':popover-open')) ctxMenu.hidePopover(); }
document.addEventListener('click', hideContextMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideContextMenu(); });
window.addEventListener('blur', hideContextMenu);
document.addEventListener('scroll', hideContextMenu, true);

/** A menu at (x, y): items { label, action, disabled, danger } or '-' for a separator, and an optional title. */
function showContextMenu(x: number, y: number, title: string | null, items: (MenuItem | '-')[]) {
  ctxMenu.innerHTML = '';
  if (title) {
    const t = ctxMenu.appendChild(document.createElement('div'));
    t.className = 'ctx-title';
    t.innerHTML = title;
  }
  const slots = items.some((it) => it !== '-' && (it.icon !== undefined || it.glyph)); // (the labels stay aligned)
  for (const it of items) {
    if (it === '-') { ctxMenu.appendChild(document.createElement('div')).className = 'ctx-sep'; continue; }
    const row = ctxMenu.appendChild(document.createElement('button'));
    row.type = 'button';
    row.className = `ctx-item${it.danger ? ' danger' : ''}${it.strong ? ' strong' : ''}`;
    row.disabled = Boolean(it.disabled);
    const icon = it.icon !== undefined ? `<img src="${esc(it.icon)}" alt="">` : it.glyph ? menuIconSvg(it.glyph) : '';
    row.innerHTML = `${slots ? `<span class="ctx-glyph">${icon}</span>` : ''}<span class="ctx-label"></span><span class="ctx-kbd">${it.kbd ?? (it.action && SHORTCUTS[it.action] ? shortcutText(SHORTCUTS[it.action]) : '')}</span>`;
    row.querySelector<HTMLElement>('.ctx-label')!.textContent = it.label;
    row.onclick = () => { hideContextMenu(); it.run(); };
  }
  hideContextMenu();
  // (outside an open dialog, it could be seen but not clicked)
  ([...document.querySelectorAll<HTMLElement>('dialog[open]')].at(-1) ?? document.body).appendChild(ctxMenu);
  ctxMenu.showPopover();
  const r = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = `${Math.min(x, innerWidth - r.width - 6)}px`;
  ctxMenu.style.top = `${Math.min(y, innerHeight - r.height - 6)}px`;
}

// Right click on the sidebar: the actions for the project of what was clicked
// (a dot, a conversation), else for the project listed.
$('sidebar').addEventListener('contextmenu', (e) => {
  if ((e.target as HTMLElement).closest<HTMLElement>('input, textarea')) return;
  e.preventDefault();
  closeProjectMenu();
  const key = (e.target as HTMLElement).closest<HTMLElement>('[data-project]')?.dataset.project || projectFilter;
  const n = toRead(key).length;
  showContextMenu(e.clientX, e.clientY, key === ALL ? 'Tous les projets' : `${projectGlyph(key)} ${esc(projectLabel(key))}`, [
    { glyph: 'newConversation', label: 'Nouvelle conversation', action: 'newConversation', run: () => projectActions.newConversation(key) },
    { glyph: 'markRead', label: n ? `Marquer comme lues (${n})` : 'Marquer comme lues', action: 'markRead', disabled: !n, run: () => projectActions.markRead(key) },
    '-',
    { glyph: 'settings', label: key === ALL ? 'Paramètres des projets…' : 'Paramètres du projet…', action: 'projectSettings', run: () => openProjectSettings(key) },
    { glyph: 'addProject', label: 'Ajouter un projet…', action: 'addProject', run: addProject },
  ]);
});

// Right click on text: in a field, the usual editing (with the spelling
// suggestions); on a selection of the conversation, copy and quote.
const editKey = (k: string) => MAC ? `⌘${k}` : `Ctrl+${k}`;
/** "Rechercher « … » sur Google": the selection, shortened in the label, searched in the browser. */
function searchItem(text: string): MenuItem {
  const q = text.trim().replace(/\s+/g, ' ');
  const shown = q.length > 30 ? `${q.slice(0, 29)}…` : q;
  return { glyph: 'search', label: `Rechercher « ${shown} » sur Google`, run: () => window.open(`https://www.google.com/search?q=${encodeURIComponent(q.slice(0, 2000))}`) };
}
window.api.onContextMenu((p) => {
  const f = p.editFlags || {};
  const search: (MenuItem | '-')[] = p.selectionText?.trim() ? ['-', searchItem(p.selectionText)] : [];
  const editing: MenuItem[] = [
    { glyph: 'cut', label: 'Couper', kbd: editKey('X'), disabled: !f.canCut, run: () => window.api.edit('cut') },
    { glyph: 'copy', label: 'Copier', kbd: editKey('C'), disabled: !f.canCopy, run: () => window.api.edit('copy') },
    { glyph: 'paste', label: 'Coller', kbd: editKey('V'), disabled: !f.canPaste, run: () => window.api.edit('paste') },
  ];
  if (p.isEditable) {
    const spelling: (MenuItem | '-')[] = p.misspelledWord ? [
      ...(p.suggestions?.length
        ? p.suggestions.slice(0, 5).map((w) => ({ label: w, strong: true, run: () => window.api.edit('replace', w) }))
        : [{ label: 'Aucune suggestion', disabled: true, run() {} }]),
      { glyph: 'dictionary', label: `Ajouter « ${p.misspelledWord} » au dictionnaire`, run: () => window.api.edit('learn', p.misspelledWord) },
      '-',
    ] : [];
    showContextMenu(p.x, p.y, null, [
      ...spelling,
      { glyph: 'undo', label: 'Annuler', kbd: editKey('Z'), disabled: !f.canUndo, run: () => window.api.edit('undo') },
      '-',
      ...editing,
      ...search,
      '-',
      { glyph: 'selectAll', label: 'Tout sélectionner', kbd: editKey('A'), disabled: !f.canSelectAll, run: () => window.api.edit('selectAll') },
    ]);
    return;
  }
  if (!p.selectionText?.trim()) return;
  const sel = window.getSelection();
  const range = sel?.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
  const where = range && panes.find((x) => x.transcript.contains(range.commonAncestorContainer));
  const inViewer = Boolean(range && $('viewerBody').contains(range.commonAncestorContainer));
  hideQuoteBtn();
  showContextMenu(p.x, p.y, null, [
    ...editing,
    ...search,
    '-',
    { glyph: 'quote', label: 'Citer dans le message', kbd: '❝', disabled: !where && !inViewer, run: () => {
      if (range && inViewer) quoteViewer(range);
      else if (range && where) { focusPane(where); quote(range); }
    } },
  ]);
});

// ---------- project settings ----------
let settingsProject!: string;
/** The settings of all the projects, open at this one; for 'Tous', at the project of the conversation shown. */
function openProjectSettings(key: string) {
  if (key === ALL) key = activeProject() || projectKeys()[1];
  settingsProject = key;
  $<HTMLInputElement>('ipSearch').value = '';
  pickerTab = settings.projectIcons?.[key]?.icon ? 'icon' : 'emoji';
  $('projectDialogPath').textContent = key === OFF_KEY ? 'Les conversations sans dossier de projet.' : shortPath(key);
  $('projectDanger').classList.toggle('hidden', key === OFF_KEY);
  $('projectNameField').classList.toggle('hidden', key === OFF_KEY);
  $<HTMLInputElement>('projectName').value = settings.projectNames?.[key] ?? '';
  $<HTMLInputElement>('projectName').placeholder = key === OFF_KEY ? '' : baseName(key);
  renderProjectSettings();
  loadProjectRemote(key);
  if (!$<HTMLDialogElement>('projectDialog').open) $<HTMLDialogElement>('projectDialog').showModal();
  $<HTMLDialogElement>('projectDialog').querySelector<HTMLElement>('.nav-pages')!.scrollTop = 0;
  $('projectNav').querySelector<HTMLElement>('.active')?.scrollIntoView({ block: 'nearest' });
}
// The project's remote (no field outside a repository).
let projectRemote = '';
async function loadProjectRemote(key: string) {
  $('projectRemoteError').textContent = '';
  const url = key === OFF_KEY ? null : await window.api.gitRemote(key).catch(() => null);
  if (key !== settingsProject) return; // (another project chosen meanwhile)
  projectRemote = url ?? '';
  $('projectRemote').classList.toggle('hidden', url === null);
  $<HTMLInputElement>('projectRemoteUrl').value = projectRemote;
  $<HTMLButtonElement>('projectRemoteRemove').disabled = !projectRemote;
  showRemoteChange();
}
function showRemoteChange() {
  const changed = $<HTMLInputElement>('projectRemoteUrl').value.trim();
  $<HTMLButtonElement>('projectRemoteSave').disabled = !changed || changed === projectRemote;
}
async function changeProjectRemote(change: () => Promise<void>) {
  const key = settingsProject;
  $('projectRemoteError').textContent = '';
  try {
    await change();
  } catch (e) {
    if (key === settingsProject) $('projectRemoteError').textContent = errorText(e);
    return;
  }
  lastFetch.delete(key);
  if (key === settingsProject) await loadProjectRemote(key);
  refreshGit();
}
$<HTMLInputElement>('projectRemoteUrl').addEventListener('input', showRemoteChange);
$<HTMLButtonElement>('projectRemoteSave').onclick = () => changeProjectRemote(() => window.api.gitSetRemote(settingsProject, $<HTMLInputElement>('projectRemoteUrl').value));
$<HTMLButtonElement>('projectRemoteRemove').onclick = () => {
  if (confirm(`Retirer le dépôt distant de ce projet ?\n\n${projectRemote}\n\nLe dépôt lui-même n’est pas touché, et l’historique local reste.`)) changeProjectRemote(() => window.api.gitRemoveRemote(settingsProject));
};

function renderProjectSettings() {
  const key = settingsProject;
  $('projectDialogTitle').textContent = projectLabel(key);
  $('projectIconPreview').innerHTML = projectGlyph(key);
  renderProjectNav();
  renderIconPicker();
}
const EYE = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><path d="M3 13 13 3"/></svg>';
function renderProjectNav() {
  $('projectNav').replaceChildren(...allProjectKeys().filter((key) => key !== ALL).map((key) => {
    const hidden = isHiddenProject(key);
    const row = div(`project-row${key === OFF_KEY ? '' : ' has-eye'}${hidden ? ' hidden-project' : ''}`);
    row.dataset.project = key;
    const b = row.appendChild(document.createElement('button'));
    b.type = 'button';
    b.className = `project-open${key === settingsProject ? ' active' : ''}`;
    b.innerHTML = `<span class="pm-icon">${projectGlyph(key)}</span><span class="pm-name"></span>`;
    b.querySelector<HTMLElement>('.pm-name')!.textContent = projectLabel(key);
    b.title = key === OFF_KEY ? '' : key;
    b.onclick = () => openProjectSettings(key);
    if (key !== OFF_KEY) { // ('Hors projet' stays: new conversations land there)
      const eye = row.appendChild(document.createElement('button'));
      eye.type = 'button';
      eye.className = 'project-eye';
      eye.innerHTML = hidden ? EYE_OFF : EYE;
      eye.dataset.tip = hidden ? 'Afficher ce projet dans la barre des conversations' : 'Masquer ce projet et ses conversations (rien n’est supprimé)';
      eye.onclick = () => setProjectHidden(key, !hidden);
    }
    return row;
  }));
}
// A row dragged stays under the pointer while the others make room for it. (By
// pointer events: the native drag cannot show the list as it will be.)
$('projectNav').addEventListener('pointerdown', (down) => {
  const nav = $('projectNav');
  const row = (down.target as HTMLElement).closest<HTMLElement>('.project-row');
  if (!row || down.button || (down.target as HTMLElement).closest<HTMLElement>('.project-eye')) return;
  const others = () => [...nav.querySelectorAll<HTMLElement>('.project-row')].filter((r) => r !== row);
  const grab = down.clientY - row.getBoundingClientRect().top;
  let dragging = false;
  let shift = 0; // how far the row is from its place in the list
  const move = (e: PointerEvent) => {
    if (!dragging && Math.abs(e.clientY - down.clientY) < 5) return;
    if (!dragging) {
      dragging = true;
      row.classList.add('dragging');
      nav.classList.add('reordering');
      getSelection()?.removeAllRanges();
    }
    const box = nav.getBoundingClientRect();
    const toScreen = row.getBoundingClientRect().top - shift - row.offsetTop; // (offsetTop ignores transforms)
    const top = Math.max(box.top, Math.min(e.clientY - grab, box.bottom - row.offsetHeight));
    const middle = top - toScreen + row.offsetHeight / 2;
    const rest = others();
    const next = rest.find((r) => middle < r.offsetTop + r.offsetHeight / 2) ?? null;
    if (next !== row.nextElementSibling) {
      const before = new Map(rest.map((r) => [r, r.offsetTop]));
      nav.insertBefore(row, next);
      for (const r of rest) {
        const gap = before.get(r)! - r.offsetTop;
        if (gap) r.animate([{ transform: `translateY(${gap}px)` }, { transform: 'none' }], { duration: calm ? 0 : 140, easing: 'ease-out' });
      }
    }
    shift = top - toScreen - row.offsetTop;
    row.style.transform = `translateY(${shift}px)`;
    if (e.clientY < box.top + 24) nav.scrollTop -= 8;
    else if (e.clientY > box.bottom - 24) nav.scrollTop += 8;
  };
  const up = async () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', up);
    if (!dragging) return;
    // (the click that ends a drag opens nothing)
    const swallow = (e: Event) => { e.stopPropagation(); e.preventDefault(); };
    nav.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => nav.removeEventListener('click', swallow, { capture: true }));
    row.style.transform = '';
    await row.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: calm ? 0 : 140, easing: 'ease-out' }).finished;
    row.classList.remove('dragging');
    nav.classList.remove('reordering');
    applyProjectChange(() => window.api.setProjectOrder([...nav.querySelectorAll<HTMLElement>('.project-row')].map((r) => r.dataset.project)));
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', up);
});
async function applyProjectChange(call: () => Promise<PublicSettings>) {
  try {
    settings = await call();
  } catch (e) {
    $('status').textContent = errorText(e);
    alert(errorText(e));
    return false;
  }
  renderSettings();
  await refreshConversations();
  renderConvHead();
  renderProjectSettings();
  return true;
}
async function setProjectHidden(key: string, hidden: boolean) {
  if (!(await applyProjectChange(() => window.api.setProjectHidden(key, hidden))) || !hidden) return;
  if (projectFilter === key) setProjectFilter(ALL);
  if (activeProject() === key) await newConversationHere(); // (what is shown leaves with it)
}
$<HTMLInputElement>('projectName').addEventListener('change', (e) => applyProjectChange(() => window.api.setProjectName(settingsProject, (e.target as HTMLInputElement).value)));
async function applyProjectIcon(call: () => Promise<PublicSettings>) {
  try {
    settings = await call();
  } catch (e) {
    $('status').textContent = errorText(e);
    return;
  }
  renderSettings();
  refreshConversations();
  renderProjectSettings();
}

// The picker: emoji, or an icon of the set in a color; the search goes through
// their keywords, and an emoji pasted or typed there can be used as it is.
let pickerTab = 'emoji';
let pickerColor = ICON_COLORS[1];
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const fold = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function renderIconPicker() {
  const current = settings.projectIcons?.[settingsProject] || {};
  if (current.icon && ICONS[current.icon]) pickerColor = current.color || pickerColor;
  for (const b of document.querySelectorAll<HTMLElement>('.ip-tabs button')) b.classList.toggle('active', b.dataset.tab === pickerTab);
  const q = fold($<HTMLInputElement>('ipSearch').value.trim());
  const grid = $('ipGrid');
  grid.innerHTML = '';
  const cell = (html: string, tip: string, selected: boolean, pick: () => unknown) => {
    const b = grid.appendChild(document.createElement('button'));
    b.type = 'button';
    b.className = `ip-cell${selected ? ' selected' : ''}`;
    b.innerHTML = html;
    b.dataset.tip = tip;
    b.onclick = pick;
  };
  const colors = $('ipColors');
  colors.classList.toggle('hidden', pickerTab !== 'icon');
  if (pickerTab === 'emoji') {
    const typed = $<HTMLInputElement>('ipSearch').value.trim();
    if (EMOJI_RE.test(typed) && !EMOJIS.some(([e]) => e === typed)) {
      cell(esc([...typed].slice(0, 8).join('')), 'Utiliser cet émoji', current.emoji === typed, () => setPickedIcon({ emoji: typed }));
    }
    for (const [e, words] of EMOJIS) {
      if (q && !fold(words).includes(q)) continue;
      cell(e, words.split(' ')[0], current.emoji === e, () => setPickedIcon({ emoji: e }));
    }
  } else {
    colors.innerHTML = '';
    for (const c of ICON_COLORS) {
      const sw = colors.appendChild(document.createElement('button'));
      sw.type = 'button';
      sw.className = `ip-color${c === pickerColor ? ' selected' : ''}`;
      sw.style.background = c;
      sw.dataset.tip = c === ICON_COLORS[0] ? 'Gris' : 'Couleur';
      sw.onclick = () => {
        pickerColor = c;
        if (current.icon) setPickedIcon({ icon: current.icon, color: c });
        else renderIconPicker();
      };
    }
    for (const [name, [words]] of Object.entries(ICONS)) {
      if (q && !fold(words).includes(q)) continue;
      cell(iconSvg(name, pickerColor), words.split(' ')[0], current.icon === name, () => setPickedIcon({ icon: name, color: pickerColor }));
    }
  }
  if (!grid.children.length) grid.innerHTML = '<div class="ip-empty muted">Rien ne correspond. Collez un émoji pour l’utiliser tel quel.</div>';
}
const setPickedIcon = (icon: ProjectIcon | null) => applyProjectIcon(() => window.api.setProjectIcon(settingsProject, icon));
for (const b of document.querySelectorAll<HTMLElement>('.ip-tabs button')) b.onclick = () => { pickerTab = b.dataset.tab ?? 'emoji'; renderIconPicker(); };
$<HTMLInputElement>('ipSearch').addEventListener('input', renderIconPicker);
$<HTMLButtonElement>('projectImage').onclick = () => applyProjectIcon(() => window.api.pickProjectIcon(settingsProject));
$<HTMLButtonElement>('projectIconClear').onclick = () => applyProjectIcon(() => window.api.setProjectIcon(settingsProject, null));
$<HTMLButtonElement>('projectDialogClose').onclick = () => $<HTMLDialogElement>('projectDialog').close();
$<HTMLButtonElement>('projectSettingsBtn').onclick = () => openProjectSettings(projectFilter);
$<HTMLButtonElement>('projectDelete').onclick = async () => {
  const dir = settingsProject;
  const n = everyConversation.filter((c) => projectOf(c) === dir).length;
  if (!confirm(`Supprimer le projet « ${projectLabel(dir)} » de Poney ?\n\n${n ? `${n} conversation${n > 1 ? 's seront supprimées' : ' sera supprimée'}. ` : ''}Le dossier ${shortPath(dir)} et ses fichiers ne sont pas touchés.`)) return;
  const before = activeDir();
  try {
    settings = await window.api.deleteProject(dir);
  } catch (e) {
    alert(errorText(e));
    return;
  }
  $<HTMLDialogElement>('projectDialog').close();
  if (projectFilter === dir) setProjectFilter(ALL);
  try { if (localStorage.getItem('lastProject') === dir) localStorage.removeItem('lastProject'); } catch {}
  renderSettings();
  if (activeDir() !== before) onWorkspaceChanged();
  else refreshConversations();
};

// ---------- tooltips ----------
// Elements with data-tip: their tooltip shows at once on hover (the browser's waits).
const tip = document.body.appendChild(document.createElement('div'));
tip.className = 'tip';
tip.setAttribute('role', 'tooltip');
tip.popover = 'manual'; // (in the top layer: above an open dialog, as the settings)
let tipFor: HTMLElement | null = null;
function showTip(el: HTMLElement) {
  tip.textContent = el.dataset.tip ?? '';
  if (tip.matches(':popover-open')) tip.hidePopover();
  tip.showPopover(); // (again: above the last dialog opened)
  const side = 'tipSide' in el.dataset;
  tip.classList.toggle('side', side);
  tip.classList.add('show');
  const r = el.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  const top = side ? Math.max(6, Math.min(r.top, innerHeight - t.height - 6))
    : r.top - t.height - 8 >= 4 ? r.top - t.height - 8 : r.bottom + 8; // above, else below
  const left = side ? (el.dataset.tipSide === 'left' ? r.left - t.width - 8 : r.right + 8) : Math.max(6, Math.min(r.left + r.width / 2 - t.width / 2, innerWidth - t.width - 6));
  tip.style.top = `${top}px`;
  tip.style.left = `${left}px`;
}
function hideTip() {
  tipFor = null;
  tip.classList.remove('show');
}
document.addEventListener('mouseover', (e) => {
  const el = (e.target as HTMLElement).closest?.<HTMLElement>('[data-tip]');
  if (el === tipFor) return;
  if (!el?.dataset.tip) return hideTip();
  tipFor = el;
  showTip(el);
});
document.addEventListener('mousedown', hideTip);
document.addEventListener('scroll', hideTip, true);
window.addEventListener('blur', hideTip);

// ---------- toasts ----------
// A conversation in the background finished, failed or asks for an approval (the window is
// in front: else the system notifies). A click opens it; the one shown has none.
const toasts = document.body.appendChild(div('toasts'));
const ALERT_LABELS: Record<AppAlert['kind'], string> = { done: 'Terminé', error: 'Erreur', approval: 'Autorisation demandée', question: 'Questions de l’agent' };
function showAlert(a: AppAlert) {
  if (shownPanes().some((p) => sessionOf(p) === a.session)) return;
  for (const old of toasts.querySelectorAll<HTMLElement>(`[data-session="${CSS.escape(a.session)}"]`)) old.remove(); // (its latest news)
  const t = div(`toast toast-${a.kind}`, `<span class="toast-kind"></span><b></b><span class="toast-body"></span><button class="toast-close" aria-label="Fermer">×</button>`);
  t.dataset.session = a.session;
  t.querySelector('.toast-kind')!.textContent = ALERT_LABELS[a.kind];
  t.querySelector('b')!.textContent = a.title;
  t.querySelector('.toast-body')!.textContent = a.body.replace(/^Autorisation demandée( \([^)]*\))? : /, '');
  const close = () => {
    t.classList.add('leaving');
    setTimeout(() => t.remove(), 180);
  };
  t.onclick = (e) => {
    close();
    if (!(e.target as HTMLElement).closest('.toast-close')) goTo(a.session);
  };
  // (an approval waits for an answer: it stays; the others go after a while, not while pointed at)
  const waits = a.kind === 'approval' || a.kind === 'question';
  let timer = waits ? undefined : setTimeout(close, 8000);
  t.onmouseenter = () => clearTimeout(timer);
  t.onmouseleave = () => { if (!waits) timer = setTimeout(close, 3000); };
  toasts.prepend(t);
  for (const extra of [...toasts.children].slice(4)) extra.remove();
}
const clearAlerts = (session: string) => { for (const t of toasts.querySelectorAll<HTMLElement>(`[data-session="${CSS.escape(session)}"]`)) t.remove(); };
window.api.onAlert(showAlert);
window.api.onOpenConversation((id) => goTo(id)); // (a notification of the system, clicked)

// ---------- sidebar ----------
let replaying = false;
/** The conversation of the pane worked in (its id, as its session's). */
const currentConversation = () => settings.active?.session ?? null;

$<HTMLButtonElement>('sidebarBtn').onclick = () => projectActions.toggleSidebar(projectFilter);
new MutationObserver(() => $('sidebarBtn').setAttribute('aria-pressed', String(!document.body.classList.contains('no-sidebar')))).observe(document.body, { attributes: true, attributeFilter: ['class'] });
// The conversations and the files, as a deck of two cards (the one in front: remembered).
let filesInFront = false;
try { filesInFront = localStorage.getItem('deckFront') === 'files'; } catch {}
// On the card of the files, two sections, gone through as the projects are on the other card.
// A branch (the Git section has the Git mark).
const BRANCH_ICON = '<svg class="proj-icon dot-icon" viewBox="0 0 12 12" aria-hidden="true"><circle cx="3" cy="2.5" r="1.6"/><circle cx="3" cy="9.5" r="1.6"/><circle cx="9" cy="3.5" r="1.6"/><path class="line" d="M3 3v6M9 4.5C9 7 3 6 3 8.5"/></svg>';
const SECTIONS = [
  { key: 'files', label: 'Fichiers', shortcut: 'showFiles', icon: '<svg class="proj-icon dot-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M1 3a1 1 0 0 1 1-1h2.6l1.2 1.3H10a1 1 0 0 1 1 1V9a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1z"/></svg>' },
  { key: 'git', label: 'Git', shortcut: 'showGit', icon: '<svg class="proj-icon dot-icon" viewBox="0 0 12 12" aria-hidden="true"><path class="line" d="M6 .9 11.1 6 6 11.1.9 6z" stroke-linejoin="round"/><path class="line" d="M4.3 3.6 6 5.3v2.6M6 5.3l1.9 1.9"/><circle cx="6" cy="8.1" r="1"/><circle cx="8" cy="7.3" r="1"/></svg>' },
  { key: 'scripts', label: 'Scripts', shortcut: 'showScripts', icon: '<svg class="proj-icon dot-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.2 1.6v8.8L10.4 6z" stroke-linejoin="round"/></svg>' },
];
let filesSection = 'files';
try { const kept = localStorage.getItem('filesSection'); if (kept === 'git' || kept === 'scripts') filesSection = kept; } catch {}
const sectionLabel = () => SECTIONS.find((s) => s.key === filesSection)!.label;
function renderDeck() {
  const [front, back] = filesInFront ? [$('filesBar'), $('sidebar')] : [$('sidebar'), $('filesBar')];
  front.className = front.className.replace(/\b(front|back)\b/g, '').trim();
  back.className = back.className.replace(/\b(front|back)\b/g, '').trim();
  front.classList.add('front');
  back.classList.add('back');
  front.inert = false;
  back.inert = true; // (under the other card: out of reach of the keyboard too)
  $<HTMLButtonElement>('deckTab').textContent = filesInFront ? 'Conversations' : sectionLabel();
  $<HTMLButtonElement>('deckTab').setAttribute('aria-label', $<HTMLButtonElement>('deckTab').textContent);
  for (const b of document.querySelectorAll<HTMLElement>('.deck-swap')) b.dataset.tip = `${$<HTMLButtonElement>('deckTab').textContent} (${shortcutText(SHORTCUTS.swapDeck)})`;
}
function swapDeck() {
  filesInFront = !filesInFront;
  try { localStorage.setItem('deckFront', filesInFront ? 'files' : 'conversations'); } catch {}
  renderDeck();
  const deck = $('deck');
  deck.classList.remove('swapping');
  void deck.offsetWidth; // (swapped again during the animation: it starts over)
  deck.classList.add('swapping');
}
$('deck').addEventListener('animationend', (e) => { if ((e.target as HTMLElement).classList.contains('front')) $('deck').classList.remove('swapping'); });
$<HTMLButtonElement>('deckTab').onclick = swapDeck;
renderDeck();
for (const b of document.querySelectorAll<HTMLElement>('.deck-swap')) b.onclick = swapDeck;
function swapOrShowDeck() {
  if (!document.body.classList.contains('no-sidebar')) return swapDeck();
  document.body.classList.remove('no-sidebar'); // (hidden: shown, with the files on top)
  if (!filesInFront) swapDeck();
}
window.api.onSwipe(swapOrShowDeck);

/** How long a conversation has been working (its card counts the seconds). */
const workTime = (ms: number) => (ms < 10000 ? `${Math.floor(Math.max(0, ms) / 1000)} s` : fmtDuration(ms));
setInterval(() => {
  for (const el of document.querySelectorAll<HTMLElement>('.conv-card .when[data-since]')) el.textContent = workTime(Date.now() - Number(el.dataset.since));
}, 1000);

function relativeTime(ts: number) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'à l’instant';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (s < 172800) return 'hier';
  return new Date(ts).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

let renaming = false; // a title is being edited: don't rebuild the list under the cursor

// ---------- conversations, by where they stand ----------
// What the user must act on, what has something new to see (it stays there while it is shown: read, then left, it is
// finished), what goes on by itself, then the finished ones and the archived ones.
const CATEGORIES = [
  { key: 'drafts', label: 'Brouillons' },
  { key: 'waiting', label: 'Action demandée' },
  { key: 'failed', label: 'Erreur' },
  { key: 'news', label: 'À voir' },
  { key: 'busy', label: 'En cours' },
  { key: 'sleeping', label: 'En veille' },
  { key: 'done', label: 'Terminées' },
  { key: 'archived', label: 'Archivées', foldable: true },
];
// (the conversation shown stays where it is: its text is a draft once the user leaves it)
// Two conversations side by side make one card, in the most pressing of their two places.
const PRIORITY = ['waiting', 'failed', 'news', 'busy', 'sleeping', 'done', 'drafts', 'archived'];
// (it stays with the finished ones for a day after its last activity, then is archived)
const ARCHIVE_AFTER = 24 * 3600_000;
const category = (c: ConversationSummary) => c.draft ? 'drafts' : c.approvals ? 'waiting' : c.sleeping ? 'sleeping' : c.running ? 'busy' : c.failed ? 'failed'
  : c.unread || c.finished ? 'news' : Date.now() - c.updatedAt <= ARCHIVE_AFTER ? 'done' : 'archived';
// (the archived ones folded at each launch; opened, they stay so until Poney quits)
const collapsedCategories = new Set<string>(['archived']);
try { localStorage.removeItem('collapsedCategories'); } catch {} // (it was kept across launches)
// A conversation crosses its day of inactivity with nothing happening: the list is drawn again now and then.
setInterval(() => { if (!document.hidden) refreshConversations(); }, 5 * 60_000);
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || p;

// ---------- projects: the one whose conversations are listed ----------
// 'Tous', each project (by name), then 'Hors projet'. A two-finger swipe on the
// sidebar goes from one to the next; the dots at the bottom say where we are.
const ALL = '@all';
const OFF_KEY = '@off-project';
let projectFilter = ALL;
try { projectFilter = localStorage.getItem('projectFilter') || ALL; } catch {}
let everyConversation: ConversationSummary[] = [];
let lastConversations: ConversationSummary[] = []; // (without those of hidden projects)
const isHiddenProject = (key: string) => Boolean(settings.hiddenProjects?.includes(key));

function allProjectKeys(all = everyConversation) {
  const dirs = new Set(settings.recent || []);
  if (settings.workspace) dirs.add(settings.workspace);
  for (const c of all) if (!c.offProject && c.workspace) dirs.add(c.workspace);
  // In the order chosen; those not placed yet after, by name, 'Hors projet' last.
  const order = settings.projectOrder ?? [];
  const placed = order.filter((k) => dirs.has(k) || k === OFF_KEY);
  const rest = [...dirs].filter((k) => !order.includes(k)).sort((a, b) => projectLabel(a).localeCompare(projectLabel(b), 'fr'));
  return [ALL, ...placed, ...rest, ...(placed.includes(OFF_KEY) ? [] : [OFF_KEY])];
}
/** The projects of the sidebar. */
const projectKeys = () => allProjectKeys().filter((key) => !isHiddenProject(key));
const projectLabel = (key: string) => key === ALL ? 'Tous' : key === OFF_KEY ? 'Hors projet' : settings.projectNames?.[key] ?? baseName(key);
const projectOf = (c: ConversationSummary) => c.offProject ? OFF_KEY : c.workspace;
// Among the dots, 'Tous': four small squares, every project at once…
const ALL_ICON = '<svg class="proj-icon dot-icon" viewBox="0 0 12 12" aria-hidden="true"><rect x="1" y="1" width="4" height="4" rx="1.2"/><rect x="7" y="1" width="4" height="4" rx="1.2"/><rect x="1" y="7" width="4" height="4" rx="1.2"/><rect x="7" y="7" width="4" height="4" rx="1.2"/></svg>';
// …and 'Hors projet' (unless it has an icon of its own): a speech bubble.
const OFF_ICON = '<svg class="proj-icon dot-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 1.5h7a1.5 1.5 0 0 1 1.5 1.5v4a1.5 1.5 0 0 1-1.5 1.5H5.5L3 10.5V8.5h-.5A1.5 1.5 0 0 1 1 7V3a1.5 1.5 0 0 1 1.5-1.5z"/></svg>';

// Without an icon of its own: a folder for a project, a speech bubble outside any project.
const svgIcon = (d: string) => `<svg class="proj-icon svg-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
const FOLDER_GLYPH = svgIcon('M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.5 1.7h4.9A1.5 1.5 0 0 1 14 6.2v5.3a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z');
const BUBBLE_GLYPH = svgIcon('M3.5 2.8h9A1.5 1.5 0 0 1 14 4.3v5.4a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.3v-2.3h-.5A1.5 1.5 0 0 1 2 9.7V4.3a1.5 1.5 0 0 1 1.5-1.5z');
const projectGlyph = (key: string) => projectIcon(key, key === OFF_KEY ? BUBBLE_GLYPH : FOLDER_GLYPH);

/** A project's icon (emoji or picture) as HTML, or the fallback given. */
function projectIcon(key: string, fallback = '') {
  const icon = settings.projectIcons?.[key];
  if (icon?.image) return `<img class="proj-icon" src="${esc(icon.image)}" alt="">`;
  if (icon?.emoji) return `<span class="proj-icon">${esc(icon.emoji)}</span>`;
  if (icon?.icon) return iconSvg(icon.icon, icon.color) || fallback;
  return fallback;
}

function setProjectFilter(key: string, dir = 0) {
  if (key === projectFilter) return;
  projectFilter = key;
  try { localStorage.setItem('projectFilter', key); } catch {}
  // A new conversation not started yet follows the project listed.
  // (not in a split view: it is one of the two, where the user put it)
  if ($('empty') && !split && !settings.active?.started && key !== ALL && key !== activeProject()) newConversationIn(key === OFF_KEY ? null : key, { keepText: true });
  refreshConversations({ slide: dir });
  syncView();
}

/** From anywhere: the card of the conversations in front, at this place among the dots. */
function showProjectAt(place: number) {
  const keys = projectKeys();
  if (!keys[place]) return;
  document.body.classList.remove('no-sidebar');
  if (filesInFront) swapDeck();
  setProjectFilter(keys[place], Math.sign(place - keys.indexOf(projectFilter)));
}

function stepProject(dir: number) {
  const keys = projectKeys();
  // (past either end, round to the other)
  setProjectFilter(keys[(keys.indexOf(projectFilter) + dir + keys.length) % keys.length], dir);
}

/** The project of the files card: the one listed, or the conversation's when all are. */
const viewProject = () => (projectFilter === ALL ? activeProject() : projectFilter);
function renderPicker() {
  const key = viewProject();
  const picker = $<HTMLButtonElement>('viewPicker');
  picker.querySelector<HTMLElement>('.picker-icon')!.innerHTML = key ? projectGlyph(key) : '';
  picker.querySelector<HTMLElement>('.picker-name')!.textContent = key ? projectLabel(key) : 'Aucun projet';
  picker.title = key && key !== OFF_KEY ? key : '';
}

function renderProjectBar(keys: string[]) {
  $<HTMLButtonElement>('projectPicker').querySelector<HTMLElement>('.picker-icon')!.innerHTML = projectIcon(projectFilter);
  $<HTMLButtonElement>('projectPicker').querySelector<HTMLElement>('.picker-name')!.textContent = projectLabel(projectFilter);
  syncView();
  const dots = $('projectDots');
  dots.innerHTML = '';
  for (const key of keys) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `pdot${key === projectFilter ? ' active' : ''}`;
    b.dataset.project = key;
    const place = keys.indexOf(key) + 1;
    b.dataset.tip = place <= 9 ? `${projectLabel(key)} (${MAC ? '⌘' : 'Ctrl+'}${place})` : projectLabel(key);
    b.innerHTML = key === ALL ? ALL_ICON : projectIcon(key, key === OFF_KEY ? OFF_ICON : '');
    if (b.innerHTML) b.classList.add('has-icon');
    b.onclick = () => setProjectFilter(key, Math.sign(keys.indexOf(key) - keys.indexOf(projectFilter)));
    dots.appendChild(b);
  }
}

function openProjectMenu() {
  const menu = $('projectMenu');
  menu.innerHTML = '';
  for (const key of projectKeys()) {
    const row = document.createElement('div');
    row.className = `pm-row${key === projectFilter ? ' selected' : ''}`;
    row.innerHTML = `<span class="pm-icon">${key === ALL ? '' : projectGlyph(key)}</span><span class="pm-name"></span>${key === ALL ? '' : '<button class="pm-edit" type="button" title="Paramètres du projet (icône, suppression)">⋯</button>'}`;
    row.querySelector<HTMLElement>('.pm-name')!.textContent = projectLabel(key);
    row.title = key === ALL || key === OFF_KEY ? '' : key;
    row.onclick = () => { closeProjectMenu(); setProjectFilter(key); };
    const edit = row.querySelector<HTMLElement>('.pm-edit');
    if (edit) edit.onclick = (e) => { e.stopPropagation(); closeProjectMenu(); openProjectSettings(key); };
    menu.appendChild(row);
  }
  const add = document.createElement('div');
  add.className = 'pm-row';
  add.innerHTML = '<span class="pm-icon">＋</span><span class="pm-name">Ajouter un projet…</span>';
  add.dataset.tip = `Choisir un dossier (${shortcutText(SHORTCUTS.addProject)})`;
  add.onclick = () => { closeProjectMenu(); addProject(); };
  menu.append(div('pm-sep'), add, cloneRow(closeProjectMenu));
  menu.classList.remove('hidden');
  $<HTMLButtonElement>('projectPicker').classList.add('open');
}
/** The row of a project menu that clones a remote repository. */
function cloneRow(close: () => void) {
  const row = div('pm-row', `<span class="pm-icon">${CLONE_ICON}</span><span class="pm-name">Ajouter depuis un dépôt distant…</span>`);
  row.dataset.tip = 'Cloner un dépôt Git dans un nouveau dossier';
  row.onclick = () => { close(); openCloneDialog(); };
  return row;
}
function closeProjectMenu() {
  $('projectMenu').classList.add('hidden');
  $<HTMLButtonElement>('projectPicker').classList.remove('open');
}

// The project of the conversation shown, in the menu of the files card: a small speech bubble.
const HERE_ICON = '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M2.5 1.8h7A1.4 1.4 0 0 1 10.9 3.2v3.9a1.4 1.4 0 0 1-1.4 1.4H5.6L3.2 10.4V8.5h-.7A1.4 1.4 0 0 1 1.1 7.1V3.2a1.4 1.4 0 0 1 1.4-1.4z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
/** The menu of the files card: the project to look at. */
function openViewMenu() {
  const menu = $('viewMenu');
  menu.innerHTML = '';
  const own = activeProject();
  const keys = projectKeys().filter((k) => k !== ALL);
  for (const key of keys) {
    const row = document.createElement('div');
    row.className = `pm-row${key === viewProject() ? ' selected' : ''}`;
    row.innerHTML = `<span class="pm-icon">${projectGlyph(key)}</span><span class="pm-name"></span>${key === own ? `<span class="pm-here" data-tip="Projet de la conversation affichée">${HERE_ICON}</span>` : ''}<button class="pm-edit" type="button" title="Paramètres du projet (icône, suppression)">⋯</button>`;
    row.querySelector<HTMLElement>('.pm-name')!.textContent = projectLabel(key);
    row.title = key === OFF_KEY ? '' : key;
    row.onclick = () => { closeViewMenu(); setProjectFilter(key, Math.sign(keys.indexOf(key) - keys.indexOf(viewProject() ?? ''))); };
    const edit = row.querySelector<HTMLElement>('.pm-edit');
    if (edit) edit.onclick = (e) => { e.stopPropagation(); closeViewMenu(); openProjectSettings(key); };
    menu.appendChild(row);
  }
  const add = document.createElement('div');
  add.className = 'pm-row';
  add.innerHTML = '<span class="pm-icon">＋</span><span class="pm-name">Ajouter un projet…</span>';
  add.dataset.tip = `Choisir un dossier (${shortcutText(SHORTCUTS.addProject)})`;
  add.onclick = () => { closeViewMenu(); addProject(); };
  menu.append(div('pm-sep'), add, cloneRow(closeViewMenu));
  menu.classList.remove('hidden');
  $<HTMLButtonElement>('viewPicker').classList.add('open');
}
function closeViewMenu() {
  $('viewMenu').classList.add('hidden');
  $<HTMLButtonElement>('viewPicker').classList.remove('open');
}
$<HTMLButtonElement>('viewPicker').onclick = (e) => {
  e.stopPropagation();
  if ($('viewMenu').classList.contains('hidden')) openViewMenu(); else closeViewMenu();
};
$('viewMenu').onclick = (e) => e.stopPropagation();
document.addEventListener('click', closeViewMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeViewMenu(); });

let shownSession: string | null | undefined; // (undefined: before the first conversation)
/** The files card on the project it should show (the focused conversation's); the chat greyed when it is not the conversation's. */
const syncView = () => inPane(focused, syncFocusedView);
async function syncFocusedView() {
  const session = settings.active?.session ?? null;
  const own = activeProject();
  if (session !== shownSession) {
    // Another conversation shown: the user is back to it, the list on its project (unless all are listed).
    const opened = shownSession !== undefined;
    shownSession = session;
    if (opened && own && projectFilter !== ALL && projectFilter !== own) return setProjectFilter(own);
  }
  renderPicker();
  // (on the page of a new conversation, the project chosen is where it goes: nothing to grey)
  const key = viewProject();
  const next = key && key !== own && !$('empty') ? key : null;
  if (next === observed) {
    // (the other pane of a split view, in another folder: its files)
    if (listedDir !== null && viewDir() !== listedDir) {
      expanded.clear();
      refreshTree();
    }
    return;
  }
  observed = next;
  greyChat(Boolean(next));
  await window.api.observeProject(next === OFF_KEY ? null : next);
  closeViewer(); // (what was open belongs to the other project; its tabs come back with it)
  expanded.clear();
  refreshTree();
}
/** Back to the conversation: both cards on its project. */
function endObserving() {
  if (observed) setProjectFilter(activeProject() ?? ALL);
}
/** Greyed, out of reach of the keyboard: a click on it only brings it back (its controls wait for the next one). */
function greyChat(on: boolean) {
  document.body.classList.toggle('observing', on);
  for (const p of panes) for (const el of p.root.children) (el as HTMLElement).inert = on;
}
for (const p of panes) p.root.addEventListener('mousedown', () => endObserving());

$<HTMLButtonElement>('projectPicker').onclick = (e) => {
  e.stopPropagation();
  if ($('projectMenu').classList.contains('hidden')) openProjectMenu(); else closeProjectMenu();
};
$('projectMenu').onclick = (e) => e.stopPropagation();
document.addEventListener('click', closeProjectMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeProjectMenu(); });

// Two-finger swipe (horizontal wheel on a trackpad): one project per swipe.
const swipe = new SwipeDetector(stepProject);
$('sidebar').addEventListener('wheel', (e) => swipe.wheel(e.deltaX, e.deltaY, e.timeStamp), { passive: true });

// Anywhere else (not inside the card in front), the same swipe swaps the two cards.
const deckSwipe = new SwipeDetector(swapDeck);
/** Over what scrolls sideways (a code block, a table…), a swipe is for it. */
function scrollsSideways(el: Element | null) {
  for (; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}
window.addEventListener('wheel', (e) => {
  if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || document.body.classList.contains('no-sidebar')) return;
  if ((e.target as HTMLElement).closest?.('.deck .front, dialog') || scrollsSideways(e.target as HTMLElement)) return;
  deckSwipe.wheel(e.deltaX, e.deltaY, e.timeStamp);
}, { passive: true });

/** At the top of the window: the project and the title of the conversation shown (of each pane, in a split view). */
function renderConvHead() {
  if (split) return renderSplitHeads();
  inPane(focused, () => fillHead($('convHead')));
  $<HTMLButtonElement>('headRename').classList.toggle('hidden', !lastConversations.some((x) => x.id === sessionOf(focused)));
}
/** A head: the project and the title of the conversation of the pane worked in. */
function fillHead(head: HTMLElement) {
  const c = lastConversations.find((x) => x.id === currentConversation());
  const off = c ? c.offProject : offMode();
  const dir = c ? c.workspace : activeDir();
  const key = off ? OFF_KEY : dir;
  const project = head.querySelector<HTMLElement>('.head-project')!;
  project.innerHTML = off || dir ? `${projectGlyph(key)} ${esc(projectLabel(key))}` : '';
  const title = c?.title || 'Nouvelle conversation';
  head.querySelector<HTMLElement>('.head-title')!.textContent = title;
  head.title = title;
}
const renameTip = () => `Renommer (${MAC ? '⌘R' : 'Ctrl+R'})`;
/** Renames the conversation shown (the focused one), in place at the top of the window. */
function renameCurrent() {
  const c = lastConversations.find((x) => x.id === sessionOf(focused));
  const head = split ? splitHead(focused) : $('convHead');
  if (c && !document.querySelector<HTMLElement>('dialog[open]')) startRename(head, c, head.querySelector<HTMLElement>('.head-title')!);
}
$('convHead').querySelector<HTMLElement>('.head-title')!.ondblclick = renameCurrent;
$<HTMLButtonElement>('headRename').onclick = renameCurrent;
$<HTMLButtonElement>('headRename').dataset.tip = renameTip();
window.api.onRenameConversation(renameCurrent); // (the application menu, ⌘R)

async function refreshConversations({ slide = 0 } = {}) {
  if (renaming || !settings) return;
  const { all: every } = await window.api.listConversations();
  const current = sessionOf(focused);
  everyConversation = every;
  lastConversations = every.filter((c) => !isHiddenProject(projectOf(c)));
  renderConvHead();
  for (const p of shownPanes()) {
    const named = lastConversations.find((c) => c.id === sessionOf(p) && c.titleFromDraft);
    if (named) inPane(p, () => showDraftTitle(named));
  }
  const keys = projectKeys();
  if (!keys.includes(projectFilter)) projectFilter = ALL;
  renderProjectBar(keys);
  const inList = (c: ConversationSummary) => projectFilter === ALL || projectOf(c) === projectFilter;
  syncPair();
  // (a pair whose conversation is gone comes apart)
  const known = new Set(every.map((c) => c.id));
  const whole = pairs.filter((x) => x === shownPair || (known.has(x.left) && known.has(x.right)));
  if (whole.length !== pairs.length) { pairs = whole; savePairs(); }
  // Each pair: its two conversations, left then right, as one card where the more recent would be.
  const leads = new Map<ConversationSummary, { card: PairCard; place?: string }>();
  const inPairs = new Set<ConversationSummary>();
  for (const pr of pairs) {
    const card = { pair: pr, members: [pr.left, pr.right].map((id) => every.find((c) => c.id === id)) };
    const paired = card.members.filter((c): c is ConversationSummary => Boolean(c));
    for (const c of paired) inPairs.add(c);
    // (listed in the project of each, and in a new one's, which is not in the list yet)
    if (!paired.length || !projectsOf(card).some((k) => (projectFilter === ALL ? !isHiddenProject(k) : k === projectFilter))) continue;
    const lead = paired.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
    leads.set(lead, { card, place: PRIORITY.find((k) => paired.some((c) => category(c) === k)) });
  }
  const all = every.filter((c) => leads.has(c) || (!isHiddenProject(projectOf(c)) && inList(c) && !inPairs.has(c)));
  const placeOf = (c: ConversationSummary) => (leads.has(c) ? leads.get(c)!.place : category(c));
  const list = $('convList');
  const before = slide ? null : sidebarPlaces();
  list.innerHTML = '';
  if (slide) {
    list.classList.remove('slide-next', 'slide-prev');
    void list.offsetWidth; // (restarts the animation)
    list.classList.add(slide > 0 ? 'slide-next' : 'slide-prev');
  }
  const add = document.createElement('li');
  add.innerHTML = '<button class="new-conv" type="button">＋ Nouvelle conversation<span class="kbd"></span></button>';
  const key = window.api.platform === 'darwin' ? '⌘' : 'Ctrl+';
  const addButton = add.firstChild as HTMLElement;
  addButton.querySelector<HTMLElement>('.kbd')!.textContent = `${key}N`;
  addButton.onclick = async () => { await putPairAside(); newConversationHere(); };
  middleClick(addButton, () => openBeside(null, projectFilter)); // (in the project listed, whatever the other pane's is)
  list.appendChild(add);
  for (const cat of CATEGORIES) {
    const items = all.filter((c) => placeOf(c) === cat.key);
    if (!items.length) continue;
    const collapsed = cat.foldable && collapsedCategories.has(cat.key);
    const li = document.createElement('li');
    li.className = `group ${cat.key}${collapsed ? ' collapsed' : ''}${cat.foldable ? ' foldable' : ''}`;
    li.innerHTML = '<div class="group-head"><span class="name"></span><span class="count"></span><span class="chev">▾</span></div><ul class="list"></ul>';
    li.querySelector<HTMLElement>('.group-head')!.dataset.place = `category ${cat.key}`;
    li.querySelector<HTMLElement>('.name')!.textContent = cat.label;
    li.querySelector<HTMLElement>('.count')!.textContent = String(items.length);
    if (cat.foldable) {
      li.querySelector<HTMLElement>('.group-head')!.onclick = () => {
        if (collapsedCategories.has(cat.key)) collapsedCategories.delete(cat.key); else collapsedCategories.add(cat.key);
        refreshConversations();
      };
    }
    const ul = li.querySelector<HTMLElement>('ul')!;
    for (const c of items) { const lead = leads.get(c); ul.appendChild(lead ? pairItem(lead.card, placeOf(c) ?? '') : conversationItem(c, current)); }
    list.appendChild(li);
  }
  if (!all.length) {
    const none = document.createElement('li');
    none.className = 'empty-note';
    none.textContent = projectFilter === ALL ? 'Aucune conversation.' : 'Aucune conversation dans ce projet.';
    list.appendChild(none);
  }
  if (before) moveCards(before);
}

/** Where the cards and the category titles are, to animate what a new list changes. */
function sidebarPlaces() {
  if (calm || !$('sidebar').classList.contains('front') || document.body.classList.contains('no-sidebar')) return null;
  const places: Places = new Map();
  for (const el of $('convList').querySelectorAll<HTMLElement>('.conv-card, .group-head')) {
    const r = el.getBoundingClientRect();
    if (r.height) places.set(el.dataset.place ?? '', { el, r });
  }
  return places.size ? places : null;
}
const CARD_MOVE = { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
/** The new list starts from where the old one was: moved, appearing, or fading out. */
function moveCards(before: Places) {
  const seen = new Set();
  for (const el of $('convList').querySelectorAll<HTMLElement>('.conv-card, .group-head')) {
    const r = el.getBoundingClientRect();
    if (!r.height) continue;
    seen.add(el.dataset.place);
    const old = before.get(el.dataset.place ?? '')?.r;
    if (!old) el.animate([{ opacity: 0, transform: 'scale(0.95)' }, { opacity: 1, transform: 'none' }], CARD_MOVE);
    else if (old.top !== r.top || old.left !== r.left) {
      el.animate([{ transform: `translate(${old.left - r.left}px, ${old.top - r.top}px)` }, { transform: 'none' }], CARD_MOVE);
    }
  }
  const pane = $('convPane');
  const box = pane.getBoundingClientRect();
  for (const [key, { el, r }] of before) {
    if (seen.has(key)) continue;
    el.classList.add('leaving');
    Object.assign(el.style, { top: `${r.top - box.top + pane.scrollTop}px`, left: `${r.left - box.left}px`, width: `${r.width}px`, height: `${r.height}px` });
    pane.appendChild(el);
    el.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(0.95)' }], { duration: 200, easing: 'ease-in' }).onfinish = () => el.remove();
  }
}

/** A new conversation in the default project (see defaultProject). */
const newConversationHere = (key = defaultProject()) => newConversationIn(key === OFF_KEY ? null : key);

/** A new conversation in a project folder, or outside any project (dir null). */
async function newConversationIn(dir: string | null, { keepText = false } = {}) {
  if (!leavePanel(dir ?? undefined)) return false;
  rememberScroll(); // (the conversation shown goes on in the background)
  // (only another project for the page of a new conversation: what is typed follows)
  const text = keepText ? input.value : '';
  if (keepText) {
    setInput('');
    await window.api.setDraft('');
  } else await flushDraft();
  const before = activeDir();
  try {
    if (dir === null) settings = await window.api.newOffProject();
    else if (dir !== settings.workspace) settings = await window.api.setWorkspace(dir);
    else settings = await window.api.reset();
  } catch (e) {
    $('status').textContent = errorText(e);
    return false;
  }
  renderSettings();
  setRunning(false); // a new conversation is idle
  if (activeDir() !== before) onWorkspaceChanged();
  else {
    clearTranscript();
    refreshConversations();
    refreshPromptBadge();
    refreshGauge();
  }
  setInput(text);
  if (text) noteDraft();
  input.focus();
  return true;
}

const CLOCK_ICON = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.6V8l2.3 1.5"/></svg>';

/** How many things wait for the user: approvals (orange), answers to read (blue, or red after an error). Asleep, nothing does: a clock in the same place. */
function fillPill(pill: HTMLElement, c: ConversationSummary) {
  if (c.approvals) {
    pill.textContent = String(c.approvals);
    pill.classList.add('warn');
    pill.title = c.approvals > 1 ? `${c.approvals} demandes en attente de votre réponse` : 'Une demande en attente de votre réponse';
  } else if (c.sleeping) {
    pill.innerHTML = CLOCK_ICON;
    pill.classList.add('clock');
    pill.title = 'En veille : attend la fin d’une tâche';
  } else if (c.unread) {
    pill.textContent = String(c.unread);
    pill.title = category(c) === 'failed' ? (c.unread > 1 ? `${c.unread} messages à consulter` : 'Un message à consulter')
      : c.unread > 1 ? `${c.unread} réponses à lire` : 'Une réponse à lire';
  } else pill.remove();
}

const TRASH_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9.5h6.6L12 4M6.8 6.8v4.4M9.2 6.8v4.4"/></svg>';
function conversationItem(c: ConversationSummary, current: string | null) {
  const li = document.createElement('li');
  li.className = `conv-card ${category(c)}`;
  li.dataset.place = c.id;
  li.dataset.project = projectOf(c);
  li.classList.toggle('active', c.id === current);
  li.innerHTML = '<div class="card-top"><span class="title"></span><span class="state"></span><span class="pill"></span><span class="card-actions"><button class="ren">✎</button><button class="del" title="Supprimer">' + TRASH_ICON + '</button></span></div><div class="card-meta"><span class="project"></span><span class="when"></span><span class="card-engine"></span></div>';
  li.querySelector<HTMLElement>('.title')!.textContent = c.title;
  li.querySelector<HTMLElement>('.title')!.dataset.conv = c.id;
  if (c.draft) { // (the card shows its prompt on hover, instead of the title in full)
    li.dataset.tip = c.draftText;
    li.dataset.tipSide = '';
  } else li.querySelector<HTMLElement>('.title')!.title = c.title;
  fillPill(li.querySelector<HTMLElement>('.pill')!, c);
  const project = li.querySelector<HTMLElement>('.project')!;
  project.innerHTML = `${projectGlyph(projectOf(c))} ${esc(projectLabel(projectOf(c) || ''))}`;
  project.title = c.offProject ? 'Conversation sans dossier de projet' : c.workspace || '';
  const group = modelGroups.find((g) => g.provider.id === (c.provider ?? firstServer()));
  li.querySelector<HTMLElement>('.card-engine')!.innerHTML = c.engine && c.engine !== 'local' ? engineIcon(c.engine) : groupIcon(group);
  li.querySelector<HTMLElement>('.card-engine')!.title = c.engine === 'claude' ? 'Modèle Claude' : c.engine === 'antigravity' ? 'Modèle Antigravity' : c.engine === 'notebook' ? 'Base de connaissances' : group?.name ? `Modèle ${group.name}` : 'Modèle local';
  const when = li.querySelector<HTMLElement>('.when')!;
  if (category(c) === 'busy' && c.workingSince) {
    when.dataset.since = String(c.workingSince);
    when.textContent = workTime(Date.now() - c.workingSince);
  } else when.textContent = relativeTime(c.updatedAt);
  li.onclick = () => goTo(c.id);
  // A click with the wheel, or the card dropped on one side of the chat: beside the one shown.
  middleClick(li, () => openBeside(c.id));
  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    if (li.classList.contains('editing') || !e.dataTransfer) return e.preventDefault();
    dragged = c.id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', c.title);
    hideTip();
  });
  li.addEventListener('dragend', () => { dragged = null; showDropZone(null); });
  li.querySelector<HTMLElement>('.ren')!.dataset.tip = renameTip();
  li.querySelector<HTMLElement>('.ren')!.onclick = (e) => { e.stopPropagation(); startRename(li, c); };
  li.querySelector<HTMLElement>('.title')!.ondblclick = (e) => { e.stopPropagation(); startRename(li, c); };
  li.querySelector<HTMLElement>('.del')!.onclick = (e) => { e.stopPropagation(); deleteConversation(c, current); };
  // Right click: this conversation's actions.
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeProjectMenu();
    const here = !split && c.id === current;
    const beside = split ? sideOf(otherPane(focused)) : 'right';
    showContextMenu(e.clientX, e.clientY, esc(c.title), [
      { glyph: 'left', label: split ? 'Remplacer la conversation de gauche' : 'Ouvrir à gauche', kbd: beside === 'left' ? 'clic molette' : '', disabled: here, run: () => openAside(c.id, 'left') },
      { glyph: 'right', label: split ? 'Remplacer la conversation de droite' : 'Ouvrir à droite', kbd: beside === 'right' ? 'clic molette' : '', disabled: here, run: () => openAside(c.id, 'right') },
      '-',
      { glyph: 'markRead', label: 'Marquer comme lue', disabled: !(c.unread || c.finished), run: () => window.api.markConversationsRead([c.id]) },
      { glyph: 'rename', label: 'Renommer', run: () => startRename(li, c) },
      '-',
      { glyph: 'trash', label: 'Supprimer…', danger: true, run: () => deleteConversation(c, current) },
    ]);
  });
  return li;
}

async function deleteConversation(c: ConversationSummary, current: string | null) {
  if (!confirm(c.offProject
    ? `Supprimer la conversation « ${c.title} » et les fichiers de son dossier ?`
    : `Supprimer la conversation « ${c.title} » ?`)) return;
  try {
    await window.api.deleteConversation(c.id);
  } catch (err) {
    alert(errorMessage(err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    return;
  }
  if (c.id === current) {
    settings = await window.api.getSettings();
    renderSettings();
    clearTranscript();
    setInput('');
    refreshTree();
  }
  refreshConversations();
}

function startRename(li: HTMLElement, c: ConversationSummary, span = li.querySelector<HTMLElement>('.title')!) {
  if (renaming) return;
  renaming = true;
  const inp = document.createElement('input');
  inp.className = 'rename';
  inp.value = c.title;
  inp.maxLength = 80;
  span.replaceWith(inp);
  li.classList.add('editing');
  inp.focus();
  inp.select();
  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    const title = inp.value.trim();
    if (save && title && title !== c.title) {
      try {
        await window.api.renameConversation(c.id, title);
      } catch (e) {
        $('status').textContent = errorText(e);
      }
    }
    renaming = false;
    inp.replaceWith(span);
    li.classList.remove('editing');
    refreshConversations();
  };
  inp.onclick = (e) => e.stopPropagation();
  inp.ondblclick = (e) => e.stopPropagation();
  inp.onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  inp.onblur = () => finish(true);
}

// Reading position of each conversation ('bottom': it follows what is being written).
// (its turn, and how far below its request: the turns before may not be drawn when it comes back)
const scrollPos = new Map<string, { turn: number; offset: number } | 'bottom'>();
function rememberScroll() {
  const key = settings.active?.session;
  if (!key) return;
  const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
  const turns = turnsDrawn(transcript);
  const at = Math.max(0, turns.findLastIndex((m) => m.offsetTop <= transcript.scrollTop));
  scrollPos.set(key, atBottom || !turns.length ? 'bottom' : { turn: (pasts.get(transcript)?.from ?? 0) + at, offset: transcript.scrollTop - turns[at].offsetTop });
}

/** Draws a session as it is now: transcript, answer being written, pending approvals, reading position. */
function showSession(view: SessionView) {
  replayTranscript(view.events);
  if (view.memory) renderMemory(view.memory);
  const p = view.partial;
  if (p) {
    if (!bubbles.has(p.id)) onEvent({ type: 'assistant_start', id: p.id }); // (the replay may have started it)
    if (p.thinking) onEvent({ type: 'delta', id: p.id, kind: 'thinking', text: p.thinking });
    if (p.text) onEvent({ type: 'delta', id: p.id, kind: 'text', text: p.text });
    const b = bubbles.get(p.id);
    if (b) {
      b.drawnBefore = true; // (written while another conversation was shown)
      // (its counters as they were, not from the pieces redrawn at once)
      b.pieces = p.pieces;
      b.thinkPieces = p.thinkPieces;
      if (p.firstAt) b.firstAt = performance.now() - Math.max(0, Date.now() - p.firstAt);
    }
  }
  modelStatus = view.running ? view.modelStatus : '';
  setRunning(Boolean(view.running), view.workingSince);
  if (view.askDraft) askDrafts.set(view.askDraft.key, view.askDraft);
  for (const req of view.approvals || []) onApproval(req);
  // A questionnaire left unanswered when the app was closed: asked again, where it was left.
  const lastAsk = view.events.findLast((e): e is EventOf<'action_start'> => e.type === 'action_start' && !e.agentId);
  // (Poney's harness only: Claude and Antigravity cannot be resumed from an action)
  if (!view.running && !view.approvals?.length && lastAsk?.tool === 'ask' && !external(view.settings.active?.choice ?? undefined) && !view.events.some((e) => e.type === 'action_end' && e.id === lastAsk.id && !e.agentId)) {
    void resumeFromAction(lastAsk.id, { ask: false });
  }
  setInput(view.draft || '');
  fitComposer(); // (its plan may be there or not: the position is that of the page at its final height)
  const pos = scrollPos.get(view.session);
  transcript.scrollTop = transcript.scrollHeight;
  if (!pos || pos === 'bottom') return;
  const from = pasts.get(transcript)?.from ?? 0;
  if (pos.turn < from) return void goToPast(pane, pos.turn, pos.offset);
  const m = turnsDrawn(transcript).at(pos.turn - from);
  if (m) transcript.scrollTop = m.offsetTop + pos.offset;
}

// Each conversation keeps the sub-agent its side panel showed: it leaves with it, and comes back when it is shown
// again. The files, diffs and web pages are the project's: the panel stays open from one of its conversations to
// another, and each project finds its tab again. (Not in a split view: the panel floats over a pane there.)
const keptAgents = new Map<string, number>(); // conversation -> its sub-agent
const projectPanels = new Map<string, Tab>(); // project folder -> the tab its panel showed when it was left
/** The panel of the conversation left for one of the folder `to`: kept, then closed if it is another project's. False: a file being edited stays (the user said so). */
function leavePanel(to: string | undefined): boolean {
  if (split) return true;
  const key = sessionOf(pane);
  const stays = to === activeDir() && !shownFile()?.owner; // (a conversation's private file goes with it)
  if (!stays && !leaveEditor(null)) return false;
  const agent = shownAgent();
  if (key) {
    if (agent !== null) keptAgents.set(key, agent);
    else keptAgents.delete(key);
  }
  // (a sub-agent does not follow to another conversation: the project's own tab shown before it does)
  const tab = agent === null ? shownTab() : recentTabs.find((t) => t.kind !== 'agent' && t.dir === activeDir() && visibleTabs().includes(t));
  if (tab) projectPanels.set(activeDir(), tab);
  else projectPanels.delete(activeDir());
  closeAgentPanel();
  if (liveBubble) closeLivePanel();
  if (stays) return true;
  closeViewer();
  closeBrowser();
  return true;
}
/** The panel the conversation shown had when it was left, else its project's. */
async function restorePanel(key: string) {
  if (split) return;
  const agent = keptAgents.get(key);
  if (agent !== undefined) return openAgentPanel(agent);
  const tab = projectPanels.get(activeDir());
  if (tab && !shownTab() && visibleTabs().includes(tab)) await showTab(tab);
}
/** A tab of a project no longer in view: the panel closes on it, and lists the tabs of those that are. */
function fitPanel() {
  if (browserShown() && shownPage && !visibleTabs().includes(shownPage)) closeBrowser();
  const file = shownFile();
  if (file && !visibleTabs().includes(file)) closeViewer();
  if (shownDiff && !visibleTabs().includes(shownDiff)) closeDiffPanel();
  const agent = shownAgentTab();
  if (agent && !visibleTabs().includes(agent)) closeAgentPanel();
  renderTabs();
}

async function openConversation(id: string) {
  setTextMode(false); // (a conversation chosen: back to it)
  const there = shownPanes().find((p) => sessionOf(p) === id);
  if (there) return void focusPane(there); // (already shown)
  return whileLoading(focused, () => loadConversation(id));
}
async function loadConversation(id: string) {
  if (!leavePanel(everyConversation.find((c) => c.id === id)?.workspace)) return false;
  rememberScroll(); // (the conversation shown goes on in the background)
  await flushDraft();
  let view;
  try {
    view = await window.api.openConversation(id);
  } catch (e) {
    $('status').textContent = errorText(e);
    return false;
  }
  const moved = view.settings.active?.cwd !== activeDir();
  settings = view.settings;
  renderSettings();
  if (moved) expanded.clear();
  refreshTree(); // (each conversation has its own private folder)
  showSession(view);
  void restorePanel(id);
  clearAlerts(id);
  rememberProject();
  refreshConversations();
  refreshPromptBadge();
  refreshGauge();
  input.focus();
  return true;
}

// ---------- the split view: two conversations side by side ----------
// A conversation opens beside the one shown (a click with the wheel on its card, or on
// « Nouvelle conversation »; its card's menu; the card dropped on one side of the chat),
// each pane with its own input. Two shown, a card dropped on one replaces it. Their two
// titles are at the top of the window, each with its ✕; in the sidebar, the two make one
// card until one is closed. The side panels float over one pane instead of taking room.
type Side = 'left' | 'right';
let leftPane = panes[0];
let splitAt = 0.5; // the left pane's share of the room
let panelSide: Side = 'right'; // the pane the side panels float over
let panelPlaced = false; // (put there by the user: it stays)
let dragged: string | null = null; // the conversation whose card is dragged
let draggedFile: string | null = null; // the file of the tree dragged
let panelTarget: Pane | null = null; // (the pane a side panel about to open goes over)
const chats = $('chats');
const sideOf = (p: Pane): Side => (p === leftPane ? 'left' : 'right');
const paneAt = (side: Side) => (side === 'left' ? leftPane : otherPane(leftPane));

/** A click with the wheel (no scrolling cursor on the way). */
function middleClick(el: HTMLElement, run: () => unknown) {
  el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  el.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    run();
  });
}

/** The pane the user works in: its input, its model, the files of its project. */
function focusPane(p: Pane) {
  if (p === focused || !split) return;
  inPane(focused, rememberScroll);
  usePane(p);
  focused = p;
  for (const x of panes) x.root.classList.toggle('focused', x === p);
  renderSettings();
  renderConvHead();
  void refreshConversations(); // (its row of the pair's card, in bold)
  refreshPromptBadge();
  refreshGauge();
}

/** Beside the conversation shown: in a second pane, or in place of the other one. */
const openBeside = (id: string | null, project?: string) => (split ? openAside(id, sideOf(otherPane(focused)), project) : openAside(id, 'right', project));

/** A conversation (null: a new one, in this project or the default one) in the pane on that side, a second pane if there is one. */
async function openAside(id: string | null, side: Side, project?: string) {
  const open = () => (id !== null ? openConversation(id) : project && project !== ALL ? newConversationHere(project) : newConversationHere());
  if (split) {
    focusPane(paneAt(side));
    return open();
  }
  if (id !== null && id === sessionOf(focused)) return;
  const kept = focused;
  rememberScroll();
  await flushDraft();
  await window.api.split();
  const fresh = otherPane(kept);
  fresh.active = { ...settings.active, session: null, started: false };
  leftPane = side === 'left' ? fresh : kept;
  setSplit(true);
  focused = kept; // (focusPane works from the one shown)
  focusPane(fresh);
  if (!(await open())) await closePane(fresh);
}

/**
 * A pane closed: the other one takes the whole room, and the conversation goes back to the
 * sidebar as a card of its own. keepPair: the pair is only put aside (its card shows it again).
 */
// (while a pane closes: the list, refreshed meanwhile, would see two panes and no pair shown, and make the pair again)
let closingPane = false;
async function closePane(p: Pane, { keepPair = false } = {}) {
  if (!split) return;
  closingPane = true;
  try {
    await closeThePane(p, keepPair);
  } finally {
    closingPane = false;
  }
}
async function closeThePane(p: Pane, keepPair: boolean) {
  if (!keepPair) pairs = pairs.filter((x) => x !== shownPair);
  shownPair = null;
  savePairs();
  const keep = otherPane(p);
  await inPane(p, () => { rememberScroll(); return flushDraft(); });
  focusPane(keep);
  settings = await window.api.unsplit(sessionOf(keep));
  inPane(p, () => {
    clearTranscript();
    setRunning(false);
    setInput('');
    $('status').textContent = '';
  });
  p.active = null;
  setSplit(false);
  renderSettings();
  refreshConversations();
}

function setSplit(on: boolean) {
  split = on;
  document.body.classList.toggle('split', on);
  for (const p of panes) {
    p.root.classList.toggle('hidden', !on && p !== focused);
    p.root.classList.toggle('focused', on && p === focused);
  }
  splitDivider.classList.toggle('hidden', !on);
  leftPane.root.style.order = '0';
  otherPane(leftPane).root.style.order = '2';
  panelPlaced = false;
  applySplitAt();
  renderConvHead();
}

function applySplitAt() {
  leftPane.root.style.flexGrow = split ? String(splitAt) : '';
  otherPane(leftPane).root.style.flexGrow = split ? String(1 - splitAt) : '';
}
// The divider moves the room between the two (a double click shares it again).
splitDivider.addEventListener('pointerdown', (down) => {
  if (down.button) return;
  down.preventDefault();
  splitDivider.setPointerCapture(down.pointerId);
  splitDivider.classList.add('dragging');
  const move = (e: PointerEvent) => {
    const box = chats.getBoundingClientRect();
    const min = Math.min(0.45, 340 / box.width);
    splitAt = Math.max(min, Math.min(1 - min, (e.clientX - box.left) / box.width));
    applySplitAt();
  };
  const up = () => {
    splitDivider.removeEventListener('pointermove', move);
    splitDivider.classList.remove('dragging');
    syncPair(); // (its share is kept with the pair)
  };
  splitDivider.addEventListener('pointermove', move);
  splitDivider.addEventListener('pointerup', up, { once: true });
  splitDivider.addEventListener('pointercancel', up, { once: true });
});
splitDivider.ondblclick = () => { splitAt = 0.5; applySplitAt(); syncPair(); };

// The two titles, at the top of the window above their panes.
const splitHeads = new Map(panes.map((p) => {
  const head = $('splitHeads').appendChild(div('conv-head split-head', '<span class="head-project"></span><span class="head-title"></span><button class="head-rename hidden" type="button">✎</button><button class="head-settings" type="button" aria-label="Paramètres de la conversation"></button><button class="head-close" type="button" aria-label="Fermer">✕</button>'));
  const settingsBtn = head.querySelector<HTMLElement>('.head-settings')!;
  settingsBtn.innerHTML = $('convSettingsBtn').querySelector('svg')!.outerHTML;
  settingsBtn.dataset.tip = 'Étapes et prompt système de cette conversation';
  settingsBtn.onclick = (e) => { e.stopPropagation(); focusPane(p); openConvSettings(); };
  head.querySelector<HTMLElement>('.head-close')!.dataset.tip = 'Fermer cette conversation (elle continue en arrière-plan)';
  head.querySelector<HTMLElement>('.head-close')!.onclick = (e) => { e.stopPropagation(); closePane(p); };
  head.addEventListener('mousedown', () => focusPane(p));
  head.querySelector<HTMLElement>('.head-title')!.ondblclick = () => { focusPane(p); renameCurrent(); };
  const rename = head.querySelector<HTMLElement>('.head-rename')!;
  rename.dataset.tip = renameTip();
  rename.onclick = (e) => { e.stopPropagation(); focusPane(p); renameCurrent(); };
  return [p, head];
}));
const splitHead = (p: Pane) => splitHeads.get(p)!;
/** A pane's title, or none before they are made (they come in the order of the panes). */
function headOf(p: Pane) {
  return [...document.querySelectorAll<HTMLElement>('.split-head')].at(panes.indexOf(p));
}
function renderSplitHeads() {
  for (const p of panes) {
    inPane(p, () => fillHead(splitHead(p)));
    splitHead(p).classList.toggle('focused', p === focused);
    splitHead(p).querySelector('.head-rename')!.classList.toggle('hidden', !lastConversations.some((x) => x.id === sessionOf(p)));
  }
  placeHeads();
}
/** Each title centered above its pane, between the buttons of the bar. */
function placeHeads() {
  if (!split) return;
  const bar = topbar.getBoundingClientRect();
  const lo = document.querySelector<HTMLElement>('.brand')!.getBoundingClientRect().right + 14;
  const hi = $('settingsBtn').getBoundingClientRect().left - 14;
  for (const p of panes) {
    const head = splitHead(p);
    const r = p.root.getBoundingClientRect();
    const a = Math.max(r.left + 10, lo);
    const b = Math.min(r.right - 10, hi);
    head.style.maxWidth = `${Math.max(0, b - a)}px`;
    const w = head.offsetWidth;
    head.style.left = `${Math.max(a, Math.min(b - w, r.left + r.width / 2 - w / 2)) - bar.left}px`;
  }
}

/** The card of the two conversations side by side: left, then right; a click goes to one. */
// ---------- pairs: conversations side by side, kept (and saved) until one of them is closed ----------
// The split view shows one pair. A plain click elsewhere puts it aside (one pane again);
// its card shows it again. A click with the wheel replaces the other pane: the pair changes.
let pairs: ConversationPair[] = [];
let shownPair: ConversationPair | null = null;
type PairCard = { pair: ConversationPair; members: (ConversationSummary | undefined)[] };
const samePair = (x: ConversationPair, a: string, b: string) => (x.left === a && x.right === b) || (x.left === b && x.right === a);
const pairOf = (id: string) => pairs.find((x) => x.left === id || x.right === id);
const savePairs = () => { window.api.setPairs(pairs, shownPair?.left ?? null).catch(() => {}); };

/** The pair shown follows the panes: one replaced, it changes; another pair that had one of them comes apart. */
function syncPair() {
  if (!split || closingPane) return;
  const left = sessionOf(leftPane);
  const right = sessionOf(otherPane(leftPane));
  if (!left || !right) return;
  const before = JSON.stringify([pairs, shownPair?.left]);
  shownPair ??= pairs.find((x) => samePair(x, left, right)) ?? null;
  if (!shownPair) pairs.push(shownPair = { left, right, at: splitAt });
  Object.assign(shownPair, { left, right, at: splitAt });
  pairs = pairs.filter((x) => x === shownPair || ![x.left, x.right].some((id) => id === left || id === right));
  if (JSON.stringify([pairs, shownPair.left]) !== before) savePairs();
}

/** One pane again, the pair shown kept for its card (the pane worked in stays). */
const putPairAside = () => closePane(otherPane(focused), { keepPair: true });

/** A pair in the split view (the one shown before put aside), the pane of `focusOn` worked in. */
async function showPair(pr: ConversationPair, focusOn?: string) {
  await putPairAside();
  // (one of them cannot be opened: the pair comes apart, and the other one shows alone)
  const breakUp = () => { pairs = pairs.filter((x) => x !== pr); savePairs(); refreshConversations(); };
  if ((await openConversation(pr.left)) === false) {
    breakUp();
    await openConversation(pr.right);
    return;
  }
  splitAt = pr.at;
  await openAside(pr.right, 'right');
  if (!split) return breakUp();
  if (focusOn === pr.left) focusPane(leftPane);
}

/** A conversation from its card (or a notification): with its pair if it has one; else alone, the pair shown put aside. */
async function goTo(id: string) {
  const pr = pairOf(id);
  if (pr && pr !== shownPair) return showPair(pr, id);
  if (split && !shownPanes().some((p) => sessionOf(p) === id)) await putPairAside();
  return openConversation(id);
}

/** The projects of a pair, left then right (a new conversation's, of its pane). */
function projectsOf({ pair: pr, members }: PairCard) {
  const ids = [pr.left, pr.right];
  return [...new Set(members.flatMap((c, i) => {
    if (c) return [projectOf(c)];
    const p = shownPanes().find((x) => sessionOf(x) === ids[i]);
    return p ? [inPane(p, () => (offMode() ? OFF_KEY : activeDir()))] : [];
  }))];
}

function pairItem({ pair: pr, members }: PairCard, cat: string) {
  const shown = pr === shownPair;
  const li = document.createElement('li');
  li.className = `conv-card pair${shown ? ' active' : ''} ${cat}`;
  li.dataset.place = shown ? 'pair' : `pair ${pr.left}`;
  const sides: [Side, ConversationSummary | undefined, string][] = [['left', members[0], pr.left], ['right', members[1], pr.right]];
  for (const [side, c, id] of sides) {
    const row = li.appendChild(div(`card-top pair-row${c ? ` ${category(c)}` : ''}${shown && paneAt(side) === focused ? ' focused' : ''}`, `<span class="pair-side ${side}"></span><span class="title"></span><span class="state"></span><span class="pill"></span>`));
    const title = row.querySelector<HTMLElement>('.title')!;
    title.textContent = c?.title ?? 'Nouvelle conversation';
    title.title = title.textContent;
    if (c) {
      title.dataset.conv = c.id;
      fillPill(row.querySelector<HTMLElement>('.pill')!, c);
    } else row.querySelector<HTMLElement>('.pill')!.remove();
    row.onclick = () => (shown ? focusPane(paneAt(side)) : showPair(pr, id));
  }
  const meta = li.appendChild(div('card-meta', '<span class="project"></span><span class="when"></span>'));
  const projects = projectsOf({ pair: pr, members });
  meta.querySelector<HTMLElement>('.project')!.innerHTML = projects.map((k) => `${projectGlyph(k)} ${esc(projectLabel(k || ''))}`).join(' · ');
  const latest = Math.max(...members.map((c) => c?.updatedAt ?? 0));
  meta.querySelector<HTMLElement>('.when')!.textContent = latest ? relativeTime(latest) : '';
  li.dataset.tip = shown ? 'Côte à côte : fermez l’une des deux pour les séparer' : 'Côte à côte : un clic les affiche ensemble';
  li.dataset.tipSide = '';
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeProjectMenu();
    const name = (c?: ConversationSummary) => `« ${c?.title ?? 'Nouvelle conversation'} »`;
    const read: MenuItem = { glyph: 'markRead', label: 'Marquer comme lues', disabled: !members.some((c) => c && (c.unread || c.finished)), run: () => window.api.markConversationsRead(members.flatMap((c) => (c ? [c.id] : []))) };
    showContextMenu(e.clientX, e.clientY, 'Côte à côte', shown ? [
      read,
      '-',
      { glyph: 'close', label: `Fermer ${name(members[0])}`, run: () => closePane(paneAt('left')) },
      { glyph: 'close', label: `Fermer ${name(members[1])}`, run: () => closePane(paneAt('right')) },
    ] : [
      { glyph: 'left', label: 'Afficher côte à côte', run: () => showPair(pr) },
      read,
      '-',
      { glyph: 'close', label: 'Séparer', run: () => { pairs = pairs.filter((x) => x !== pr); savePairs(); refreshConversations(); } },
    ]);
  });
  return li;
}

// A card dragged over the chat: the side it would open on (one pane: a half of it; two: the pane under it, replaced).
function dropSide(e: DragEvent): Side {
  const box = (split ? splitDivider : chats).getBoundingClientRect();
  return e.clientX < box.left + box.width / 2 ? 'left' : 'right';
}
function showDropZone(side: Side | null) {
  const zone = $('dropZone');
  zone.classList.toggle('shown', Boolean(side));
  if (!side) return;
  const box = chats.getBoundingClientRect();
  const whole = draggedFile && !split; // (one pane: the file opens beside it)
  const r = split ? paneAt(side).root.getBoundingClientRect() : whole ? box : { left: box.left + (side === 'left' ? 0 : box.width / 2), width: box.width / 2 };
  zone.style.left = `${r.left - box.left}px`;
  zone.style.width = `${r.width}px`;
  const title = split ? lastConversations.find((c) => c.id === sessionOf(paneAt(side)))?.title : null;
  zone.querySelector<HTMLElement>('span')!.textContent = draggedFile ? (split ? `Ouvrir le fichier sur « ${title ?? 'Nouvelle conversation'} »` : 'Ouvrir le fichier')
    : split ? `Remplacer « ${title ?? 'Nouvelle conversation'} »` : side === 'left' ? 'Ouvrir à gauche' : 'Ouvrir à droite';
}
chats.addEventListener('dragover', (e) => {
  if (draggedFile) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    return showDropZone(dropSide(e));
  }
  if (!dragged || (!split && dragged === sessionOf(focused)) || (split && dragged === sessionOf(paneAt(dropSide(e))))) return showDropZone(null);
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  showDropZone(dropSide(e));
});
chats.addEventListener('dragleave', (e) => { if (!(e.relatedTarget instanceof Node && chats.contains(e.relatedTarget))) showDropZone(null); });
chats.addEventListener('drop', (e) => {
  e.preventDefault();
  showDropZone(null);
  const id = dragged;
  const file = draggedFile;
  dragged = draggedFile = null;
  if (id) openAside(id, dropSide(e));
  else if (file) openFile(file, { over: paneAt(dropSide(e)) });
});

// The side panels, in a split view: over one pane, the one not focused when they open, the
// one of the project of the file they show, or the one they were dragged over (by their head).
const SIDE_PANELS = ['viewer', 'agentPanel', 'diffPanel', 'livePanel', 'browserPanel'].map((id) => $(id));
const layout = document.querySelector<HTMLElement>('.layout')!;
function placePanels() {
  if (!split) return;
  const box = layout.getBoundingClientRect();
  const r = paneAt(panelSide).root.getBoundingClientRect();
  layout.style.setProperty('--panel-left', `${r.left - box.left}px`);
  layout.style.setProperty('--panel-width', `${r.width}px`);
}
let panelsOpen = false;
const watchPanels = new MutationObserver(() => {
  const open = SIDE_PANELS.some((el) => !el.classList.contains('hidden'));
  if (open && !panelsOpen && split && (panelTarget || !panelPlaced)) {
    panelSide = sideOf(panelTarget ?? otherPane(focused));
    for (const el of SIDE_PANELS) el.classList.add('placing'); // (where it opens: no slide from elsewhere)
    placePanels();
    requestAnimationFrame(() => { for (const el of SIDE_PANELS) el.classList.remove('placing'); });
  }
  panelsOpen = open;
  $('panelBtn').setAttribute('aria-pressed', String(open));
  panelTarget = null;
});
// The top bar's button is the only way to close or open the panel itself: it comes back on what it showed.
let recentTabs: Tab[] = []; // (the tabs shown, of any kind, the last one first)
function togglePanel() {
  if (inTextMode()) return; // (no panel there)
  if (SIDE_PANELS.some((el) => !el.classList.contains('hidden'))) {
    closeViewer();
    if (shownFile()) return; // (a file being edited stays: the user said so)
    closeAgentPanel();
    if (liveBubble) closeLivePanel();
    return closeBrowser();
  }
  const tabs = visibleTabs();
  const recent = recentTabs.filter((t) => tabs.includes(t));
  const last = recent.find((t) => t.dir === panelDir()) ?? recent[0] ?? tabs.find((t) => t.dir === panelDir()) ?? tabs[0];
  if (last) void showTab(last);
  else openBrowser(); // (nothing yet: a blank page, whose address bar opens files too)
}
$<HTMLButtonElement>('panelBtn').onclick = togglePanel;
/** A side panel opening (or open) over this pane. */
function panelOver(p: Pane) {
  if (!split) return;
  if (!panelsOpen) {
    panelTarget = p;
    return;
  }
  panelPlaced = true;
  if (sideOf(p) === panelSide) return;
  panelSide = sideOf(p);
  placePanels();
}
/** The pane whose project the Files and Git sections show: the other one if both are there (the focused one stays free), none if neither. */
function paneOfFolder() {
  if (!split) return null;
  const dir = viewDir();
  const other = otherPane(focused);
  if (inPane(other, activeDir) === dir) return other;
  return inPane(focused, activeDir) === dir ? focused : null;
}
/** The pane a file's panel goes over: not the conversation of its project (the file is seen beside it); with both there, the one not worked in. */
function paneForFile() {
  const owner = paneOfFolder();
  if (!owner || inPane(otherPane(owner), activeDir) === viewDir()) return otherPane(focused);
  return otherPane(owner);
}
for (const el of SIDE_PANELS) {
  watchPanels.observe(el, { attributes: true, attributeFilter: ['class'] });
  el.querySelector<HTMLElement>('.viewer-head')!.addEventListener('pointerdown', (down) => {
    if (!split || down.button || (down.target as HTMLElement).closest('button, input, select, a')) return;
    const from = parseFloat(layout.style.getPropertyValue('--panel-left')) || 0;
    let moving = false;
    const move = (e: PointerEvent) => {
      const dx = e.clientX - down.clientX;
      if (!moving && Math.abs(dx) < 5) return;
      if (!moving) window.getSelection()?.removeAllRanges(); // (the press began one)
      moving = true;
      el.classList.add('dragging');
      document.body.classList.add('panel-dragging');
      el.style.left = `${from + dx}px`;
    };
    const up = (e: PointerEvent) => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      if (!moving) return;
      document.body.classList.remove('panel-dragging');
      const r = splitDivider.getBoundingClientRect();
      panelSide = e.clientX < r.left + r.width / 2 ? 'left' : 'right';
      panelPlaced = true;
      placePanels();
      void el.offsetWidth;
      el.classList.remove('dragging');
      el.style.left = ''; // (it slides from where it was let go)
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });
}
for (const el of [...panes.map((p) => p.root), topbar]) new ResizeObserver(() => { placePanels(); placeHeads(); }).observe(el);

// ---------- file tree ----------
const expanded = new Set<string>(); // expanded directory paths
let openPath: string | null = null;

async function renderDir(rel: string, ul: HTMLElement) {
  let entries;
  try {
    entries = await window.api.listFiles(rel);
  } catch {
    ul.innerHTML = '<li class="node muted">illisible</li>';
    return;
  }
  ul.innerHTML = '';
  for (const e of entries) {
    const li = document.createElement('li');
    const node = div(`node${e.ignored ? ' ignored' : ''}${e.path === openPath ? ' active' : ''}${treeStates[e.path] ? ` gs-${treeStates[e.path]}` : ''}`);
    node.dataset.path = e.path;
    node.innerHTML = `<span class="caret">${e.dir ? (expanded.has(e.path) ? '▾' : '▸') : ''}</span>${e.scratch ? privateFolderIconSvg() : e.dir ? folderIconSvg(expanded.has(e.path)) : fileIconSvg(e.name)}<span class="name"></span>`;
    node.querySelector<HTMLElement>('.name')!.textContent = e.name;
    node.title = e.scratch ? 'Dossier privé de la conversation, hors du projet et de Git' : e.path;
    if (e.scratch) node.classList.add('scratch');
    li.appendChild(node);
    if (e.dir) {
      const sub = document.createElement('ul');
      li.appendChild(sub);
      if (expanded.has(e.path)) await renderDir(e.path, sub);
      node.onclick = async () => {
        if (expanded.has(e.path)) {
          expanded.delete(e.path);
          sub.innerHTML = '';
        } else {
          expanded.add(e.path);
          await renderDir(e.path, sub);
        }
        node.querySelector<HTMLElement>('.caret')!.textContent = expanded.has(e.path) ? '▾' : '▸';
      };
      if (!e.scratch) {
        node.draggable = true; // (into another folder of the tree)
        node.addEventListener('dragstart', (ev) => {
          draggedEntry = e.path;
          ev.dataTransfer?.setData('text/plain', e.path);
        });
        node.addEventListener('dragend', () => { draggedEntry = null; markDrop(null, false); });
      }
      if (!e.scratch) node.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation(); // (not the sidebar's menu)
        showContextMenu(ev.clientX, ev.clientY, esc(e.name), [
          { glyph: 'newFile', label: 'Nouveau fichier', run: () => newFileIn(e.path) },
          { glyph: 'newFolder', label: 'Nouveau dossier', run: () => newFolderIn(e.path) },
          '-',
          { glyph: 'rename', label: 'Renommer…', run: () => startFileRename(node.querySelector<HTMLElement>('.name')!, e.path, null) },
          { glyph: 'reveal', label: `Afficher dans ${FILE_MANAGER}`, run: () => window.api.revealFile(e.path) },
          '-',
          { glyph: 'trash', label: 'Mettre à la corbeille', danger: true, run: () => trashFile(e.path) },
        ]);
      });
    } else {
      node.onclick = () => openFile(e.path);
      node.addEventListener('auxclick', (ev) => { if (ev.button === 1) openFile(e.path, { tab: true }); });
      node.ondblclick = () => startFileRename(node.querySelector<HTMLElement>('.name')!, e.path, null);
      node.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation(); // (not the sidebar's menu)
        showContextMenu(ev.clientX, ev.clientY, esc(e.name), [
          { glyph: 'open', label: 'Ouvrir', run: () => openFile(e.path) },
          { glyph: 'openWith', label: 'Ouvrir avec…', run: () => openWithMenu(e.path, null, ev.clientX, ev.clientY) },
          { glyph: 'edit', label: 'Modifier', run: () => openFile(e.path, { edit: true }) },
          '-',
          { glyph: 'newFile', label: 'Nouveau fichier à côté', run: () => newFileIn(e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '.') },
          '-',
          { glyph: 'rename', label: 'Renommer…', run: () => startFileRename(node.querySelector<HTMLElement>('.name')!, e.path, null) },
          { glyph: 'reveal', label: `Afficher dans ${FILE_MANAGER}`, run: () => window.api.revealFile(e.path) },
          '-',
          { glyph: 'trash', label: 'Mettre à la corbeille', danger: true, run: () => trashFile(e.path) },
        ]);
      });
      // (dropped on a pane of the conversations: the file opens over it)
      node.draggable = true;
      node.addEventListener('dragstart', (ev) => {
        draggedFile = draggedEntry = e.path;
        ev.dataTransfer?.setData('text/plain', e.path);
      });
      node.addEventListener('dragend', () => { draggedFile = draggedEntry = null; showDropZone(null); markDrop(null, false); });
    }
    ul.appendChild(li);
  }
  if (!entries.length && rel === '.') ul.innerHTML = '<li class="node muted">Dossier vide</li>';
}

/** A new file in a folder of the tree: named at once in the tree, and open in the viewer to be written. */
async function newFileIn(dir: string) {
  let rel: string;
  try { rel = await window.api.makeFile(dir); } catch (e) { return alert(errorText(e)); }
  if (dir !== '.') expanded.add(dir);
  await refreshTree();
  await openFile(rel, { edit: true });
  const name = $('fileTree').querySelector<HTMLElement>(`.node[data-path="${CSS.escape(rel)}"] .name`);
  if (name) startFileRename(name, rel, null);
}
/** A new folder in a folder of the tree, shown and named at once. */
async function newFolderIn(dir: string) {
  let rel: string;
  try { rel = await window.api.makeFolder(dir); } catch (e) { return alert(errorText(e)); }
  if (dir !== '.') expanded.add(dir);
  await refreshTree();
  const name = $('fileTree').querySelector<HTMLElement>(`.node[data-path="${CSS.escape(rel)}"] .name`);
  if (name) startFileRename(name, rel, null);
}
// The panel's own menu, outside its files: the project's folder.
$('filesPane').addEventListener('contextmenu', (ev) => {
  ev.preventDefault();
  ev.stopPropagation(); // (not the sidebar's menu)
  if (!viewDir()) return;
  showContextMenu(ev.clientX, ev.clientY, null, [
    { glyph: 'newFile', label: 'Nouveau fichier', run: () => newFileIn('.') },
    { glyph: 'newFolder', label: 'Nouveau dossier', run: () => newFolderIn('.') },
    { glyph: 'reveal', label: `Ouvrir le dossier ${viewOff() ? 'de la conversation' : 'du projet'} dans ${FILE_MANAGER}`, run: () => window.api.openFileExternal('.') },
  ]);
});

// ---------- dropped on the files panel: into the project ----------
// An image of an answer is copied there, files of the Finder are moved there: into the folder
// dropped on (or the one of the file dropped on), else at the root of the folder shown.
const filesPane = $('filesPane');
const dropFolder = (e: DragEvent) => {
  const node = e.target instanceof Element ? e.target.closest<HTMLElement>('#fileTree .node[data-path]') : null;
  if (!node?.dataset.path) return { node: null, dir: '.' };
  const isDir = Boolean(node.parentElement?.querySelector(':scope > ul'));
  const dir = isDir ? node.dataset.path : node.dataset.path.includes('/') ? node.dataset.path.slice(0, node.dataset.path.lastIndexOf('/')) : '.';
  const target = isDir ? node : dir === '.' ? null : filesPane.querySelector<HTMLElement>(`#fileTree .node[data-path="${CSS.escape(dir)}"]`);
  return { node: target, dir };
};
const fromFinder = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes('Files')) && !draggedFile;
function markDrop(node: HTMLElement | null, on: boolean) {
  filesPane.querySelectorAll('.drop-target').forEach((n) => n.classList.remove('drop-target'));
  filesPane.classList.toggle('drop-root', on && !node);
  if (on && node) node.classList.add('drop-target');
}
let draggedEntry: string | null = null; // a file or folder of the tree dragged: moved into another folder
const parentOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.');
/** Where a file of the tree can go: not where it is, nor into itself. */
const movesTo = (entry: string, dir: string) => dir !== parentOf(entry) && dir !== entry && !dir.startsWith(`${entry}/`);
filesPane.addEventListener('dragover', (e) => {
  if (!viewDir()) return;
  if (draggedEntry) {
    const { node, dir } = dropFolder(e);
    if (!movesTo(draggedEntry, dir)) return markDrop(null, false);
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    return markDrop(node, true);
  }
  if (!draggedImage && !fromFinder(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = draggedImage ? 'copy' : 'move';
  markDrop(dropFolder(e).node, true);
});
/** A file or folder of the tree moved into another folder: its open tabs follow it. */
async function moveEntry(entry: string, dir: string) {
  if (await window.api.projectBusy().catch(() => false)
    && !confirm(`${BUSY} : déplacer « ${entry.split('/').pop()} » peut gêner son travail. Déplacer quand même ?`)) return;
  try {
    const [to] = await window.api.moveFiles([entry], dir);
    if (!to) return;
    const moved = (p: string) => (p === entry ? to : p.startsWith(`${entry}/`) ? to + p.slice(entry.length) : p);
    for (const t of viewerTabs) if (t.dir === viewDir()) t.path = moved(t.path);
    if (openPath && openDir === viewDir() && moved(openPath) !== openPath) {
      openPath = moved(openPath);
      openFile(openPath, { keepScroll: true });
    }
    if (dir !== '.') expanded.add(dir);
    renderTabs();
    await refreshTree();
  } catch (err) {
    alert(errorText(err));
  }
}
filesPane.addEventListener('dragleave', (e) => { if (!(e.relatedTarget instanceof Node && filesPane.contains(e.relatedTarget))) markDrop(null, false); });
filesPane.addEventListener('drop', async (e) => {
  if (viewDir() && draggedEntry) {
    const entry = draggedEntry;
    draggedEntry = draggedFile = null;
    const { dir } = dropFolder(e);
    markDrop(null, false);
    if (!movesTo(entry, dir)) return;
    e.preventDefault();
    return moveEntry(entry, dir);
  }
  if (!viewDir() || (!draggedImage && !fromFinder(e))) return;
  e.preventDefault();
  markDrop(null, false);
  const { dir } = dropFolder(e);
  const image = draggedImage;
  draggedImage = null;
  try {
    const added = image ? await window.api.imageInto(image, dir)
      : await window.api.moveInto([...(e.dataTransfer?.files ?? [])].map((f) => window.api.pathOf(f)).filter(Boolean), dir);
    if (dir !== '.') expanded.add(dir);
    await refreshTree();
    $('status').textContent = added.length ? `${image ? 'Image enregistrée' : added.length > 1 ? 'Fichiers déplacés' : 'Fichier déplacé'} dans le projet : ${added.join(', ')}` : '';
  } catch (err) {
    $('status').textContent = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err);
  }
});

let treeRefresh: ReturnType<typeof setTimeout> | undefined;
let treeStates: FileStates = {}; // the git state of each path, for its color
async function refreshTree() {
  if (document.querySelector('#fileTree .rename-file')) return; // (a name being typed: drawn again after)
  listedDir = viewDir();
  renderFilesHead();
  refreshGit();
  refreshScripts();
  if (!viewDir()) {
    $('fileTree').innerHTML = '';
    return;
  }
  treeStates = viewOff() ? {} : await window.api.gitFileStates().catch(() => ({}));
  for (const t of viewerTabs) if (t.dir === listedDir) t.state = treeStates[t.path];
  renderTabs();
  await renderDir('.', $('fileTree'));
}
$<HTMLButtonElement>('refreshFiles').onclick = () => filesSection === 'git' ? refreshGit({ force: true }) : filesSection === 'scripts' ? refreshScripts() : refreshTree();

// ---------- the sections of the second card: the files and Git ----------
function renderFilesHead() {
  const git = filesSection === 'git';
  const root = $('filesRoot');
  const line = root.querySelector<HTMLElement>('.files-root-line')!;
  root.classList.toggle('branch', git);
  $('revealRoot').classList.toggle('hidden', git || viewOff() || !viewDir());
  // (on Git, the branch is a picker beside the section's: switch to another, or start a new one)
  const picker = $<HTMLButtonElement>('branchPicker');
  picker.classList.toggle('hidden', !(git && gitState?.repo));
  if (git && gitState?.repo) {
    picker.innerHTML = `${BRANCH_ICON}<span class="branch-name"></span>${CHEVRON}`;
    picker.querySelector<HTMLElement>('.branch-name')!.textContent = gitState.branch || 'Tête détachée';
    picker.dataset.tip = `${gitState.branch || 'Tête détachée'} : changer de branche, ou en créer une`;
  } else closeBranchMenu();
  line.textContent = git || viewOff() ? '' : `\u200e${shortPath(viewDir())}`; // (the mark keeps ~ first: the line is right to left, to cut from the left)
  line.title = git ? '' : viewDir();
}
$<HTMLButtonElement>('branchPicker').onclick = (e) => { e.stopPropagation(); toggleBranchMenu(); };

// The branches: those here, then those only on the remote (switching to one brings it here),
// and a new one, made from where the project stands.
function closeBranchMenu() {
  $('branchMenu').classList.add('hidden');
  $('branchPicker').classList.remove('open');
}
async function toggleBranchMenu() {
  const menu = $('branchMenu');
  if (!menu.classList.contains('hidden')) return closeBranchMenu();
  menu.replaceChildren(div('pm-row muted', 'Chargement…'));
  menu.classList.remove('hidden');
  $('branchPicker').classList.add('open');
  const branches = await window.api.gitBranches().catch(() => null);
  if (menu.classList.contains('hidden')) return;
  if (!branches) return menu.replaceChildren(div('pm-row muted', 'Branches illisibles.'));
  const rows: HTMLElement[] = [];
  const row = (name: string, remote: boolean) => {
    const r = div(`pm-row${name === branches.current ? ' selected' : ''}`);
    r.innerHTML = '<span class="pm-name"></span>';
    r.querySelector<HTMLElement>('.pm-name')!.textContent = name;
    r.dataset.tip = remote ? `${name} : sur le dépôt distant, elle sera récupérée ici` : name;
    r.onclick = () => name === branches.current ? closeBranchMenu() : changeBranch(() => window.api.gitSwitch(name));
    return r;
  };
  rows.push(...branches.local.map((name) => row(name, false)));
  if (branches.remote.length) rows.push(div('pm-head', 'Sur le dépôt distant'), ...branches.remote.map((name) => row(name, true)));
  const add = div('pm-row branch-new', '<span class="pm-icon">＋</span><span class="pm-name">Nouvelle branche…</span>');
  add.onclick = () => {
    const form = document.createElement('form');
    form.className = 'branch-form';
    form.innerHTML = '<input class="rename" maxlength="200" placeholder="nom-de-la-branche" spellcheck="false" autocomplete="off">';
    const input = form.querySelector('input')!;
    form.onsubmit = (e) => {
      e.preventDefault();
      if (input.value.trim()) changeBranch(() => window.api.gitCreateBranch(input.value.trim()));
    };
    add.replaceWith(form);
    input.focus();
  };
  rows.push(add);
  menu.replaceChildren(...rows);
}
async function changeBranch(change: () => Promise<void>) {
  const menu = $('branchMenu');
  menu.querySelector('.branch-error')?.remove();
  try {
    await change();
  } catch (e) {
    menu.appendChild(div('pm-row branch-error', '')).textContent = errorMessage(e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    return;
  }
  closeBranchMenu();
  refreshTree(); // (the files are those of the branch now; this refreshes Git too)
}
$('branchMenu').onclick = (e) => e.stopPropagation();
document.addEventListener('click', closeBranchMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeBranchMenu(); });

// The project's folder, opened in the system's file manager.
const FILE_MANAGER = window.api.platform === 'darwin' ? 'le Finder' : window.api.platform === 'win32' ? 'l’Explorateur de fichiers' : 'le gestionnaire de fichiers';
const FILE_MANAGER_NAME = window.api.platform === 'darwin' ? 'Finder' : window.api.platform === 'win32' ? 'Explorateur' : 'Dossier';
const FILE_MANAGER_ICON = window.api.platform === 'darwin'
  ? '<svg class="fm-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="1" y="1" width="14" height="14" rx="3.2" fill="#9ed2ff"/><path d="M4.2 1h4.6C8 4 7.4 6.6 7.3 9h1.2c0 2 .2 4 .5 6H4.2A3.2 3.2 0 0 1 1 11.8V4.2A3.2 3.2 0 0 1 4.2 1z" fill="#1f7ae8"/><path d="M5 4.8v1.7M11 4.8v1.7" stroke="#0b2a55" stroke-width="1.1" stroke-linecap="round"/><path d="M4 10.4c2.4 1.6 5.6 1.6 8 0" fill="none" stroke="#0b2a55" stroke-width="1" stroke-linecap="round"/></svg>'
  : window.api.platform === 'win32'
    ? '<svg class="fm-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 4.2c0-.7.6-1.2 1.2-1.2h3.4l1.4 1.5h5.8c.7 0 1.2.5 1.2 1.2v6.6c0 .7-.5 1.2-1.2 1.2H2.7c-.6 0-1.2-.5-1.2-1.2z" fill="#f4c542"/><path d="M1.5 6.4h13v1.5h-13z" fill="#3c8ce7"/></svg>'
    : '<svg class="fm-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 4.2c0-.7.6-1.2 1.2-1.2h3.4l1.4 1.5h5.8c.7 0 1.2.5 1.2 1.2v6.6c0 .7-.5 1.2-1.2 1.2H2.7c-.6 0-1.2-.5-1.2-1.2z"/></svg>';
$('revealRoot').innerHTML = FILE_MANAGER_ICON;
$('revealRoot').dataset.tip = `Ouvrir le dossier dans ${FILE_MANAGER}`;
$<HTMLButtonElement>('revealRoot').onclick = () => window.api.openFileExternal('.');
function renderSection() {
  $<HTMLButtonElement>('sectionPicker').querySelector<HTMLElement>('.picker-icon')!.innerHTML = SECTIONS.find((s) => s.key === filesSection)!.icon;
  $<HTMLButtonElement>('sectionPicker').querySelector<HTMLElement>('.picker-name')!.textContent = sectionLabel();
  $('filesPane').classList.toggle('hidden', filesSection !== 'files');
  $('gitPane').classList.toggle('hidden', filesSection !== 'git');
  $('scriptsPane').classList.toggle('hidden', filesSection !== 'scripts');
  const dots = $('sectionDots');
  dots.innerHTML = '';
  for (const s of SECTIONS) {
    const b = dots.appendChild(document.createElement('button'));
    b.type = 'button';
    b.className = `pdot has-icon${s.key === filesSection ? ' active' : ''}`;
    b.dataset.tip = `${s.label} (${shortcutText(SHORTCUTS[s.shortcut])})`;
    b.innerHTML = s.icon;
    b.onclick = () => setSection(s.key);
  }
  renderDeck();
}
function setSection(key: string, dir = Math.sign(SECTIONS.findIndex((s) => s.key === key) - SECTIONS.findIndex((s) => s.key === filesSection))) {
  if (key === filesSection) return;
  filesSection = key;
  try { localStorage.setItem('filesSection', key); } catch {}
  renderSection();
  renderFilesHead();
  const pane = $(key === 'git' ? 'gitPane' : key === 'scripts' ? 'scriptsPane' : 'filesPane');
  pane.classList.remove('slide-next', 'slide-prev');
  void pane.offsetWidth; // (changed again during the animation: it starts over)
  pane.classList.add(dir > 0 ? 'slide-next' : 'slide-prev');
  refreshGit();
  refreshScripts();
}
/** From anywhere: the card of the files in front, at this section. */
function showSection(key: string) {
  document.body.classList.remove('no-sidebar');
  if (!filesInFront) swapDeck();
  setSection(key);
}
function stepSection(dir: number) {
  setSection(SECTIONS[(SECTIONS.findIndex((s) => s.key === filesSection) + dir + SECTIONS.length) % SECTIONS.length].key, dir);
}
const sectionSwipe = new SwipeDetector(stepSection);
$('filesBar').addEventListener('wheel', (e) => {
  if ($('filesBar').classList.contains('front')) sectionSwipe.wheel(e.deltaX, e.deltaY, e.timeStamp);
}, { passive: true });
function closeSectionMenu() {
  $('sectionMenu').classList.add('hidden');
  $<HTMLButtonElement>('sectionPicker').classList.remove('open');
}
$<HTMLButtonElement>('sectionPicker').onclick = (e) => {
  e.stopPropagation();
  if (!$('sectionMenu').classList.contains('hidden')) return closeSectionMenu();
  $('sectionMenu').replaceChildren(...SECTIONS.map((s) => {
    const row = div(`pm-row${s.key === filesSection ? ' selected' : ''}`);
    row.innerHTML = `<span class="pm-icon">${s.icon}</span><span class="pm-name">${s.label}</span>`;
    row.onclick = () => { closeSectionMenu(); setSection(s.key); };
    return row;
  }));
  $('sectionMenu').classList.remove('hidden');
  $<HTMLButtonElement>('sectionPicker').classList.add('open');
};
$('sectionMenu').onclick = (e) => e.stopPropagation();
document.addEventListener('click', closeSectionMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSectionMenu(); });

// ---------- Scripts ----------
// The scripts of the project's package.json, above; below, the processes they started, in
// any project: a server runs until it is stopped, a task until it ends. One is selected:
// its output under the list, following its end.
let scriptsInfo: ProjectScripts | null = null;
let procs: ScriptProcess[] = [];
let shownProc: number | null = null;
let procLog = '';
let scriptsRefresh = 0;
let scriptError = '';
const PLAY_ICON = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3.4 2v8L10 6z" fill="currentColor"/></svg>';
const STOP_SQUARE = '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2.6" y="2.6" width="6.8" height="6.8" rx="1.3" fill="currentColor"/></svg>';
const SCRIPT_SERVER_ICON = '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="2" width="9" height="3.3" rx="1"/><rect x="1.5" y="6.7" width="9" height="3.3" rx="1"/><circle cx="3.6" cy="3.65" r=".55" class="dot"/><circle cx="3.6" cy="8.35" r=".55" class="dot"/></svg>';
const TASK_ICON = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 3.2 4.8 6 2 8.8M6 9h4"/></svg>'; // (a prompt: run once)
const PROC_STATES: Record<ScriptProcess['state'], string> = { running: 'en cours', stopping: 'arrêt…', done: 'terminé', failed: 'échec', stopped: 'arrêté' };

async function refreshScripts() {
  if (filesSection !== 'scripts') return;
  const run = ++scriptsRefresh;
  const [info, list] = await Promise.all([window.api.scriptsList().catch(() => null), window.api.scriptProcesses().catch(() => [])]);
  if (run !== scriptsRefresh) return;
  scriptsInfo = info;
  procs = list;
  renderScripts();
}
window.api.onScriptsChanged(async () => {
  procs = await window.api.scriptProcesses().catch(() => procs);
  if (shownProc !== null && !procs.some((p) => p.id === shownProc)) { shownProc = null; procLog = ''; }
  if (filesSection === 'scripts') renderScripts();
});
window.api.onScriptOutput(({ id, text }) => {
  if (id !== shownProc) return;
  procLog = (procLog + text).slice(-400_000);
  appendLog(text);
});

const isLive = (p: ScriptProcess) => p.state === 'running' || p.state === 'stopping';
/** The process started from this script of the project shown, running or the last one. */
const procOf = (name: string) => procs.filter((p) => p.dir === scriptsInfo?.dir && p.name === name).at(-1);

function renderScripts() {
  const pane = $('scriptsPane');
  const top = pane.querySelector<HTMLElement>('.scripts-top')!;
  const info = scriptsInfo;
  if (!info?.found) {
    top.replaceChildren(div('git-empty muted', viewOff() || !viewDir() ? 'Aucun projet affiché.' : 'Pas de package.json dans ce projet.'));
  } else {
    const group = div('group scripts-group');
    group.innerHTML = '<div class="group-head"><span class="name">Scripts</span><span class="count"></span><span class="spacer-row"></span><span class="scripts-manager"></span></div><ul class="list tree"></ul>';
    group.querySelector<HTMLElement>('.count')!.textContent = String(info.scripts.length);
    group.querySelector<HTMLElement>('.scripts-manager')!.textContent = info.manager;
    const ul = group.querySelector<HTMLElement>('.list')!;
    for (const sc of info.scripts) ul.appendChild(scriptRow(sc));
    const items: HTMLElement[] = [];
    if (info.error || scriptError) items.push(div('git-error', esc(info.error || scriptError)));
    if (!info.scripts.length && !info.error) items.push(div('git-empty muted', 'Aucun script dans le package.json.'));
    top.replaceChildren(...items, group);
  }
  pane.querySelector<HTMLElement>('.procs-head .count')!.textContent = procs.length ? String(procs.length) : '';
  const list = pane.querySelector<HTMLElement>('.procs-list')!;
  list.replaceChildren(...(procs.length ? [...procs].reverse().map(procRow) : [div('git-none muted', 'Aucun processus lancé.')]));
  const log = pane.querySelector<HTMLElement>('.proc-log')!;
  log.classList.toggle('hidden', shownProc === null);
}

function scriptRow(sc: ProjectScript) {
  const li = document.createElement('li');
  const p = procOf(sc.name);
  const live = p && isLive(p);
  const node = li.appendChild(div(`node script-row ${sc.kind}${live ? ' live' : ''}${p && p.id === shownProc ? ' active' : ''}`));
  node.innerHTML = `<span class="script-kind">${sc.kind === 'server' ? SCRIPT_SERVER_ICON : TASK_ICON}</span><span class="name"></span><span class="script-cmd"></span><button type="button" class="script-act"></button>`;
  node.querySelector<HTMLElement>('.name')!.textContent = sc.name;
  node.querySelector<HTMLElement>('.script-cmd')!.textContent = sc.command;
  node.dataset.tip = `${sc.kind === 'server' ? 'Serveur : tourne jusqu’à ce qu’on l’arrête' : 'Tâche : s’arrête d’elle-même'}\n${sc.command}`;
  node.dataset.tipSide = '';
  const act = node.querySelector<HTMLButtonElement>('.script-act')!;
  act.innerHTML = live ? STOP_SQUARE : PLAY_ICON;
  act.classList.toggle('stop', Boolean(live));
  act.disabled = p?.state === 'stopping';
  act.setAttribute('aria-label', live ? `Arrêter ${sc.name}` : `Lancer ${sc.name}`);
  act.dataset.tip = live ? 'Arrêter' : 'Lancer';
  act.onclick = (e) => {
    e.stopPropagation();
    if (live && p) void window.api.stopScript(p.id);
    else void runScript(sc.name);
  };
  // (the row: its process's output, if it has one; else it is run)
  node.onclick = () => (p ? showProc(p.id) : runScript(sc.name));
  return li;
}

async function runScript(name: string) {
  scriptError = '';
  try {
    const id = await window.api.runScript(name);
    procs = await window.api.scriptProcesses();
    await showProc(id);
  } catch (e) {
    scriptError = errorText(e);
    renderScripts();
  }
}

function procRow(p: ScriptProcess) {
  const li = document.createElement('li');
  const node = li.appendChild(div(`node proc-row ${p.state}${p.id === shownProc ? ' active' : ''}`));
  const here = p.dir === scriptsInfo?.dir;
  node.innerHTML = `<span class="proc-dot"></span><span class="name"></span><span class="proc-where"></span><span class="spacer-row"></span>${p.url ? '<button type="button" class="proc-url"></button>' : ''}<span class="proc-state"></span><button type="button" class="script-act"></button>`;
  node.querySelector<HTMLElement>('.name')!.textContent = p.name;
  node.querySelector<HTMLElement>('.proc-where')!.textContent = here ? '' : projectLabel(p.dir);
  const state = node.querySelector<HTMLElement>('.proc-state')!;
  state.textContent = p.state === 'failed' && p.code !== null ? `code ${p.code}` : p.state === 'running' && p.url ? '' : PROC_STATES[p.state]; // (a server with its address: the dot says it runs)
  const ended = p.endedAt ? ` (${fmtDuration(p.endedAt - p.startedAt)})` : '';
  node.dataset.tip = `${p.name} · ${projectLabel(p.dir)}\n${p.command}\n${PROC_STATES[p.state]}${p.code !== null ? `, code ${p.code}` : ''}${ended}`;
  node.dataset.tipSide = '';
  if (p.url) {
    const url = node.querySelector<HTMLButtonElement>('.proc-url')!;
    url.textContent = p.url.replace(/^https?:\/\//, '').replace(/\/$/, '');
    url.dataset.tip = `Ouvrir ${p.url} dans le navigateur de Poney (⌥ clic : celui du système)`;
    url.onclick = (e) => { e.stopPropagation(); if (e.altKey) void window.api.openScriptUrl(p.url!); else openBrowser({ url: p.url! }); };
  }
  const act = node.querySelector<HTMLButtonElement>('.script-act')!;
  const live = isLive(p);
  act.innerHTML = live ? STOP_SQUARE : '✕';
  act.classList.toggle('stop', live);
  act.disabled = p.state === 'stopping';
  act.dataset.tip = live ? 'Arrêter' : 'Retirer de la liste';
  act.onclick = (e) => { e.stopPropagation(); void (live ? window.api.stopScript(p.id) : window.api.dismissScript(p.id)); };
  node.onclick = () => showProc(p.id === shownProc ? null : p.id);
  return li;
}

/** A process's output under the list (another click on it hides it). */
async function showProc(id: number | null) {
  shownProc = id;
  procLog = id === null ? '' : await window.api.scriptLog(id).catch(() => '');
  if (shownProc !== id) return;
  renderScripts();
  const log = $('scriptsPane').querySelector<HTMLElement>('.proc-log')!;
  log.textContent = procLog || (id === null ? '' : 'Aucune sortie pour l’instant.');
  log.scrollTop = log.scrollHeight;
}
/** What it writes, added at the end: followed if the end was shown. */
function appendLog(text: string) {
  const log = $('scriptsPane').querySelector<HTMLElement>('.proc-log')!;
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
  if (log.textContent === 'Aucune sortie pour l’instant.') log.textContent = '';
  log.append(text);
  if (log.textContent!.length > 450_000) log.textContent = procLog; // (the beginning goes)
  if (atEnd) log.scrollTop = log.scrollHeight;
}

// ---------- Git ----------
const FETCH_EVERY_MS = 5 * 60 * 1000;
const lastFetch = new Map<string, number>(); // (folder → when: what comes down is counted from the last fetch)
let gitState: GitRepoStatus | null = null;
let gitRefresh = 0;
let gitSyncing = false;
let gitError = '';
let diffTabs: DiffTab[] = [];
let shownDiff: DiffTab | null = null; // the tab the diff panel shows
let diffAsked = 0; // (the last one asked for: an older one, slower, is dropped)
const lastDiff = new Map<string, DiffTab>(); // project folder -> its diff shown last
let collapsedGit = new Set<string>();
try { collapsedGit = new Set(JSON.parse(localStorage.getItem('gitCollapsed') || '[]') as string[]); } catch {}

async function refreshGit({ force = false } = {}) {
  if (shownDiff) void drawDiff(shownDiff);
  if (filesSection !== 'git') return;
  const dir = viewOff() ? '' : viewDir();
  const run = ++gitRefresh;
  const st: GitRepoStatus = dir ? await window.api.gitStatus().catch((): GitRepoStatus => ({ repo: false })) : { repo: false };
  if (run !== gitRefresh) return; // (a newer one is on its way, perhaps for another project)
  gitState = st;
  renderGit();
  renderFilesHead();
  if (st.repo) dropDiffs(dir, st);
  if (!st.repo || !st.hasRemote || gitSyncing || (!force && Date.now() - (lastFetch.get(dir) ?? 0) < FETCH_EVERY_MS)) return;
  lastFetch.set(dir, Date.now());
  try { await window.api.gitFetch(); } catch { return; } // (offline: the counts stay as they are)
  if (run === gitRefresh) refreshGit();
}
window.addEventListener('focus', () => { if (settings) void refreshTree(); }); // (a commit made elsewhere; this refreshes Git too)

function gitGroup(key: string, label: string, count: number) {
  const group = div(`group foldable git-group${collapsedGit.has(key) ? ' collapsed' : ''}`);
  group.innerHTML = '<div class="group-head"><span class="name"></span><span class="count"></span><span class="chev">▾</span></div><ul class="list tree"></ul>';
  group.querySelector<HTMLElement>('.name')!.textContent = label;
  group.querySelector<HTMLElement>('.count')!.textContent = String(count);
  group.querySelector<HTMLElement>('.group-head')!.onclick = () => {
    if (collapsedGit.has(key)) collapsedGit.delete(key); else collapsedGit.add(key);
    try { localStorage.setItem('gitCollapsed', JSON.stringify([...collapsedGit])); } catch {}
    group.classList.toggle('collapsed');
  };
  return group;
}
function gitFileRow(file: GitFile, staged: boolean) {
  const name = baseName(file.path);
  const folder = file.path.slice(0, -name.length - 1);
  const li = document.createElement('li');
  const node = li.appendChild(div('node git-file'));
  node.dataset.git = `${staged ? 'staged' : 'unstaged'}:${file.path}`;
  node.classList.toggle('active', isShownDiff(file.path, staged));
  node.innerHTML = `${fileIconSvg(name)}<span class="name"></span><span class="git-dir"></span><span class="git-letter ${esc(file.status)}">${esc(file.status)}</span>`;
  node.querySelector<HTMLElement>('.name')!.textContent = name;
  node.querySelector<HTMLElement>('.git-dir')!.textContent = folder;
  node.title = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
  node.onclick = () => openDiff(file, staged);
  node.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  node.addEventListener('auxclick', (e) => { if (e.button === 1) void openDiff(file, staged, { tab: true }); });
  return li;
}
function renderGit() {
  const pane = $('gitPane');
  const st = gitState;
  if (!st?.repo) {
    const none = div('git-empty muted');
    none.textContent = 'Pas de dépôt Git ici.';
    pane.replaceChildren(none);
    return;
  }
  const sync = document.createElement('button');
  sync.type = 'button';
  sync.className = 'git-sync';
  sync.disabled = gitSyncing || (st.hasRemote && !st.branch);
  sync.textContent = !st.hasRemote ? 'Configurer un dépôt distant' : gitSyncing ? 'Synchronisation…' : 'Synchroniser';
  if (st.upstream) {
    const counts = sync.appendChild(document.createElement('span'));
    counts.className = 'git-counts';
    counts.textContent = `↑${st.ahead} ↓${st.behind}`;
  }
  sync.dataset.tip = !st.hasRemote ? 'Raccorder un dépôt existant, ou en créer un sur GitHub' : !st.branch ? 'Aucune branche : la tête est détachée' : st.upstream ? `Avec ${st.upstream}` : 'Publier la branche';
  sync.onclick = st.hasRemote ? syncGit : openRemoteDialog;
  const items: HTMLElement[] = [sync];
  if (gitError) {
    const error = div('git-error');
    error.textContent = gitError;
    items.push(error);
  }
  const groups: [string, string, GitFile[], boolean][] = [['staged', 'Indexés', st.staged, true], ['unstaged', 'Modifiés', st.unstaged, false]];
  for (const [key, label, files, staged] of groups) {
    const group = gitGroup(key, label, files.length);
    group.querySelector<HTMLElement>('.list')!.append(...files.map((f) => gitFileRow(f, staged)));
    items.push(group);
  }
  const history = div('group git-group');
  history.innerHTML = '<div class="group-head"><span class="name">Historique</span></div>';
  for (const c of st.commits) {
    const row = history.appendChild(div('git-commit'));
    row.innerHTML = `<div class="git-subject"></div><div class="git-meta"><code>${esc(c.hash)}</code> · ${esc(c.author)} · ${esc(relativeTime(c.time))}</div>`;
    row.querySelector<HTMLElement>('.git-subject')!.textContent = c.subject;
    row.title = c.subject;
  }
  if (!st.commits.length) history.appendChild(div('git-none muted')).textContent = 'Aucun commit.';
  items.push(history);
  pane.replaceChildren(...items);
}
async function syncGit() {
  const dir = viewDir();
  gitSyncing = true;
  gitError = '';
  renderGit();
  try {
    await window.api.gitSync();
    lastFetch.set(dir, Date.now());
  } catch (e) {
    gitError = errorText(e);
  }
  gitSyncing = false;
  renderGit();
  onFilesChanged(); // (what came down changed the files)
}

// A remote for a repository without one: an existing one, or a new one on GitHub.
// ---------- a project from a remote repository: cloned into a folder named after it ----------
const CLONE_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 11.5a3 3 0 0 1-.4-6A4 4 0 0 1 11.8 5a2.8 2.8 0 0 1 .2 6.5"/><path d="M8 7.5v6M5.8 11.3 8 13.5l2.2-2.2"/></svg>';
const cloneDialog = $<HTMLDialogElement>('cloneDialog');
closeOnOutside(cloneDialog, () => Boolean($<HTMLInputElement>('cloneUrl').value));
const cloneTarget = () => {
  const place = $<HTMLInputElement>('clonePlace').value.trim().replace(/[\\/]+$/, '');
  const name = repoName($<HTMLInputElement>('cloneUrl').value);
  return place && name ? `${place}/${name}` : '';
};
const showCloneTarget = () => {
  const target = cloneTarget();
  $('cloneTargetLine').classList.toggle('hidden', !$<HTMLInputElement>('cloneUrl').value.trim()); // (once there is an address)
  $('cloneTarget').textContent = target || (repoName($<HTMLInputElement>('cloneUrl').value) ? 'l’emplacement manque' : 'cette adresse ne donne pas de nom de dossier');
  $('cloneTarget').classList.toggle('muted', !target);
};
async function openCloneDialog() {
  $<HTMLInputElement>('cloneUrl').value = '';
  $<HTMLInputElement>('clonePlace').value = await window.api.desktopPath().catch(() => '');
  $('cloneError').textContent = '';
  $<HTMLButtonElement>('cloneSubmit').disabled = false;
  showCloneTarget();
  cloneDialog.showModal();
  $('cloneUrl').focus();
}
for (const id of ['cloneUrl', 'clonePlace']) $(id).addEventListener('input', showCloneTarget);
$<HTMLButtonElement>('cloneChoose').onclick = async () => {
  const dir = await window.api.chooseFolder($<HTMLInputElement>('clonePlace').value.trim() || null);
  if (dir) $<HTMLInputElement>('clonePlace').value = dir;
  showCloneTarget();
};
for (const id of ['cloneCancel', 'cloneClose']) $(id).onclick = () => cloneDialog.close();
$<HTMLFormElement>('cloneForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!cloneTarget()) { $('cloneError').textContent = 'Indiquez l’adresse du dépôt et son emplacement.'; return; }
  $<HTMLButtonElement>('cloneSubmit').disabled = true;
  $<HTMLButtonElement>('cloneSubmit').textContent = 'Clonage…';
  $('cloneError').textContent = '';
  try {
    const dir = await window.api.gitClone($<HTMLInputElement>('cloneUrl').value, $<HTMLInputElement>('clonePlace').value.trim());
    cloneDialog.close();
    await newConversationIn(dir);
  } catch (err) {
    $('cloneError').textContent = errorText(err);
  } finally {
    $<HTMLButtonElement>('cloneSubmit').disabled = false;
    $<HTMLButtonElement>('cloneSubmit').textContent = 'Cloner';
  }
});

const remoteDialog = $<HTMLDialogElement>('remoteDialog');
closeOnOutside(remoteDialog, () => Boolean($<HTMLInputElement>('remoteUrl').value || $<HTMLInputElement>('remoteToken').value));
const remoteKind = () => remoteDialog.querySelector<HTMLInputElement>('[name=remoteKind]:checked')!.value;
let remoteDir = '';

function showRemoteKind() {
  const github = remoteKind() === 'github';
  $('remoteExisting').classList.toggle('hidden', github);
  $('remoteGithub').classList.toggle('hidden', !github);
  $<HTMLButtonElement>('remoteSubmit').textContent = github ? 'Créer sur GitHub' : 'Raccorder';
  $('remoteError').textContent = '';
  (github ? $<HTMLInputElement>('remoteName') : $<HTMLInputElement>('remoteUrl')).focus();
}

async function openRemoteDialog() {
  remoteDir = viewDir();
  $<HTMLInputElement>('remoteUrl').value = '';
  $<HTMLInputElement>('remoteToken').value = '';
  $<HTMLInputElement>('remoteName').value = baseName(remoteDir).replace(/[^\w.-]+/g, '-');
  $<HTMLInputElement>('remotePrivate').checked = true;
  remoteDialog.querySelector<HTMLInputElement>('[value=existing]')!.checked = true;
  $<HTMLButtonElement>('remoteSubmit').disabled = false;
  remoteDialog.showModal();
  showRemoteKind();
  const gh = await window.api.remotesStatus().catch(() => null);
  const tokenSaved = Boolean(gh?.tokens.some((t) => isGithub(t.url)));
  $('remoteTokenRow').classList.toggle('hidden', Boolean(gh?.gh || tokenSaved));
  $('remoteNote').textContent = gh?.gh
    ? 'Le dépôt est créé avec le compte connecté à gh, puis la branche y est envoyée.'
    : tokenSaved
      ? 'Le dépôt est créé avec le jeton des réglages, puis la branche y est envoyée avec votre connexion Git habituelle.'
      : 'gh n’est pas disponible : il faut un jeton GitHub (à enregistrer dans Réglages › GitHub, ou pour cette fois ici). Le formulaire de GitHub s’ouvre pré-rempli : choisissez seulement « All repositories ». La branche est ensuite envoyée avec votre connexion Git habituelle.';
}

for (const radio of remoteDialog.querySelectorAll<HTMLElement>('[name=remoteKind]')) radio.onchange = showRemoteKind;
for (const id of ['remoteCancel', 'remoteClose']) $(id).onclick = () => remoteDialog.close();
remoteDialog.addEventListener('close', () => { $<HTMLInputElement>('remoteToken').value = ''; });
$<HTMLFormElement>('remoteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const github = remoteKind() === 'github';
  $<HTMLButtonElement>('remoteSubmit').disabled = true;
  $('remoteError').textContent = '';
  let failure = '';
  try {
    if (github) await window.api.gitCreateGithub({ name: $<HTMLInputElement>('remoteName').value, isPrivate: $<HTMLInputElement>('remotePrivate').checked, token: $<HTMLInputElement>('remoteToken').value });
    else await window.api.gitConnect($<HTMLInputElement>('remoteUrl').value);
  } catch (err) {
    failure = errorText(err);
  }
  $<HTMLButtonElement>('remoteSubmit').disabled = false;
  const st = await window.api.gitStatus().catch(() => null);
  if (failure && !(st?.repo && st.hasRemote)) {
    $('remoteError').textContent = failure;
    return;
  }
  // (the remote is set: what went wrong after that shows in the panel)
  gitError = failure;
  remoteDialog.close();
  lastFetch.set(remoteDir, Date.now());
  refreshGit();
  onFilesChanged();
});

// The page of the settings for remote repositories: gh's login, and the tokens by address.
function showRemotes(st: RemotesStatus) {
  $('remotesGh').textContent = st.gh ? `gh : connecté${st.gh === '?' ? '' : ` en tant que ${st.gh}`} (utilisé en premier pour GitHub).`
    : st.ghInstalled ? 'gh : installé, mais pas connecté. Lancez « gh auth login » dans un terminal.' : 'gh : pas installé.';
  const rows = st.tokens.map((t) => {
    const row = div('token-row');
    row.innerHTML = '<span class="token-url"></span><span class="token-who muted"></span><button type="button" class="ghost">Retirer</button>';
    row.querySelector<HTMLElement>('.token-url')!.textContent = t.url.replace(/^https:\/\//, '');
    row.querySelector<HTMLElement>('.token-who')!.textContent = t.account ? `compte ${t.account}` : isGithub(t.url) ? 'compte non vérifié' : t.user;
    row.querySelector('button')!.onclick = () => {
      if (confirm(`Retirer le jeton de ${t.url} ? Il reste valide sur le service tant que vous ne l’y révoquez pas.`)) changeRemotes(() => window.api.removeRemoteToken(t.id));
    };
    return row;
  });
  $('remoteTokens').replaceChildren(...(rows.length ? rows : [div('token-row muted', 'Aucun jeton : Git utilise votre connexion habituelle.')]));
  $<HTMLButtonElement>('tokenAdd').disabled = !st.canSave;
}
async function changeRemotes(change: () => Promise<RemotesStatus>) {
  $('remotesError').textContent = '';
  try {
    showRemotes(await change());
    return true;
  } catch (e) {
    $('remotesError').textContent = errorText(e);
    return false;
  }
}
async function addToken() {
  const field = (id: string) => $<HTMLInputElement>(id).value;
  if (await changeRemotes(() => window.api.addRemoteToken({ url: field('tokenUrl'), token: field('tokenValue'), user: field('tokenUser') }))) {
    for (const id of ['tokenValue', 'tokenUser']) $<HTMLInputElement>(id).value = '';
  }
}
$<HTMLButtonElement>('tokenAdd').onclick = addToken;
const showTokenKind = () => {
  const github = /^(https?:\/\/)?github\.com(\/|$)/i.test($<HTMLInputElement>('tokenUrl').value.trim());
  $('githubCreateToken').classList.toggle('hidden', !github);
  $<HTMLInputElement>('tokenValue').placeholder = github ? 'github_pat_…' : 'le jeton d’accès';
};
$('tokenUrl').addEventListener('input', showTokenKind);
for (const id of ['githubCreateToken', 'remoteCreateToken']) $(id).onclick = () => window.api.githubOpenTokenPage();
for (const id of ['tokenUrl', 'tokenValue', 'tokenUser']) $<HTMLInputElement>(id).addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault(); // (not the settings' form)
  addToken();
});
settingsDialog.addEventListener('close', () => { $<HTMLInputElement>('tokenValue').value = ''; });

// ---------- the knowledge base: the notebooks the agents can question ----------
const notebookNotes = new Map<string, { ok: boolean; text: string }>(); // id -> what its last check said
let editedNotebook: string | null = null; // the one whose fields are in the form
async function showKnowledge() {
  const signedIn = await window.api.notebooksSignedIn().catch(() => false);
  $('knowledgeState').textContent = signedIn ? 'Connecté à Google.' : 'Pas encore connecté à Google.';
  $('knowledgeSignIn').classList.toggle('hidden', signedIn);
  $('knowledgeSignOut').classList.toggle('hidden', !signedIn);
  $('knowledgeTor').classList.toggle('hidden', !settings.config.torEnabled);
  const rows = settings.config.notebooks.map((n) => {
    const row = div('token-row notebook-row');
    row.innerHTML = '<div class="notebook-text"><div class="notebook-name"></div><div class="notebook-about muted"></div><div class="notebook-note"></div></div><button type="button" class="ghost" data-do="open">Ouvrir</button><button type="button" class="ghost" data-do="edit">Modifier</button><button type="button" class="ghost" data-do="remove">Retirer</button>';
    row.querySelector<HTMLElement>('.notebook-name')!.textContent = n.name;
    row.querySelector<HTMLElement>('.notebook-about')!.textContent = n.about || 'Sans description : l’agent ne sait que son nom.';
    const note = notebookNotes.get(n.id);
    const noteEl = row.querySelector<HTMLElement>('.notebook-note')!;
    noteEl.textContent = note?.text ?? '';
    noteEl.classList.toggle('bad', note?.ok === false);
    const on = (name: string, fn: () => void) => { row.querySelector<HTMLButtonElement>(`[data-do="${name}"]`)!.onclick = fn; };
    on('open', () => { settingsDialog.close(); openPage(notebookUrl(n.id)); });
    on('edit', () => editNotebook(n));
    on('remove', () => {
      if (!confirm(`Retirer « ${n.name} » de la base de connaissances ? Le notebook reste dans votre compte Google.`)) return;
      if (editedNotebook === n.id) editNotebook(null);
      void saveNotebooks(settings.config.notebooks.filter((x) => x.id !== n.id));
    });
    return row;
  });
  $('notebookList').replaceChildren(...(rows.length ? rows : [div('token-row muted', 'Aucun notebook : les agents n’ont pas encore d’outil pour en interroger.')]));
}
async function saveNotebooks(notebooks: Notebook[]) {
  settings = await window.api.setConfig({ notebooks });
  renderSettings(); // (the one chosen as a model: renamed, or taken out)
  await showKnowledge();
}
function editNotebook(n: Notebook | null) {
  editedNotebook = n?.id ?? null;
  $<HTMLInputElement>('notebookLink').value = n ? notebookUrl(n.id) : '';
  $<HTMLInputElement>('notebookLink').disabled = Boolean(n);
  $<HTMLInputElement>('notebookName').value = n?.name ?? '';
  $<HTMLInputElement>('notebookAbout').value = n?.about ?? '';
  $('notebookAdd').textContent = n ? 'Enregistrer' : 'Ajouter le notebook';
  $('notebookCancel').classList.toggle('hidden', !n);
  $('knowledgeError').textContent = '';
  if (n) $<HTMLInputElement>('notebookName').focus();
}
async function addNotebook() {
  const value = (id: string) => $<HTMLInputElement>(id).value.trim();
  const id = notebookId(value('notebookLink'));
  const others = settings.config.notebooks.filter((n) => n.id !== editedNotebook);
  const fail = (text: string) => { $('knowledgeError').textContent = text; };
  if (!id) return fail('Collez le lien d’un notebook : https://notebook.google.com/notebook/…');
  if (others.some((n) => n.id === id)) return fail('Ce notebook est déjà dans la base de connaissances.');
  const name = value('notebookName');
  if (name && others.some((n) => n.name.toLowerCase() === name.toLowerCase())) return fail('Un autre notebook porte déjà ce nom : les agents les distinguent par leur nom.');
  const entry = { id, name, about: value('notebookAbout') };
  const known = editedNotebook !== null;
  editNotebook(null);
  await saveNotebooks(known ? settings.config.notebooks.map((n) => (n.id === id ? { ...entry, name: name || n.name } : n)) : [...settings.config.notebooks, entry]);
  if (!known) await checkNotebook(id, !name);
}
/** Opens the notebook, to say at once whether the agents will reach it; `rename`: it takes its title as its name. */
async function checkNotebook(id: string, rename: boolean) {
  if (!await window.api.notebooksSignedIn().catch(() => false)) {
    notebookNotes.set(id, { ok: false, text: 'Connectez-vous à Google pour que les agents puissent l’interroger.' });
    return showKnowledge();
  }
  notebookNotes.set(id, { ok: true, text: 'Vérification de l’accès…' });
  void showKnowledge();
  try {
    const title = await window.api.notebooksCheck(id);
    notebookNotes.set(id, { ok: true, text: 'Accès vérifié.' });
    const taken = settings.config.notebooks.some((n) => n.id !== id && n.name.toLowerCase() === title.toLowerCase());
    if (rename && title) return await saveNotebooks(settings.config.notebooks.map((n) => (n.id === id ? { ...n, name: taken ? `${title} (2)` : title } : n)));
  } catch {
    notebookNotes.set(id, { ok: false, text: 'Ce notebook ne s’ouvre pas avec le compte connecté. « Ouvrir » montre ce qu’en dit Google.' });
  }
  await showKnowledge();
}
$('notebookAdd').onclick = () => void addNotebook();
$('notebookCancel').onclick = () => editNotebook(null);
for (const id of ['notebookLink', 'notebookName', 'notebookAbout']) $(id).addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault(); // (not the settings' form)
  void addNotebook();
});
$('knowledgeSignIn').onclick = () => {
  settingsDialog.close();
  openPage(`${NOTEBOOK_HOME}login?continue=${NOTEBOOK_HOME}`);
};
$('knowledgeSignOut').onclick = async () => {
  if (!confirm('Se déconnecter de Google dans Poney ? Les agents ne pourront plus interroger vos notebooks.')) return;
  await window.api.notebooksSignOut();
  notebookNotes.clear();
  for (const t of pageTabs.filter((x) => x.notebook && x.page)) t.page?.reload();
  await showKnowledge();
};
settingsDialog.addEventListener('close', () => editNotebook(null));

// The diff of a file, in a tab of the side panel. A click replaces the project's last one, a middle click opens
// it in a tab of its own.
const isShownDiff = (path: string, staged: boolean) => shownDiff?.dir === viewDir() && shownDiff.staged === staged && shownDiff.path === path;
function markShownDiff() {
  for (const n of document.querySelectorAll<HTMLElement>('.git-file')) {
    const [side = '', ...path] = (n.dataset.git ?? '').split(':');
    n.classList.toggle('active', isShownDiff(path.join(':'), side === 'staged'));
  }
}
/** The diff leaves the panel; its tab stays. */
function closeDiffPanel() {
  diffAsked++; // (one still being read: no longer wanted)
  if (shownDiff) shownDiff.scroll = $('diffPanelBody').scrollTop;
  shownDiff = null;
  $('diffPanel').classList.add('hidden');
  markShownDiff();
}

function openDiff(file: GitFile, staged: boolean, { tab = false } = {}) {
  const dir = viewDir();
  const open = diffTabs.find((t) => t.dir === dir && t.path === file.path && t.staged === staged);
  return showDiff(open ?? { kind: 'diff', n: 0, dir, path: file.path, oldPath: file.oldPath, staged, scroll: 0 }, { beside: tab });
}
/** (its changes staged since, or the reverse: the tab follows them to the other side, unless that one has its own) */
async function readDiff(t: DiffTab): Promise<{ diff?: string; truncated?: boolean; error?: string }> {
  const read = (staged: boolean) => inFilePane(paneOfDir(t.dir), () => window.api.gitDiff(t.path, { staged, oldPath: t.oldPath }));
  try {
    const { staged } = t;
    const here = await read(staged);
    if (here.diff) return here;
    const there = await read(!staged);
    if (!there.diff || t.staged !== staged || diffTabs.some((x) => x !== t && x.dir === t.dir && x.path === t.path)) return here;
    t.staged = !staged;
    return there;
  } catch (e) {
    return { error: errorText(e) };
  }
}
/** The panel on a diff's tab, put in the bar if it is new (`beside`: without replacing the last one). */
async function showDiff(t: DiffTab, { beside = false } = {}) {
  if (!leaveEditor(null)) return; // (a file being edited stays: the user said so)
  const run = ++diffAsked;
  const read = await readDiff(t);
  if (run !== diffAsked) return; // (another tab was asked for meanwhile)
  const isNew = !diffTabs.includes(t);
  const before = shownTab();
  if (isNew) {
    const last = lastDiff.get(t.dir);
    t.n = !beside && last ? last.n : beside && before?.dir === t.dir ? placeAfter(before.n) : placeAfter();
    if (!beside && last) diffTabs = diffTabs.filter((x) => x !== last);
    diffTabs.push(t);
  }
  lastDiff.set(t.dir, t);
  if (before) swapPanel();
  if (!panelsOpen || isNew) panelOver(paneForFile());
  closeViewer(); // (one side panel at a time)
  closeAgentPanel();
  if (liveBubble) closeLivePanel();
  closeBrowser({ now: true });
  shownDiff = t;
  $('diffPanel').classList.remove('hidden');
  fillDiff(t, read, t.scroll);
  markShownDiff();
  renderTabs();
}
/** The diff shown, read again where it is scrolled. */
async function drawDiff(t: DiffTab) {
  const read = await readDiff(t);
  if (shownDiff !== t) return;
  fillDiff(t, read, $('diffPanelBody').scrollTop);
  markShownDiff();
}
function fillDiff(t: DiffTab, r: { diff?: string; truncated?: boolean; error?: string }, scroll: number) {
  const body = $('diffPanelBody');
  $('diffPanelSide').textContent = t.staged ? 'Indexé' : 'Modifié';
  $('diffPanelPath').textContent = t.path;
  $('diffPanelPath').title = t.path;
  const added = (r.diff?.match(/^\+(?!\+\+)/gm) || []).length;
  const removed = (r.diff?.match(/^-(?!--)/gm) || []).length;
  $('diffPanelInfo').textContent = r.diff ? `+${added} −${removed}${r.truncated ? ' · tronqué' : ''}` : '';
  body.innerHTML = r.diff ? renderDiff(r.diff.trimEnd()) : `<div class="center">${esc(r.error ?? 'Aucune différence.')}</div>`;
  body.scrollTop = scroll;
}
/** After a commit: the tabs of the files without changes left go (the one in view stays, and says there is none). */
function dropDiffs(dir: string, st: { staged: GitFile[]; unstaged: GitFile[] }) {
  const changed = new Set([...st.staged, ...st.unstaged].map((f) => f.path));
  for (const t of diffTabs) if (t.dir === dir && t !== shownDiff && !changed.has(t.path)) forgetDiff(t);
  renderTabs();
}
function forgetDiff(t: DiffTab) {
  diffTabs = diffTabs.filter((x) => x !== t);
  if (lastDiff.get(t.dir) === t) lastDiff.delete(t.dir);
}
renderSection();

/** Called after the agent writes/edits/runs: refresh the tree and the open file. */
function onFilesChanged(changedPath?: string) {
  if (changedPath) {
    // Reveal the changed file in the tree.
    const parts = changedPath.split('/');
    for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join('/'));
  }
  clearTimeout(treeRefresh);
  treeRefresh = setTimeout(async () => {
    await refreshTree();
    if (changedPath) document.querySelector<HTMLElement>(`.tree .node[data-path="${CSS.escape(changedPath)}"]`)?.classList.add('flash');
  }, 150);
  if (openPath && (!changedPath || changedPath === openPath)) openFile(openPath, { keepScroll: true });
}

// ---------- viewer ----------
const EXT_LANG: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  py: 'python', rb: 'ruby', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c',
  cpp: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', sh: 'bash', zsh: 'bash', bash: 'bash', json: 'json',
  yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', md: 'markdown', html: 'xml', xml: 'xml', svg: 'xml',
  css: 'css', scss: 'scss', sql: 'sql', lua: 'lua', r: 'r', dockerfile: 'dockerfile', makefile: 'makefile',
};

function formatSize(n: number) {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} Ko`;
  return `${(n / 1024 / 1024).toFixed(1)} Mo`;
}

// The selection in the viewer, kept when the focus goes to the input box (where the page's
// selection moves): sent with the next message, with its lines in the code view.
let viewerSelection: { text: string; start?: number; end?: number } | null = null;
document.addEventListener('selectionchange', () => {
  const sel = window.getSelection();
  if (!sel?.rangeCount) return;
  const range = sel.getRangeAt(0);
  const body = $('viewerBody');
  if (!body.contains(range.commonAncestorContainer)) return; // (elsewhere: the viewer's is kept)
  const text = sel.toString();
  if (!text.trim()) { viewerSelection = null; return; }
  const lines = selectedLines(range, text);
  viewerSelection = lines ? { text, ...lines } : { text };
});
/** The lines of the file a selection of its code covers (none in a formatted view). */
function selectedLines(range: Range, text: string) {
  const code = $('viewerBody').querySelector('code');
  if (!code?.contains(range.startContainer)) return null;
  const before = document.createRange();
  before.setStart(code, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().split('\n').length;
  return { start, end: start + text.replace(/\n$/, '').split('\n').length - 1 };
}
/** A passage of the file in the viewer, quoted in the input of the conversation it is beside: its path and lines first. */
function quoteViewer(range: Range) {
  const path = openPath;
  if (!path) return;
  const lines = selectedLines(range, range.toString());
  const where = `\`${path}${lines ? `:${lines.start}${lines.end > lines.start ? `-${lines.end}` : ''}` : ''}\``;
  const p = viewerPane ?? focused;
  focusPane(p);
  inPane(p, () => quote(range, where));
}
const viewerBodyEl = $('viewerBody');
viewerBodyEl.addEventListener('mouseup', () => setTimeout(() => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return hideQuoteBtn();
  const range = sel.getRangeAt(0);
  if (!viewerBodyEl.contains(range.commonAncestorContainer) || !sel.toString().trim()) return hideQuoteBtn();
  showQuoteBtn(range, true);
}, 0));
viewerBodyEl.addEventListener('scroll', hideQuoteBtn);

/** The file open in the viewer, for the agent: the lines on screen, or the selection. */
function viewing(): Viewing | null {
  if (!openPath || $('viewer').classList.contains('hidden')) return null;
  const body = $('viewerBody');
  const code = body.querySelector<HTMLElement>('code');
  let visible: [number, number] | undefined;
  if (code) {
    const total = (code.textContent ?? '').replace(/\n$/, '').split('\n').length;
    const lh = parseFloat(getComputedStyle(code).lineHeight) || 20;
    const top = Math.max(0, body.scrollTop - code.offsetTop);
    const first = Math.min(total, Math.floor(top / lh) + 1);
    visible = [first, Math.min(total, first + Math.max(0, Math.floor(body.clientHeight / lh) - 1))];
  }
  return { path: openPath, ...(visible ? { visible } : {}), ...(viewerSelection ? { selection: viewerSelection } : {}) };
}

// ---------- the side panel's tabs: the project's files, its diffs and its web pages, in one bar ----------
// A click on a file replaces the last one shown, a middle click opens it in a tab of its own. Two conversations side
// by side of two projects: the tabs of both, each project's behind its icon.
/** A file open in the viewer. `owner`: the conversation of a private file (.poney/). */
// (previewed: with a link's lines marked, the formatted view, until "Code" is asked for)
interface FileTab { kind: 'file'; n: number; path: string; dir: string; owner: string | null; scroll: number; state?: string; lines?: Lines; previewed?: boolean; pdf?: { page: Webview; src: string; mtime: number } }
/** The diff of a file, of its staged changes or of the others. */
interface DiffTab { kind: 'diff'; n: number; path: string; oldPath?: string; staged: boolean; dir: string; scroll: number }
/** A sub-agent's work. `key`: its conversation; `scroll`: none at its end. */
interface AgentTab { kind: 'agent'; n: number; key: string | null; id: number; title: string; dir: string; scroll?: number }
type Tab = FileTab | DiffTab | PageTab | AgentTab;
let viewerTabs: FileTab[] = [];
let openDir = ''; // (the project folder of the file shown, openPath)
const lastFile = new Map<string, FileTab>(); // project folder -> its file shown last

/** A tab's place in the bar: at its end, or just after another. */
function placeAfter(n?: number) {
  const all = [...viewerTabs, ...diffTabs, ...agentTabs, ...pageTabs].map((t) => t.n);
  if (n === undefined) return Math.max(0, ...all) + 1;
  const next = Math.min(...all.filter((x) => x > n));
  return Number.isFinite(next) ? (n + next) / 2 : n + 1;
}
/** The pane whose conversation is in this folder, the one worked in first. */
const paneOfDir = (dir: string) => [focused, ...shownPanes()].find((p) => inPane(p, activeDir) === dir) ?? null;
/** The folder a file is read in, through a pane: the project looked at, or the pane's own. */
const fileDir = (p: Pane) => (observed ? viewDir() : inPane(p, activeDir));
/** The tab of the file in view, if the viewer is open. */
const shownFile = () => ($('viewer').classList.contains('hidden') ? undefined : viewerTabs.find((t) => t.path === openPath && t.dir === openDir));
/** The tab the panel shows, of any kind. */
const shownTab = (): Tab | null => (browserShown() ? shownPage : shownAgentTab() ?? shownDiff ?? shownFile() ?? null);
/** The tabs of the projects in view, each project's together. */
function visibleTabs(): Tab[] {
  const own = [...new Set(shownPanes().map((p) => inPane(p, activeDir)))];
  const dirs = observed && viewDir() ? [...new Set([...own, viewDir()])] : own;
  // (another project looked at: the files are read there, the conversation's wait)
  const files = viewerTabs.filter((t) => (!observed || t.dir === viewDir()) && (!t.owner || shownPanes().some((p) => sessionOf(p) === t.owner)));
  const diffs = diffTabs.filter((t) => !observed || t.dir === viewDir());
  return dirs.flatMap((dir) => [...files, ...diffs, ...agentTabs.filter(paneOfAgent), ...pageTabs].filter((t) => t.dir === dir).sort((a, b) => a.n - b.n));
}
const pageName = (t: PageTab) => (isBlank(t) ? 'Nouvel onglet' : t.title || bareUrl(t.url));
const DIFF_ICON = '<svg class="file-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v7M4.5 6h7M4.5 13h7"/></svg>'; // (+ over −)
const AGENT_ICON = stepIconSvg('agent').replace('<svg', '<svg class="file-icon"');
const PAGE_ICON = '<svg class="file-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.6" ry="6"/><path d="M2.3 6h11.4M2.3 10h11.4"/></svg>';

function renderTabs() {
  const bars = [$('viewerTabs'), $('diffTabs'), $('agentTabs'), $('browserTabs')];
  if (bars.some((b) => b.querySelector('.rename-file'))) return; // (a name being typed: drawn again after)
  dropPdfs();
  const shown = shownTab();
  if (shown && shown !== recentTabs[0]) recentTabs = [shown, ...recentTabs.filter((t) => t !== shown)];
  const tabs = visibleTabs();
  const several = new Set(tabs.map((t) => t.dir)).size > 1;
  const file = shownFile();
  for (const bar of bars) {
    const scroll = bar.scrollLeft;
    const current = bar.id === 'viewerTabs' ? file : bar.id === 'diffTabs' ? shownDiff : bar.id === 'agentTabs' ? shownAgentTab() : shownPage;
    bar.replaceChildren();
    for (const [i, t] of tabs.entries()) {
      if (several && tabs[i - 1]?.dir !== t.dir) {
        const p = paneOfDir(t.dir);
        const key = p && inPane(p, offMode) ? OFF_KEY : t.dir;
        const mark = bar.appendChild(div('tab-project', projectGlyph(key)));
        mark.dataset.tip = projectLabel(key);
      }
      bar.appendChild(tabItem(t, t === current));
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'ghost icon tab-add';
    add.textContent = '＋';
    add.dataset.tip = 'Nouvel onglet web';
    add.onclick = () => showPage(newPageTab(panelDir()), { typing: true });
    bar.appendChild(add);
    bar.scrollLeft = scroll;
    const active = bar.querySelector<HTMLElement>('.active');
    if (active && bar.dataset.shown !== String(current?.n)) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    bar.dataset.shown = String(current?.n);
  }
}

// (a panel opening, or made narrower: its tab stays in view)
const tabInView = new ResizeObserver((bars) => {
  for (const { target } of bars) target.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});
for (const id of ['viewerTabs', 'diffTabs', 'agentTabs', 'browserTabs']) tabInView.observe($(id));

function tabItem(t: Tab, active: boolean) {
  const tab = document.createElement('div');
  const name = t.kind === 'page' ? pageName(t) : t.kind === 'agent' ? t.title : t.path.split('/').pop() ?? t.path;
  tab.className = `viewer-tab ${t.kind}${active ? ' active' : ''}${t.kind === 'file' && t.state ? ` gs-${t.state}` : ''}`; // (a file's Git state, as in the tree)
  tab.title = t.kind === 'file' ? t.path : t.kind === 'agent' ? `Sous-agent : ${name}` : t.kind === 'diff' ? `${t.path}\n${t.staged ? 'Modifications indexées' : 'Modifications'}` : isBlank(t) ? name : `${name}\n${t.url}`;
  tab.innerHTML = `${t.kind === 'file' ? fileIconSvg(name) : t.kind === 'diff' ? DIFF_ICON : t.kind === 'agent' ? AGENT_ICON : PAGE_ICON}<span class="name">${esc(name)}</span><button class="ghost icon" type="button" title="Fermer">✕</button>`;
  tab.onclick = () => { if (!active) void showTab(t); };
  tab.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  tab.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(t); });
  tab.querySelector('button')!.onclick = (e) => { e.stopPropagation(); closeTab(t); };
  const label = tab.querySelector<HTMLElement>('.name')!;
  if (t.kind === 'file') tab.ondblclick = () => startFileRename(label, t.path, paneOfDir(t.dir));
  tab.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const others = visibleTabs().filter((x) => x !== t && x.dir === t.dir);
    const closing: (MenuItem | '-')[] = [
      { glyph: 'close', label: 'Fermer l’onglet', run: () => closeTab(t) },
      { glyph: 'close', label: 'Fermer les autres onglets', disabled: !others.length, run: () => { void showTab(t); for (const x of others) closeTab(x); } },
    ];
    showContextMenu(e.clientX, e.clientY, esc(name), t.kind === 'file' ? [
      { glyph: 'rename', label: 'Renommer…', run: () => startFileRename(label, t.path, paneOfDir(t.dir)) },
      ...closing,
      '-',
      { glyph: 'reveal', label: `Afficher dans ${FILE_MANAGER}`, run: () => inFilePane(paneOfDir(t.dir), () => window.api.revealFile(t.path)) },
      { glyph: 'openWith', label: 'Ouvrir avec…', run: () => openWithMenu(t.path, paneOfDir(t.dir), e.clientX, e.clientY) },
    ] : t.kind !== 'page' ? closing : [
      ...closing,
      '-',
      { glyph: 'copy', label: 'Copier l’adresse', disabled: isBlank(t), run: () => navigator.clipboard.writeText(t.url) },
      { glyph: 'open', label: 'Ouvrir dans le navigateur du système', disabled: !/^https?:/.test(t.url), run: () => window.api.browserExternal(t.url) },
    ]);
  });
  return tab;
}

const showTab = (t: Tab) => (t.kind === 'page' ? showPage(t, { typing: true }) : t.kind === 'diff' ? showDiff(t) : t.kind === 'agent' ? showAgent(t) : openFile(t.path, { dir: t.dir }));
function showAgent(t: AgentTab) {
  const p = paneOfAgent(t);
  if (p) inPane(p, () => openAgentPanel(t.id));
}

/** A tab closed: if it was in view, its neighbor shows, or the panel closes with the last one. */
function closeTab(t: Tab) {
  const inView = t === shownTab();
  if (inView && t.kind === 'file' && !leaveEditor(null)) return;
  const before = visibleTabs();
  const left = before.filter((x) => x !== t);
  const next = left[Math.min(before.indexOf(t), left.length - 1)] as Tab | undefined;
  recentTabs = recentTabs.filter((x) => x !== t);
  if (t.kind === 'file') {
    viewerTabs = viewerTabs.filter((x) => x !== t);
    if (lastFile.get(t.dir) === t) lastFile.delete(t.dir);
  } else if (t.kind === 'diff') {
    forgetDiff(t);
  } else if (t.kind === 'agent') {
    agentTabs = agentTabs.filter((x) => x !== t);
    if (lastAgent.get(t.key) === t) lastAgent.delete(t.key);
  } else {
    if (inView && !next) closeBrowser();
    pageTabs = pageTabs.filter((x) => x !== t);
    if (lastPage.get(t.dir) === t) lastPage.delete(t.dir);
    for (const [key, x] of drivers) if (x === t) drivers.delete(key);
    // (the last one: gone once the panel has faded out with it)
    if (inView && !next) setTimeout(() => sleepPage(t), 300); else sleepPage(t);
    if (shownPage === t) shownPage = null;
    keepPages();
  }
  if (!inView) return renderTabs();
  if (next) {
    swapPanel();
    return void showTab(next);
  }
  if (t.kind === 'file') closeViewer();
  else if (t.kind === 'diff') closeDiffPanel();
  else if (t.kind === 'agent') closeAgentPanel();
  renderTabs();
}

/** The viewer closes; its tabs stay, for when a file or a page of the project is shown again. */
function closeViewer() {
  if (!leaveEditor(null)) return;
  closeDiffPanel();
  const tab = shownFile();
  if (tab) tab.scroll = $('viewerBody').scrollTop;
  if (tab?.pdf && tab.pdf.page === findPage) closeFind();
  if (tab?.pdf && quoteFromPage) hideQuoteBtn();
  viewerSelection = null;
  openPath = null;
  $('viewer').classList.add('hidden');
  renderTabs();
  document.querySelectorAll<HTMLElement>('.tree .node.active').forEach((n) => n.classList.remove('active'));
}

// ---------- the address bar: what is typed opens a page, a file of the project, or a search ----------
// In the browser's head; in the viewer's, a click on the file's path makes it one.
const addressMenu = div('skill-menu address-menu hidden');
let addressRows: Suggestion[] = [];
let addressPick = 0;
let addressAsked = 0; // (the last list asked for: an older one, slower, is dropped)
let addressTabs: PageTab[] = []; // (the tabs its rows name)
function hideAddressMenu() {
  addressAsked++;
  addressMenu.classList.add('hidden');
}
function renderAddressMenu() {
  addressMenu.innerHTML = addressRows.map((r, i) => {
    const [icon, name, more, hint] = r.kind === 'file' ? [fileIconSvg(r.path), r.path.split('/').pop() ?? r.path, r.path.split('/').slice(0, -1).join('/'), 'Fichier']
      : r.kind === 'search' ? [menuIconSvg('search'), r.text, '', 'Rechercher sur Google']
        : r.kind === 'go' ? [PAGE_ICON, bareUrl(r.url), '', 'Ouvrir']
          : [PAGE_ICON, r.title || bareUrl(r.url), r.title ? bareUrl(r.url) : '', r.kind === 'tab' ? 'Aller à l’onglet' : ''];
    return `<button type="button" tabindex="-1" class="skill-row file-row ${r.kind}${i === addressPick ? ' active' : ''}" data-i="${i}">${icon}<span class="skill-name">${esc(name)}</span><span class="skill-desc">${esc(more)}</span><span class="skill-author">${hint}</span></button>`;
  }).join('');
  addressMenu.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}
/** Suggestions under `field`; `complete`: the address known is written on after the cursor, selected. */
async function suggestIn(field: HTMLInputElement, dir: string, complete: boolean) {
  const asked = ++addressAsked;
  const query = field.dataset.untouched === '1' ? '' : field.value;
  const files = query ? await inPane(paneOfDir(dir) ?? focused, projectFileList) : [];
  if (asked !== addressAsked || document.activeElement !== field) return; // (typed on meanwhile, or left)
  addressTabs = pageTabs.filter((t) => t.dir === dir && t !== (field === browserUrlInput ? shownPage : null) && !isBlank(t));
  const found = suggest({ query, tabs: addressTabs.map((t) => ({ url: t.url, title: pageName(t) })), history: visited, files, dir, now: Date.now() });
  addressRows = found.rows;
  addressPick = query ? 0 : -1;
  if (complete && found.completion && field.selectionStart === field.value.length) {
    field.value = query + found.completion;
    field.setSelectionRange(query.length, field.value.length);
  }
  if (!addressRows.length) return hideAddressMenu();
  field.closest('.viewer')!.appendChild(addressMenu);
  const form = field.parentElement!;
  addressMenu.style.top = `${form.offsetTop + form.offsetHeight + 6}px`;
  renderAddressMenu();
  addressMenu.classList.remove('hidden');
}
function takeAddress(r: Suggestion, field: HTMLInputElement, dir: string, ownTab: boolean) {
  const page = field === browserUrlInput ? shownPage : null;
  hideAddressMenu();
  field.blur();
  if (r.kind === 'file') {
    void openFile(r.path, { dir, tab: true });
    if (page && isBlank(page)) closeTab(page); // (it was opened to find that file)
    return;
  }
  if (r.kind === 'tab') return void showTab(addressTabs[r.at]);
  if (!page || ownTab || Boolean(page.notebook) !== isNotebookSite(r.url)) return openPage(r.url, { dir });
  loadInPage(wake(page), r.url);
  page.page?.focus();
}
/** An input that suggests: its folder's pages and files; `leave`: the field left, back to what is shown. */
function addressField(field: HTMLInputElement, dirOf: () => string, leave: () => void) {
  let typedOn = false; // (a deletion is not completed again)
  field.addEventListener('focus', () => {
    field.dataset.untouched = '1';
    field.select();
    void suggestIn(field, dirOf(), false);
  });
  field.addEventListener('beforeinput', (e) => { typedOn = e.inputType === 'insertText'; });
  field.addEventListener('input', () => {
    delete field.dataset.untouched;
    void suggestIn(field, dirOf(), typedOn);
  });
  field.addEventListener('blur', () => { hideAddressMenu(); leave(); });
  field.addEventListener('keydown', (e) => {
    const open = !addressMenu.classList.contains('hidden');
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && open) {
      e.preventDefault();
      const by = e.key === 'ArrowDown' ? 1 : -1;
      addressPick = (addressPick + by + addressRows.length) % addressRows.length;
      renderAddressMenu();
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const typed = field.value.trim();
      if (!typed) return;
      // (the list may be late on what is typed, or closed: then the text as it is)
      const row = open && addressPick >= 0 ? addressRows[addressPick] : suggest({ query: typed, tabs: [], history: [], files: [], dir: '', now: 0 }).rows[0];
      takeAddress(row, field, dirOf(), MAC ? e.metaKey : e.ctrlKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (open && !field.dataset.untouched) hideAddressMenu();
      else field.blur();
    }
  });
}
addressMenu.addEventListener('mousedown', (e) => e.preventDefault()); // (the field keeps the focus)
addressMenu.addEventListener('click', (e) => {
  const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-i]') : null;
  const field = document.activeElement;
  if (row && field instanceof HTMLInputElement) takeAddress(addressRows[Number(row.dataset.i)], field, field === browserUrlInput ? shownPage?.dir ?? panelDir() : openDir, MAC ? e.metaKey : e.ctrlKey);
});
addressField(browserUrlInput, () => shownPage?.dir ?? panelDir(), () => renderBrowserHead());
$<HTMLFormElement>('browserForm').onsubmit = (e) => e.preventDefault();
const viewerAddress = $<HTMLInputElement>('viewerAddress');
addressField(viewerAddress, () => openDir, () => { $('viewerPath').classList.remove('hidden'); viewerAddress.parentElement!.classList.add('hidden'); });
$('viewerPath').onclick = () => {
  if (!openPath || editor || window.getSelection()?.toString()) return;
  $('viewerPath').classList.add('hidden');
  viewerAddress.parentElement!.classList.remove('hidden');
  viewerAddress.value = openPath;
  viewerAddress.focus();
};

/** Opens a file in the viewer: in place of the one shown, or in a tab of its own beside it. */
async function openFile(rel: string, { keepScroll = false, over, tab = false, edit = false, lines: marked, link = false, preview = true, dir }: { keepScroll?: boolean; over?: Pane; tab?: boolean; edit?: boolean; lines?: Lines; link?: boolean; preview?: boolean; dir?: string } = {}) {
  if (inTextMode() && !keepScroll) return void tmOpen(rel); // (the text mode works on the files: opened there)
  const body = $('viewerBody');
  const current = shownFile();
  // (drawn again: in its own project; a tab, in the one given; else in the project the files card shows)
  const home = dir ?? (keepScroll ? openDir : fileDir(paneOfFolder() ?? focused));
  if (!leaveEditor(home === openDir ? rel : null)) return;
  const existing = viewerTabs.find((t) => t.path === rel && t.dir === home);
  const again = Boolean(existing) && existing === current;
  if (current && !again) current.scroll = body.scrollTop;
  const known = current || dir !== undefined ? existing : undefined; // (opened again from the tree after the panel closed: from its top, no mark left)
  const scroll = keepScroll && again ? body.scrollTop : again ? 0 : known?.scroll ?? 0;
  const marks = link ? marked : marked ?? known?.lines; // (a tab shown again: the lines of its link still marked; a link, its own lines or none)
  viewerPane = paneOfDir(home) ?? focused;
  if (over || !panelsOpen || !existing) panelOver(over ?? paneForFile());
  let read: Viewed;
  try {
    read = await inPane(viewerPane ?? focused, () => window.api.readFile(rel));
  } catch (e) {
    if (keepScroll) return; // file deleted meanwhile: leave the viewer as is
    read = { path: rel, kind: 'error', message: errorMessage(e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
  }
  const f = read;
  if (!again) viewerSelection = null;
  openPath = f.path;
  openDir = home;
  let own = viewerTabs.find((t) => t.path === f.path && t.dir === home);
  if (own) {
    if (marked || link || !known) { own.lines = marked; own.previewed = preview; } // (a link followed again: its lines, or none)
  } else {
    const last = lastFile.get(home);
    own = { kind: 'file', n: 0, path: f.path, dir: home, owner: f.path.startsWith('.poney/') ? sessionOf(viewerPane ?? focused) : null, scroll, state: home === listedDir ? treeStates[f.path] : undefined, lines: marks, previewed: preview };
    const beside = tab && (shownTab() ?? last);
    own.n = !tab && last ? last.n : beside && beside.dir === home ? placeAfter(beside.n) : placeAfter();
    if (!tab && last) viewerTabs = viewerTabs.filter((t) => t !== last); // (a click replaces the file shown)
    viewerTabs.push(own);
  }
  lastFile.set(home, own);
  if (browserShown() || shownDiff || panelAgent !== null) swapPanel();
  closeBrowser({ now: true });
  if (panelAgent) closeAgentPanel(); // (one side panel at a time)
  if (liveBubble) closeLivePanel();
  closeDiffPanel();
  $('viewer').classList.remove('hidden');
  renderTabs();
  const outside = f.kind !== 'error' && Boolean(f.outside);
  $('viewerPath').textContent = `\u200e${outside ? shortPath(f.path) : f.path}`; // (the mark keeps a leading dot first in the right-to-left line)
  $('viewerPath').title = outside ? `${f.path} — hors du projet, en lecture seule` : f.path;
  $('viewer').classList.toggle('outside', outside); // (no editing, no opening: only its folder)
  if (!again && !outside) showOpeners(f.path);
  document.querySelectorAll<HTMLElement>('.tree .node').forEach((n) => n.classList.toggle('active', n.dataset.path === f.path));

  if (findPage && findPage !== own.pdf?.page) closeFind();
  if (quoteFromPage && !again) hideQuoteBtn();
  $('viewer').classList.toggle('pdf', f.kind === 'pdf');
  const editable = f.kind === 'text' && !f.truncated && !outside;
  $<HTMLButtonElement>('viewerEdit').classList.toggle('hidden', !editable);
  if (editor?.path === f.path) return; // (being edited: the text typed stays, the file on disk is not drawn over it)
  showEditing(false);
  if (edit && editable) return startEditing(f.path, f.content);
  const markdownFile = f.kind === 'text' && /\.(md|markdown|mdx)$/i.test(f.path);
  const proseFile = f.kind === 'text' && /\.txt$/i.test(f.path);
  $<HTMLButtonElement>('viewerMode').classList.toggle('hidden', !markdownFile && !proseFile);
  const { previewed } = own;
  if ((markdownFile || proseFile) && f.kind === 'text' && (marks ? previewed : mdView === 'preview')) { // (a link's lines: formatted, whatever the setting is)
    $<HTMLButtonElement>('viewerMode').textContent = 'Code';
    $('viewerInfo').textContent = `${f.content.split('\n').length} lignes · ${formatSize(f.size)}${f.truncated ? ' · tronqué' : ''}`;
    if (markdownFile) showDocument(body, f);
    else showProse(body, f.content);
    if (marks && marks.from <= f.content.split('\n').length && markBlocks(body, marks, { bringIn: Boolean(marked) && !keepScroll }) && marked && !keepScroll) return; // (brought into view; else the tab's own scroll)
  } else if (f.kind === 'text') {
    if (markdownFile || proseFile) $<HTMLButtonElement>('viewerMode').textContent = 'Aperçu';
    const lines = f.content.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    $('viewerInfo').textContent = `${lines.length} lignes · ${formatSize(f.size)}${f.truncated ? ' · tronqué' : ''}`;
    const name = (f.path.split('/').pop() ?? '').toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : name;
    const lang = EXT_LANG[ext ?? ''];
    let html;
    if (f.content.length > 400_000) html = esc(f.content);
    else if (lang && hljs.getLanguage(lang)) html = hljs.highlight(f.content, { language: lang, ignoreIllegals: true }).value;
    else html = hljs.highlightAuto(f.content.slice(0, 100_000)).value + esc(f.content.slice(100_000));
    body.innerHTML = '<div class="code-view"><div class="gutter"></div><pre><code class="hljs"></code></pre></div>';
    body.querySelector<HTMLElement>('.gutter')!.textContent = lines.map((_, i) => i + 1).join('\n');
    body.querySelector<HTMLElement>('code')!.innerHTML = html;
    if (marks && marks.from <= lines.length) {
      markLines(body, marks);
      if (marked && !keepScroll) return; // (brought into view; else the tab's own scroll)
    }
  } else if (f.kind === 'image') {
    $('viewerInfo').textContent = formatSize(f.size);
    body.innerHTML = '';
    const img = document.createElement('img');
    img.src = f.src;
    img.alt = f.path;
    body.appendChild(img);
  } else if (f.kind === 'pdf') {
    $('viewerInfo').textContent = formatSize(f.size);
    body.replaceChildren();
    showPdf(own, f);
  } else {
    $('viewerInfo').textContent = f.size !== undefined ? formatSize(f.size) : '';
    const msg = f.kind === 'error' ? f.message : f.kind === 'binary' ? 'Fichier binaire : aperçu indisponible.' : 'Fichier trop volumineux pour l’aperçu.';
    body.innerHTML = `<div class="center">${esc(msg)}</div>`;
  }
  body.scrollTop = scroll;
}

// ---------- PDF: Chromium's own viewer (pages, zoom, printing), one per tab ----------
const isPage = (page: Webview | undefined, id: number) => Boolean(page && ready.has(page) && page.getWebContentsId() === id);
/** The PDF in view. */
function shownPdf() {
  const file = shownFile();
  return $('viewer').classList.contains('pdf') ? file?.pdf?.page : undefined;
}
function showPdf(tab: FileTab, f: { src: string; mtime: number }) {
  const { pdf } = tab;
  if (!pdf || pdf.src !== f.src) {
    pdf?.page.remove();
    const page = document.createElement('webview') as Webview;
    page.setAttribute('partition', 'persist:pdf');
    page.setAttribute('plugins', '');
    page.setAttribute('allowpopups', ''); // (its links: asked of the main process, which opens them in a tab)
    page.setAttribute('src', `${f.src}#navpanes=0`); // (the panel is narrow: without the pages' thumbnails, a click away)
    page.addEventListener('dom-ready', () => ready.add(page));
    page.addEventListener('focus', () => { findZone = 'viewer'; hideAddressMenu(); }); // (a click in it is not seen here)
    page.addEventListener('found-in-page', (e) => onFoundInPage(page, e));
    $('viewerPdf').appendChild(page);
    tab.pdf = { page, src: f.src, mtime: f.mtime };
  } else if (pdf.mtime !== f.mtime) {
    pdf.mtime = f.mtime;
    void reloadPdf(pdf.page);
  }
  for (const page of $('viewerPdf').children) page.classList.toggle('current', page === tab.pdf?.page);
}
/** Written again (by the agent, say): the new one, at the page that was in view. */
async function reloadPdf(page: Webview) {
  if (!ready.has(page)) return;
  if (page === findPage) closeFind();
  const at = await window.api.pdfPage(page.getWebContentsId());
  const url = new URL(page.getURL());
  url.hash = `navpanes=0&page=${at}`;
  await page.loadURL(url.href).catch(() => {});
  if (page.isConnected) page.reload(); // (the same file with another page: read again only so)
}
/** The PDFs whose tab is gone. */
function dropPdfs() {
  for (const page of $('viewerPdf').children) if (!viewerTabs.some((t) => t.pdf?.page === page)) page.remove();
}
// A selection in a PDF: the "Citer" button where it ends.
window.api.onPdfSelection(({ id, text, page, x, y }) => {
  const file = shownFile();
  if (!file || !isPage(shownPdf(), id)) return;
  if (!text.trim()) return void (quoteFromPage && hideQuoteBtn());
  const box = $('viewerPdf').getBoundingClientRect(); // (the pointer can be elsewhere: ⌘A)
  const within = (v: number, from: number, to: number) => Math.min(Math.max(v, from + 40), to - 40);
  showQuoteAt(within(x, box.left, box.right), within(y, box.top, box.bottom), { text: text.trim(), from: `\`${file.path}\` (p. ${page})`, key: sessionOf(viewerPane ?? focused) });
});

/** The lines a link points at: marked, and brought to the upper third of the viewer. */
function markLines(body: HTMLElement, { from, to }: Lines) {
  const pre = body.querySelector<HTMLElement>('.code-view pre')!;
  const height = parseFloat(getComputedStyle(pre).lineHeight) || 20;
  const top = pre.offsetTop + parseFloat(getComputedStyle(pre).paddingTop) + (from - 1) * height;
  const mark = body.querySelector('.code-view')!.appendChild(div('line-mark'));
  mark.style.top = `${top}px`;
  mark.style.height = `${(to - from + 1) * height}px`;
  body.scrollTop = Math.max(0, top - body.clientHeight / 3);
}

/** The same in the formatted view: the blocks these lines are in. False when there are none. */
function markBlocks(body: HTMLElement, lines: Lines, { bringIn = true } = {}): boolean {
  const all = [...body.querySelectorAll<HTMLElement>('[data-lines]')].map((el) => {
    const [from, to] = (el.dataset.lines ?? '').split('-').map(Number);
    return { el, from, to };
  });
  const [first, ...rest] = blocksAt(all, lines);
  if (!first) return false;
  for (const { el } of [first, ...rest]) if (!el.parentElement?.closest('.block-mark')) el.classList.add('block-mark');
  for (let d = first.el.closest('details'); d; d = d.parentElement?.closest('details') ?? null) d.open = true;
  // (in a long block, to the line's place in it)
  if (!bringIn) return true;
  const into = Math.min(1, Math.max(0, lines.from - first.from) / (first.to - first.from + 1));
  const bring = () => {
    const box = first.el.getBoundingClientRect();
    const top = box.top - body.getBoundingClientRect().top + body.scrollTop + box.height * into;
    body.scrollTop = Math.max(0, top - body.clientHeight / 3);
  };
  bring();
  // (the panel widens as it opens, and its text wraps again: kept in view meanwhile, unless the user scrolls)
  const resized = new ResizeObserver(bring);
  resized.observe(body.firstElementChild!);
  const stop = () => {
    resized.disconnect();
    clearTimeout(timer);
    for (const ev of ['wheel', 'pointerdown', 'keydown']) body.removeEventListener(ev, stop);
  };
  const timer = setTimeout(stop, 800);
  for (const ev of ['wheel', 'pointerdown', 'keydown']) body.addEventListener(ev, stop, { passive: true });
  return true;
}

// ---------- editing a text file in the viewer ----------
let editor: { path: string; area: HTMLTextAreaElement; saved: string } | null = null;
const editorDirty = () => Boolean(editor && editor.area.value !== editor.saved);
/** Before the viewer shows something else than the file edited (rel; null: nothing): its changes are not lost unasked. */
function leaveEditor(rel: string | null) {
  if (!editor || editor.path === rel) return true;
  if (editorDirty() && !confirm(`Abandonner les modifications de « ${editor.path.split('/').pop()} » ?`)) return false;
  editor = null;
  showEditing(false);
  return true;
}
function showEditing(on: boolean) {
  $('viewer').classList.toggle('editing', on);
  // (an icon when it only opens the editor: the head is narrow, the file's path comes first)
  if (on) $<HTMLButtonElement>('viewerEdit').textContent = 'Enregistrer';
  else $<HTMLButtonElement>('viewerEdit').innerHTML = menuIconSvg('edit');
  $<HTMLButtonElement>('viewerEdit').classList.toggle('primary', on);
  $<HTMLButtonElement>('viewerEdit').classList.toggle('icon', !on);
  $<HTMLButtonElement>('viewerEdit').dataset.tip = on ? `Enregistrer (${MAC ? '⌘S' : 'Ctrl+S'})` : 'Modifier ce fichier';
  $<HTMLButtonElement>('viewerCancel').classList.toggle('hidden', !on);
}
function startEditing(path: string, text: string) {
  const body = $('viewerBody');
  const area = document.createElement('textarea');
  area.className = 'file-editor';
  area.spellcheck = false;
  area.value = text;
  body.replaceChildren(area);
  editor = { path, area, saved: text };
  showEditing(true);
  area.addEventListener('keydown', (e) => {
    if ((MAC ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveEditor();
    } else if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      document.execCommand('insertText', false, '\t'); // (kept in the undo history)
    }
  });
  area.focus();
  area.setSelectionRange(0, 0);
}
async function saveEditor() {
  if (!editor) return;
  const { path, area } = editor;
  try {
    await inPane(viewerPane ?? focused, () => window.api.writeFile(path, area.value));
  } catch (e) {
    return alert(errorText(e));
  }
  editor = null;
  await openFile(path, { keepScroll: true });
}
$<HTMLButtonElement>('viewerEdit').onclick = () => {
  if (editor) return void saveEditor();
  if (openPath) void openFile(openPath, { keepScroll: true, edit: true });
};
$<HTMLButtonElement>('viewerCancel').onclick = () => {
  if (!editor || (editorDirty() && !confirm('Abandonner les modifications ?'))) return;
  const path = editor.path;
  editor = null;
  void openFile(path, { keepScroll: true });
};

// ---------- Markdown documents: formatted view by default, code view on demand ----------
let mdView = 'preview';
try { mdView = localStorage.getItem('mdView') || 'preview'; } catch {}
$<HTMLButtonElement>('viewerMode').onclick = () => {
  // (from what is shown, not the setting: a link's lines show formatted whatever the setting is)
  const toPreview = $<HTMLButtonElement>('viewerMode').textContent === 'Aperçu';
  mdView = toPreview ? 'preview' : 'code';
  const tab = shownFile();
  try { localStorage.setItem('mdView', mdView); } catch {}
  if (openPath) void openFile(openPath, { lines: tab?.lines, preview: toPreview, dir: openDir }); // (its link's lines stay in view)
};

/** A path relative to the folder of `from` (both relative to the project), or null if outside or not a file. */
function resolveLink(from: string, href: string) {
  if (!href || /^[a-z][\w+.-]*:/i.test(href) || href.startsWith('#') || href.startsWith('/')) return null;
  const parts = from.split('/').slice(0, -1);
  for (const seg of decodeURI(href.split(/[?#]/)[0]).split('/')) {
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/') || null;
}

/** A text file as a page: its paragraphs wrapped, its web addresses as links. */
function showProse(body: HTMLElement, text: string) {
  const doc = document.createElement('article');
  doc.className = 'md-doc prose-doc';
  doc.innerHTML = proseHtml(text);
  doc.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
    if (!a) return;
    e.preventDefault();
    window.open(a.getAttribute('href') ?? '');
  });
  body.replaceChildren(doc);
}

function showDocument(body: HTMLElement, f: ViewedFile & { kind: 'text' }) {
  body.innerHTML = '';
  const doc = document.createElement('article');
  doc.className = 'md-doc';
  doc.innerHTML = DOMPurify.sanitize(documentHtml(f.content, { lines: true }));
  body.appendChild(doc);
  doc.querySelectorAll<HTMLElement>('pre code').forEach((el) => {
    const lang = (el.className.match(/language-([\w+-]+)/) || [])[1];
    if (lang && hljs.getLanguage(lang)) el.innerHTML = hljs.highlight(el.textContent, { language: lang, ignoreIllegals: true }).value;
    el.classList.add('hljs');
  });
  // Images of the project: loaded through the app (remote ones are not loaded).
  doc.querySelectorAll<HTMLImageElement>('img').forEach(async (img) => {
    const rel = resolveLink(f.path, img.getAttribute('src') ?? '');
    if (!rel) return;
    try {
      const r = await window.api.readFile(rel);
      if (r.kind === 'image') img.src = r.src;
    } catch {}
  });
  // Links: web pages in the browser, project files in the viewer, never in this window.
  doc.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('a[href]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (/^(https?:|mailto:)/i.test(href)) window.open(href);
    else if (href.startsWith('#')) {
      const id = decodeURIComponent(href.slice(1)).toLowerCase();
      const h = [...doc.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')].find((x) => x.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') === id);
      h?.scrollIntoView({ block: 'start' });
    } else {
      const rel = resolveLink(f.path, href);
      if (rel) openFile(rel);
    }
  });
}

$<HTMLButtonElement>('viewerReload').onclick = () => openPath && openFile(openPath, { keepScroll: true });
$<HTMLButtonElement>('viewerOpen').onclick = () => openPath && inPane(viewerPane ?? focused, () => window.api.openFileExternal(openPath!));

// ---------- the applications that open the file shown: the default one's icon on "Ouvrir", the others in a menu ----------
const openers = new Map<string, Promise<OpeningApps>>(); // (by extension: they rarely change)
/** The applications that open a file (through the pane its project is read in, or the one worked in). */
function appsFor(rel: string, p: Pane | null) {
  const name = rel.split('/').pop() ?? rel;
  const key = name.includes('.') ? name.split('.').pop()!.toLowerCase() : rel;
  let apps = openers.get(key);
  if (!apps) openers.set(key, apps = inFilePane(p, () => window.api.appsToOpen(rel)).catch(() => ({ default: null, others: [] })));
  return apps;
}
/** A call through a pane, or through the one worked in. */
function inFilePane<T>(p: Pane | null, fn: () => T): T {
  return p ? inPane(p, fn) : fn();
}
/** The menu of the applications that open a file, at (x, y). */
async function openWithMenu(rel: string, p: Pane | null, x: number, y: number) {
  const apps = await appsFor(rel, p);
  const open = (app: string | null) => inFilePane(p, () => window.api.openFileWith(rel, app)).catch((err: unknown) => { $('status').textContent = errorText(err); });
  const items: (MenuItem | '-')[] = [];
  if (apps.default) items.push({ label: `${apps.default.name} (par défaut)`, icon: apps.default.icon, strong: true, run: () => open(apps.default!.path) });
  if (apps.others.length) items.push('-', ...apps.others.map((a) => ({ label: a.name, icon: a.icon, run: () => open(a.path) })));
  if (items.length) items.push('-');
  items.push({ glyph: 'openWith', label: 'Autre application…', run: () => open(null) });
  showContextMenu(x, y, 'Ouvrir avec', items);
}
async function showOpeners(rel: string) {
  const found = await appsFor(rel, viewerPane ?? focused);
  if (rel !== openPath) return; // (another file since)
  const btn = $<HTMLButtonElement>('viewerOpen');
  btn.innerHTML = found.default?.icon ? `<img class="app-icon" src="${esc(found.default.icon)}" alt="">Ouvrir` : 'Ouvrir';
  btn.title = found.default ? `Ouvrir avec ${found.default.name}` : 'Ouvrir avec l’application par défaut';
  $('viewerOpenWith').classList.toggle('hidden', window.api.platform !== 'darwin');
}
$<HTMLButtonElement>('viewerOpenWith').innerHTML = CHEVRON;
$<HTMLButtonElement>('viewerOpenWith').onclick = (e) => {
  e.stopPropagation();
  if (!openPath) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  openWithMenu(openPath, viewerPane ?? focused, r.right - 220, r.bottom + 4);
};

// ---------- renaming and deleting a file (the tree, the tabs) ----------
const BUSY = 'Un agent travaille dans ce projet en ce moment';
/** Its name becomes a field: Enter or leaving it renames, Escape gives up. */
function startFileRename(nameEl: HTMLElement, rel: string, p: Pane | null) {
  const old = rel.split('/').pop() ?? rel;
  const field = document.createElement('input');
  field.className = 'rename-file';
  field.value = old;
  field.spellcheck = false;
  nameEl.replaceWith(field);
  field.focus();
  const dot = old.lastIndexOf('.');
  field.setSelectionRange(0, dot > 0 ? dot : old.length); // (the name, not its extension)
  let done = false;
  const finish = (keep: boolean) => {
    if (done) return;
    done = true;
    field.replaceWith(nameEl);
    const name = field.value.trim();
    if (keep && name && name !== old) renameFile(rel, name, p);
    else { renderTabs(); refreshTree(); } // (what was not drawn meanwhile)
  };
  field.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  field.onblur = () => finish(true);
  for (const type of ['click', 'dblclick', 'mousedown', 'auxclick'] as const) field.addEventListener(type, (e) => e.stopPropagation());
  field.draggable = false;
}
async function renameFile(rel: string, name: string, p: Pane | null) {
  if (await inFilePane(p, () => window.api.projectBusy()).catch(() => false)
    && !confirm(`${BUSY} : renommer « ${rel.split('/').pop()} » peut gêner son travail. Renommer quand même ?`)) return renderTabs();
  let to: string;
  try {
    to = await inFilePane(p, () => window.api.renameFile(rel, name));
  } catch (e) {
    alert(errorText(e));
    return renderTabs();
  }
  const dir = fileDir(p ?? focused);
  for (const t of viewerTabs) if (t.path === rel && t.dir === dir) t.path = to;
  if (editor?.path === rel) editor.path = to; // (a file renamed while edited: still edited, under its name)
  if (openPath === rel && openDir === dir) {
    openPath = to;
    openFile(to, { keepScroll: true });
  }
  renderTabs();
  refreshTree();
}
async function trashFile(rel: string) {
  const busy = await window.api.projectBusy().catch(() => false);
  if (!confirm(`Mettre « ${rel.split('/').pop()} » à la corbeille ?${busy ? `\n\n${BUSY} : il pourrait en avoir besoin.` : ''}`)) return;
  try {
    await window.api.trashFile(rel);
  } catch (e) {
    alert(errorText(e));
    return;
  }
  const tab = viewerTabs.find((t) => t.path === rel && t.dir === viewDir());
  if (tab) closeTab(tab);
  refreshTree();
}
$('viewerReveal').innerHTML = `${FILE_MANAGER_ICON}${FILE_MANAGER_NAME}`;
$('viewerReveal').title = `Afficher dans ${FILE_MANAGER}`;
$<HTMLButtonElement>('viewerReveal').onclick = () => openPath && window.api.revealFile(openPath);

// ---------- system prompt ----------
let promptInfo: SystemPromptView | null = null;

const errorText = (e: unknown) => errorMessage(e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// ---------- conversation settings: its steps and its system prompt ----------
const convDialog = $<HTMLDialogElement>('convDialog');
const showConvPage = navDialog(convDialog);
let openedSteps: string | null = null;

async function refreshPromptBadge() {
  const head = headOf(focused);
  let steps = null;
  try {
    steps = await window.api.getSteps();
    promptInfo = await window.api.getSystemPrompt();
  } catch {
    promptInfo = null;
  }
  $('convBadge').classList.toggle('hidden', !steps && !promptInfo?.custom);
  head?.classList.toggle('modified', Boolean(steps || promptInfo?.custom));
  return steps;
}

function updatePromptMeta() {
  const text = $<HTMLTextAreaElement>('promptText').value;
  const custom = text.trim() !== promptInfo!.default.trim();
  $('promptState').textContent = custom ? 'personnalisé' : 'par défaut';
  $('promptState').classList.toggle('custom', custom);
  $('promptTokens').textContent = `≈ ${Math.ceil(text.length / 3.2)} tokens`;
  $<HTMLButtonElement>('promptReset').disabled = !custom;
}

const convUnsaved = () => JSON.stringify(stepsForm()) !== openedSteps || $<HTMLTextAreaElement>('promptText').value !== (promptInfo!.custom ?? promptInfo!.default);
closeOnOutside(convDialog, convUnsaved);
const stepsForm = () => ({ before: $<HTMLTextAreaElement>('stepsBefore').value, after: $<HTMLTextAreaElement>('stepsAfter').value, afterOnlyIfChanged: $<HTMLInputElement>('stepsAfterOnlyIfChanged').checked, triage: $<HTMLInputElement>('stepsTriage').checked });

$<HTMLButtonElement>('convSettingsBtn').onclick = openConvSettings;
/** The steps and system prompt of the conversation in focus. */
async function openConvSettings() {
  const steps = await refreshPromptBadge();
  if (!promptInfo) return;
  $<HTMLTextAreaElement>('stepsBefore').value = steps?.before || '';
  $<HTMLTextAreaElement>('stepsAfter').value = steps?.after || '';
  $<HTMLInputElement>('stepsAfterOnlyIfChanged').checked = Boolean(steps?.afterOnlyIfChanged);
  $<HTMLInputElement>('stepsTriage').checked = steps?.triage !== false;
  openedSteps = JSON.stringify(stepsForm());
  $<HTMLTextAreaElement>('promptText').value = promptInfo!.custom ?? promptInfo!.default;
  $('promptNote').textContent = [
    'Ce prompt s’applique uniquement à la conversation en cours et est enregistré avec elle.',
    'Un prompt personnalisé est utilisé tel quel : il ne suit plus les interrupteurs Web / Terminal ni la commande de test (les outils désactivés restent bloqués).',
    promptInfo.running ? 'L’agent travaille : la modification s’appliquera au prochain message.' : '',
  ].filter(Boolean).join(' ');
  updatePromptMeta();
  showConvPage('steps');
  convDialog.showModal();
  $<HTMLTextAreaElement>('stepsBefore').focus();
  $<HTMLTextAreaElement>('promptText').setSelectionRange(0, 0);
  $<HTMLTextAreaElement>('promptText').scrollTop = 0;
}
$<HTMLTextAreaElement>('promptText').addEventListener('input', updatePromptMeta);
$<HTMLButtonElement>('promptReset').onclick = () => {
  $<HTMLTextAreaElement>('promptText').value = promptInfo!.default;
  updatePromptMeta();
};
for (const id of ['convCancel', 'convClose']) $(id).onclick = () => convDialog.close();
$<HTMLButtonElement>('convSave').onclick = async () => {
  try {
    if (JSON.stringify(stepsForm()) !== openedSteps) await window.api.setSteps(stepsForm());
    if ($<HTMLTextAreaElement>('promptText').value !== (promptInfo!.custom ?? promptInfo!.default)) await window.api.setSystemPrompt($<HTMLTextAreaElement>('promptText').value);
  } catch (e) {
    showConvPage('prompt');
    $('promptNote').textContent = errorText(e);
    return;
  }
  convDialog.close();
  refreshPromptBadge();
  refreshGauge();
};

// ---------- context gauge ----------
const fmtTokens = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));

/** A context gauge: the conversation's (under the input), or a sub-agent's (sub: on its card and in its panel). */
function renderGauge(c: ContextStats | null | undefined, g: HTMLElement = $('ctxGauge'), { sub = false } = {}) {
  g.classList.toggle('hidden', sub && !c);
  if (!c) {
    if (g.querySelector<HTMLElement>('.gauge-text')) g.querySelector<HTMLElement>('.gauge-text')!.textContent = sub ? '' : 'contexte';
    g.querySelector<HTMLElement>('.gauge-fill')!.style.width = '0';
    g.title = '';
    return;
  }
  if (c.agy) {
    // (agy says what the last call used, not the window: no bar, and it compacts by itself)
    g.querySelector<HTMLElement>('.gauge-fill')!.style.width = '0';
    g.querySelector<HTMLElement>('.gauge-mark')!.style.left = '100%';
    g.classList.remove('warn', 'full');
    if (g.querySelector<HTMLElement>('.gauge-text')) g.querySelector<HTMLElement>('.gauge-text')!.textContent = `${fmtTokens(c.used ?? 0)} tokens`;
    g.title = `Contexte utilisé : ${c.used ?? 0} tokens\nAntigravity ne donne pas la taille de la fenêtre du modèle, et compacte la conversation lui-même.`;
    return;
  }
  const { used = 0, numCtx = 0, compactAt = 0, limit = 0, settingCtx = 0 } = c;
  const pct = Math.min(100, (used / numCtx) * 100);
  g.querySelector<HTMLElement>('.gauge-fill')!.style.width = `${pct}%`;
  g.querySelector<HTMLElement>('.gauge-mark')!.style.left = `${(compactAt / numCtx) * 100}%`;
  if (g.querySelector<HTMLElement>('.gauge-text')) g.querySelector<HTMLElement>('.gauge-text')!.textContent = `${fmtTokens(used)} / ${fmtTokens(numCtx)}`;
  g.classList.toggle('warn', used >= compactAt * 0.85);
  g.classList.toggle('full', used >= limit);
  if (c.claude) {
    g.title = `Contexte utilisé : ${c.used} tokens sur ${c.numCtx}\nCompactage automatique vers ${c.compactAt} tokens (trait vertical)`;
    return;
  }
  g.title = [
    `${sub ? 'Contexte du sous-agent' : 'Contexte utilisé'} (estimé) : ${c.used} tokens sur ${c.numCtx}`,
    `Compactage automatique seulement quand l’appel suivant ne tiendrait plus : vers ${c.compactAt} tokens (trait vertical)`,
    c.serverCtx && c.serverCtx < settingCtx
      ? `Le serveur a chargé le modèle avec ${c.serverCtx} tokens de contexte : c’est cette limite qui est utilisée (réglage : ${c.settingCtx})`
      : '',
    c.calibrated ? 'Estimation calibrée sur les comptes du serveur (marge 4 %)' : 'Estimation pas encore calibrée (marge 8 %)',
    c.measured ? `Dernière mesure du serveur : ${c.measured} tokens` : '',
    sub ? '' : 'Cliquer pour compacter maintenant',
  ].filter(Boolean).join('\n');
}

// With a Claude model: how much of the plan's session (5 hours) is used.
const resetDate = (iso: string | number) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })} à ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
};
const usesAgy = () => choice().engine === 'antigravity';
/** With an Antigravity model: its group's quota, the 5-hour one (the weekly one when it is what limits). */
async function refreshAgyUsage(g: HTMLElement) {
  const usage = await window.api.antigravityUsage().catch(() => null);
  const shown = usage?.fiveHour && !usage.fiveHour.disabled && (usage.weekly?.remaining ?? 1) > 0 ? { limit: usage.fiveHour, name: 'session' } : usage?.weekly ? { limit: usage.weekly, name: 'semaine' } : null;
  g.classList.toggle('hidden', !usage || !shown || !usesAgy());
  if (!usage || !shown) return;
  const used = Math.round((1 - shown.limit.remaining) * 100);
  g.querySelector<HTMLElement>('.gauge-fill')!.style.width = `${Math.min(100, used)}%`;
  g.classList.toggle('warn', used >= 80);
  g.classList.toggle('full', used >= 100);
  g.querySelector<HTMLElement>('.gauge-text')!.textContent = `${shown.name} ${used} %`;
  const line = (name: string, l: typeof shown.limit | null) => (!l ? '' : l.disabled ? `${name} : sans objet pour l’instant` : `${name} : ${Math.round((1 - l.remaining) * 100)} % utilisés${l.resetsAt ? `, remise à zéro le ${resetDate(l.resetsAt)}` : ''}`);
  g.dataset.tip = [`Quota Antigravity (${usage.group})`, line('Limite de 5 heures', usage.fiveHour), line('Limite de la semaine', usage.weekly)].filter(Boolean).join('\n');
}
async function refreshUsage() {
  const g = $('usageGauge');
  if (usesAgy()) return refreshAgyUsage(g);
  const claude = usesClaude();
  const usage = claude ? await window.api.claudeUsage().catch(() => null) : null;
  g.classList.toggle('hidden', !usage || !claude);
  if (!usage) return;
  const used = Math.round(usage.utilization);
  g.querySelector<HTMLElement>('.gauge-fill')!.style.width = `${Math.min(100, used)}%`;
  g.classList.toggle('warn', used >= 80);
  g.classList.toggle('full', used >= 100);
  g.querySelector<HTMLElement>('.gauge-text')!.textContent = `session ${used} %`;
  g.dataset.tip = [
    `Session de votre abonnement : ${used} % utilisés${usage.resetsAt ? `. Remise à zéro le ${resetDate(usage.resetsAt)}` : ''}`,
    usage.weekly ? `Semaine : ${Math.round(usage.weekly.utilization)} % utilisés${usage.weekly.resetsAt ? `. Remise à zéro le ${resetDate(usage.weekly.resetsAt)}` : ''}` : '',
  ].filter(Boolean).join('\n');
}
setInterval(() => forPanes(refreshUsage), 5 * 60 * 1000);

async function refreshGauge() {
  refreshUsage();
  renderAttachments(); // (another conversation in the pane: not its files)
  const g = $('ctxGauge'); // (of this pane, whichever is worked in when the figures come)
  try {
    renderGauge(await window.api.getContext(), g);
  } catch {
    renderGauge(null, g);
  }
}


// ---------- each pane's controls ----------
// Bound in each pane, worked in when they are used: a press or the focus in a pane makes it the focused one.
function bindPane(p: Pane) {
  p.root.addEventListener('pointerdown', () => focusPane(p), true);
  p.root.addEventListener('focusin', () => focusPane(p), true);
  $<HTMLSelectElement>('effortSelect').addEventListener('change', (e) => setChoice({ effort: (e.target as HTMLInputElement).value as Effort }));
  $<HTMLSelectElement>('modeSelect').addEventListener('change', (e) => setChoice({ mode: (e.target as HTMLInputElement).value }));

  $<HTMLButtonElement>('notebookOpenBtn').onclick = () => { const n = notebookModel(); if (n) openPage(notebookUrl(n.id), { dir: activeDir() }); };
  $<HTMLButtonElement>('modelPicker').onclick = async (e) => {
    e.stopPropagation();
    if (!$('modelMenu').classList.contains('hidden')) return closeModelMenu();
    settings = await window.api.getSettings(); // (has it started since?)
    if (claude.accounts.some((a) => !a.loggedIn)) claude = await window.api.claudeStatus().catch(() => claude); // (logged in since?)
    openModelMenu();
    refreshModels(); // (a server started or stopped since)
  };
  $('modelMenu').onclick = (e) => e.stopPropagation();

  $<HTMLInputElement>('autoApprove').onchange = async (e) => {
    settings = await window.api.setConfig({ approval: (e.target as HTMLInputElement).checked ? 'auto' : 'ask' });
    renderSettings();
  };
  for (const flag of ['webEnabled', 'shellEnabled', 'torEnabled', 'subagentsEnabled']) {
    $(flag).onchange = async (e) => {
      settings = await window.api.setConfig({ [flag]: (e.target as HTMLInputElement).checked });
      renderSettings();
    };
  }

  $<HTMLButtonElement>('memoryBtn').onclick = () => $('memoryPanel').classList.toggle('hidden');
  $<HTMLButtonElement>('memoryClose').onclick = () => $('memoryPanel').classList.add('hidden');
  $<HTMLFormElement>('memoryForm').onsubmit = (e) => {
    e.preventDefault();
    const v = $<HTMLInputElement>('memoryInput').value.trim();
    if (!v) return;
    $<HTMLInputElement>('memoryInput').value = '';
    saveMemory([...memoryNotes, v]);
  };

  input.addEventListener('input', noteDraft);

  sendBtn.onclick = submit;
  $<HTMLButtonElement>('attachBtn').onclick = () => toggleAttachMenu(p);
  // Pasted: an image becomes a file attached, and so does a text too long for the box.
  p.input.addEventListener('paste', (e) => {
    const data = e.clipboardData;
    if (!data) return;
    const images = [...data.files].filter((f) => f.type.startsWith('image/'));
    const text = data.getData('text/plain');
    if (images.length) {
      e.preventDefault();
      void attach(p, () => Promise.all(images.map(async (f) => window.api.attachData(pastedName(f), new Uint8Array(await f.arrayBuffer())))));
    } else if (usesNotebook()) {
      return; // (it reads no file: pasted as is)
    } else if (text.length > LONG_PASTE || text.split('\n').length > LONG_PASTE_LINES) {
      e.preventDefault();
      void attach(p, async () => [await window.api.attachData(`texte collé ${stamp()}.${/^\s*[[{]/.test(text) ? 'json' : 'txt'}`, text)]);
    }
  });
  // Dropped on the input: files of the Finder, or of the files panel.
  const box = p.root.querySelector<HTMLElement>('.composer-box')!;
  const attachable = (e: DragEvent) => Boolean(draggedEntry) || (Boolean(e.dataTransfer?.types.includes('Files')) && !draggedFile && !draggedImage);
  box.addEventListener('dragover', (e) => {
    if (!attachable(e)) return;
    e.preventDefault();
    e.stopPropagation(); // (not the chat's: a file of the panel would open over it)
    showDropZone(null);
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    box.classList.add('drop-attach');
  });
  box.addEventListener('dragleave', (e) => { if (!(e.relatedTarget instanceof Node && box.contains(e.relatedTarget))) box.classList.remove('drop-attach'); });
  box.addEventListener('drop', (e) => {
    box.classList.remove('drop-attach');
    if (!attachable(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const entry = draggedEntry;
    draggedEntry = draggedFile = null;
    const paths = entry ? [] : [...(e.dataTransfer?.files ?? [])].map((f) => window.api.pathOf(f)).filter(Boolean);
    void attach(p, () => window.api.attachFiles(paths, entry ? [entry] : []));
  });
  input.addEventListener('keydown', (e) => {
    if (skillKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });

  input.addEventListener('input', updateSkillMenu);
  input.addEventListener('blur', hideSkillMenu);
  skillMenu.addEventListener('mousedown', (e) => {
    e.preventDefault(); // (the input keeps the focus)
    const row = (e.target as HTMLElement).closest<HTMLElement>('.skill-row');
    if (row) acceptSkill(Number(row.dataset.i));
  });

  input.addEventListener('input', autosize);

  transcript.addEventListener('mouseup', () => setTimeout(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return hideQuoteBtn();
    const range = sel.getRangeAt(0);
    if (!transcript.contains(range.commonAncestorContainer) || !sel.toString().trim()) return hideQuoteBtn();
    showQuoteBtn(range, false);
  }, 0));

  $<HTMLButtonElement>('ctxGauge').onclick = async () => {
    if (running || external()) return; // (the Claude and Antigravity harnesses compact by themselves)
    if (!confirm('Compacter maintenant ? Les anciens messages seront remplacés par un résumé (le fil affiché reste intact).')) return;
    const p = pane;
    setRunning(true);
    stopRunTimer();
    $('status').textContent = 'Compactage…';
    let message = '';
    try {
      const r = await window.api.compactContext();
      if (!r.compacted) message = r.reason || 'Rien à compacter.';
    } catch (e) {
      inPane(p, () => {
        transcript.querySelector<HTMLElement>('.compaction.pending')?.remove();
        add(div('error', esc(errorText(e))));
      });
    } finally {
      inPane(p, () => {
        setRunning(false);
        $('status').textContent = message;
        refreshGauge();
      });
    }
  };
}
for (const p of panes) inPane(p, () => bindPane(p));

// ---------- the side panel's width ----------
// Its left edge drags to widen or narrow it (a double click: back to the default); the width is
// kept, for every panel (a file, a sub-agent, a diff). Not in a split view: it covers one pane there.
const PANEL_MIN = 360;
function setPanelWidth(px: number | null) {
  if (px === null) document.body.style.removeProperty('--panel-w');
  else document.body.style.setProperty('--panel-w', `${Math.round(px)}px`);
}
try {
  const kept = Number(localStorage.getItem('panelWidth'));
  if (kept >= PANEL_MIN) setPanelWidth(kept);
} catch {}
for (const panel of document.querySelectorAll<HTMLElement>('.viewer')) {
  const grip = panel.appendChild(div('panel-resizer'));
  grip.setAttribute('aria-hidden', 'true');
  grip.title = 'Glisser pour redimensionner (double-clic : taille par défaut)';
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || document.body.classList.contains('split')) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const { right, width } = panel.getBoundingClientRect();
    // (at most what the conversations can give: they keep their own minimum width)
    const chats = $('chats');
    const most = width + chats.offsetWidth - (parseFloat(getComputedStyle(chats).minWidth) || 0);
    document.body.classList.add('panel-resizing');
    const move = (ev: PointerEvent) => setPanelWidth(Math.max(PANEL_MIN, Math.min(right - ev.clientX, most)));
    const up = () => {
      grip.removeEventListener('pointermove', move);
      document.body.classList.remove('panel-resizing');
      try { localStorage.setItem('panelWidth', String(panel.getBoundingClientRect().width)); } catch {}
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up, { once: true });
    grip.addEventListener('pointercancel', up, { once: true });
  });
  grip.addEventListener('dblclick', () => {
    setPanelWidth(null);
    try { localStorage.removeItem('panelWidth'); } catch {}
  });
}

// ---------- init ----------
document.body.classList.add(`platform-${window.api.platform}`);
/** The splash fades out, then goes. */
function hideSplash() {
  const splash = document.getElementById('splash');
  if (!splash || splash.classList.contains('gone')) return;
  splash.classList.add('gone');
  setTimeout(() => splash.remove(), 300);
}
setTimeout(hideSplash, 15000); // (an init that failed: the interface all the same)
settings = await window.api.getSettings();
renderSettings();
refreshModels();
const listed = refreshConversations();
const tree = refreshTree();
refreshPromptBadge();
refreshGauge();
// Window reloaded (after a crash) while a conversation was open: draw it again.
const session = await window.api.currentSession();
settings = session.settings;
const { partner } = await window.api.listConversations();
if (session.events.length || session.partial || partner) showSession(session);
else if (activeProject() !== defaultProject()) await newConversationHere(); // (the same page as a new conversation)
else {
  clearTranscript();
  setInput(session.draft || '');
}
// (and the other one of a split view, on the side it was)
pairs = settings.pairs ?? [];
const beside = partner ? await window.api.sessionView(partner).catch(() => null) : null;
if (beside) {
  const p = otherPane(focused);
  p.active = beside.settings.active;
  const pr = pairs.find((x) => samePair(x, session.session, beside.session));
  if (pr?.left === beside.session) leftPane = p;
  if (pr) splitAt = pr.at;
  setSplit(true);
  inPane(p, () => {
    showSession(beside);
    renderPaneSettings();
    refreshGauge();
  });
  refreshConversations();
} else if (partner) await window.api.unsplit(session.session);
else {
  // (the app restarted: the pair shown when it closed)
  const pr = pairs.find((x) => x.left === settings.pairShown);
  if (pr) await showPair(pr);
}
input.focus();
// The splash goes once the conversations and the files are drawn: never an empty interface.
await Promise.all([listed, tree]).catch(() => {});
hideSplash();
void window.api.appReady();
