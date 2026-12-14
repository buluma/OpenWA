/**
 * Alerts for new incoming messages on the Chats page: a short tone and a browser notification. They are off until
 * the person using the dashboard turns them on for a session, with the bell in the chat list's header, and the
 * choice is kept per session in this browser, as the theme is.
 *
 * What is announced is decided here, apart from the page, so that the rules can be tested: an incoming message that
 * arrived just now, in a chat that is not muted, and not in the chat on screen while the page has the focus. What the
 * notification says is decided here too: the chat's name as the list titles it, and the text, or the kind of message
 * for one without text.
 */
import type { Chat, ChatKind } from '../services/api';
import { chatDisplayName } from './chatIdentity.ts';
import { parsePhoneFromJid } from './formatPhone.ts';

// Graphemes, not code points: a flag, a family emoji or a letter with combining marks is several code points
// and must not be cut inside. A browser without Segmenter (Firefox before 125) counts code points instead.
const segmenter =
  typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function graphemes(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), part => part.segment) : Array.from(text);
}

export const MESSAGE_ALERTS_KEY = 'openwa_message_alerts';

/**
 * The sessions alerts are on for in this browser, stored as a JSON array of their ids. Missing, unreadable or
 * unexpected storage counts as none on.
 */
export function readMessageAlertsState(): Set<string> {
  try {
    const raw = localStorage.getItem(MESSAGE_ALERTS_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some(id => typeof id !== 'string' || id === '')) return new Set();
    return new Set(parsed as string[]);
  } catch {
    return new Set();
  }
}

/** The choice after turning `sessionId` on or off, as a new set. An empty id is never on. */
export function nextMessageAlertsState(state: ReadonlySet<string>, sessionId: string, on: boolean): Set<string> {
  const ids = new Set(state);
  if (on && sessionId) ids.add(sessionId);
  else ids.delete(sessionId);
  return ids;
}

export function persistMessageAlertsState(state: ReadonlySet<string>): void {
  try {
    if (state.size === 0) localStorage.removeItem(MESSAGE_ALERTS_KEY);
    else localStorage.setItem(MESSAGE_ALERTS_KEY, JSON.stringify([...state]));
  } catch {
    // Storage may be unavailable or full; the choice then lasts as long as the page.
  }
}

// A message older than this when it arrives was delivered late, as when a session catches up after a gap, and is not
// announced: the list and the unread counts show it, and a catch-up of many messages would otherwise ring for each.
export const ALERT_MAX_AGE_MS = 5 * 60_000;

/** The fields of a live `message.received` / `message.sent` frame the alert reads. */
export interface AlertMessage {
  id: string;
  chatId: string;
  body?: string;
  type: string;
  /** Epoch seconds, as WhatsApp dated the message. */
  timestamp: number;
  fromMe?: boolean;
  kind?: ChatKind;
  /** The sender of a group post, and the push name of a 1:1 sender. */
  contact?: { name?: string; pushName?: string };
}

/** Whether a chat is muted at `now`: a mute with no end (expiry 0 or none) or one that ends later. */
export function isChatMuted(chat: Pick<Chat, 'muted' | 'muteExpiration'>, now: number): boolean {
  return chat.muted && (!chat.muteExpiration || chat.muteExpiration > now);
}

/**
 * Whether an arriving message is announced. Not one the account sent (from this page, the phone or the API), a
 * deleted one, a call entry, a status or channel post, one older than ALERT_MAX_AGE_MS at `now` (the gateway's time of
 * the frame), one in a muted or archived chat (`chat` is the chat's row in the list, when the list has one), or one in
 * the chat on screen while the page is visible and has the focus.
 */
export function shouldAlert(
  msg: AlertMessage,
  { chat, openChatId, attended, now }: { chat?: Chat; openChatId?: string; attended: boolean; now: number },
): boolean {
  if (msg.fromMe || msg.type === 'revoked' || msg.type === 'call') return false;
  if (msg.kind === 'status' || msg.kind === 'channel' || msg.chatId === 'status@broadcast') return false;
  if (!Number.isFinite(msg.timestamp) || now - msg.timestamp * 1000 > ALERT_MAX_AGE_MS) return false;
  if (chat && (chat.archived || isChatMuted(chat, now))) return false;
  return !(attended && openChatId === msg.chatId);
}

// Longest text a notification shows of a message, in characters as shown; the operating system cuts it shorter still.
const PREVIEW_MAX = 120;

/**
 * The title and text of the notification: the chat as the list titles it (the sender's push name for a chat the list
 * does not hold yet), and the message's text, or `typeLabel(type)` for a message without text (media, a location, a
 * contact card). A group post is prefixed with its sender, isolated so that a name written right to left does not
 * reorder the text after it.
 */
export function alertContent(
  msg: AlertMessage,
  chat: Chat | undefined,
  typeLabel: (type: string) => string,
): { title: string; body: string } {
  const group = chat ? chat.isGroup || chat.kind === 'group' : msg.kind === 'group' || msg.chatId.endsWith('@g.us');
  const sender = msg.contact?.pushName?.trim() || msg.contact?.name?.trim() || '';
  const title =
    (chat ? chatDisplayName(chat) : (!group && sender) || undefined) ??
    chatDisplayName({ id: msg.chatId, name: '', phone: parsePhoneFromJid(msg.chatId) ?? undefined });
  const text = msg.type === 'text' ? (msg.body ?? '').trim() : '';
  const shown = graphemes(text);
  const preview = text
    ? shown.length > PREVIEW_MAX
      ? `${shown
          .slice(0, PREVIEW_MAX - 1)
          .join('')
          .trimEnd()}…`
      : text
    : typeLabel(msg.type === 'text' ? 'unknown' : msg.type);
  return { title, body: group && sender ? `\u2068${sender}\u2069: ${preview}` : preview };
}

/**
 * What the browser lets the page do with notifications: `insecure` on a page served over plain http on another host
 * than localhost (a LAN or VPN address), where browsers withhold the Notification API or deny it without asking;
 * `unsupported` where there is no Notification API at all; otherwise the permission the site holds.
 */
export function notificationSupport(): 'insecure' | 'unsupported' | NotificationPermission {
  if (typeof window === 'undefined') return 'unsupported';
  if (window.isSecureContext === false) return 'insecure';
  if (typeof window.Notification !== 'function') return 'unsupported';
  return window.Notification.permission;
}

/** The notification tag: a second alert for the chat replaces the first instead of piling up beside it. */
export const alertTag = (sessionId: string, chatId: string): string => `openwa:${sessionId}:${chatId}`;

let audio: AudioContext | null = null;
let lastToneAt = 0;
// Messages that arrive together ring once.
const TONE_GAP_MS = 1_500;

function audioContext(): AudioContext | null {
  if (audio) return audio;
  const Context = typeof window === 'undefined' ? undefined : window.AudioContext;
  if (typeof Context !== 'function') return null;
  try {
    audio = new Context();
  } catch {
    return null;
  }
  return audio;
}

/**
 * Lets the tone play: called from a press, the one that turns alerts on or any press or key in a page with alerts on.
 * A browser keeps audio silent until the page has been interacted with, and a context started from a press is allowed
 * to play.
 */
export function primeAlertTone(): void {
  const context = audioContext();
  // Best effort: a refused resume leaves the tone silent until the next press.
  if (context && context.state !== 'running') void context.resume().catch(() => undefined);
}

/**
 * Plays two short notes, made with Web Audio rather than loaded, so the page fetches nothing for them. Silent when the
 * browser does not let the page play sound yet (no press since it loaded): a context the browser lets resume later
 * would otherwise ring for a message long gone.
 */
export function playAlertTone(now: number = Date.now()): void {
  if (now - lastToneAt < TONE_GAP_MS) return;
  const context = audioContext();
  if (!context) return;
  lastToneAt = now;
  const ring = () => {
    if (Date.now() - now > 1_000) return;
    try {
      const gain = context.createGain();
      gain.connect(context.destination);
      const start = context.currentTime;
      [880, 1320].forEach((frequency, i) => {
        const at = start + i * 0.14;
        const note = context.createOscillator();
        note.type = 'sine';
        note.frequency.value = frequency;
        note.connect(gain);
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
        note.start(at);
        note.stop(at + 0.13);
      });
    } catch {
      // No sound is better than a broken page.
    }
  };
  if (context.state === 'running') ring();
  else context.resume().then(ring, () => undefined);
}

/** Forgets the audio context and the last tone, for tests. */
export function resetAlertTone(): void {
  audio = null;
  lastToneAt = 0;
}
