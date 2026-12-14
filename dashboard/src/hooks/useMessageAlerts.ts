import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useToast } from './useToast';
import {
  MESSAGE_ALERTS_KEY,
  alertTag,
  nextMessageAlertsState,
  notificationSupport,
  persistMessageAlertsState,
  playAlertTone,
  primeAlertTone,
  readMessageAlertsState,
} from '../utils/messageAlerts';

/** One message to announce, already judged by `shouldAlert`. */
export interface MessageAlert {
  sessionId: string;
  messageId: string;
  chatId: string;
  title: string;
  body: string;
}

export interface MessageAlerts {
  /** Whether alerts are on for the session the page is showing. */
  enabled: boolean;
  /** The bell's press: turns alerts on or off for the session on screen, asking for notification permission when on. */
  toggle: () => void;
  /** Plays the tone and shows the notification, once per message, when that message's session is on. */
  alert: (message: MessageAlert) => void;
}

// How many announced messages are remembered, so that a frame delivered twice alerts once.
const SEEN_MAX = 500;

/**
 * New-message alerts for the Chats page, per session, in this tab. The page hears only the session it shows, so only
 * that session is announced. `onOpen` opens a chat from its notification's click; once the page is gone a click only
 * brings the window forward.
 */
export function useMessageAlerts(
  sessionId: string,
  onOpen: (sessionId: string, chatId: string) => void,
): MessageAlerts {
  const { t } = useTranslation();
  const { info, warning } = useToast();
  const [state, setState] = useState<Set<string>>(readMessageAlertsState);
  const stateRef = useRef(state);
  const sessionIdRef = useRef(sessionId);
  const onOpenRef = useRef(onOpen);
  const mounted = useRef(true);
  const seen = useRef(new Set<string>());

  useEffect(() => {
    sessionIdRef.current = sessionId;
    onOpenRef.current = onOpen;
  }, [sessionId, onOpen]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The choice made in another tab of this browser applies here too.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== MESSAGE_ALERTS_KEY && event.key !== null) return;
      const next = readMessageAlertsState();
      stateRef.current = next;
      setState(next);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // A browser keeps audio silent until the page has been used; any press in a page with alerts on lets the tone play.
  const enabled = state.has(sessionId);
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener('pointerdown', primeAlertTone);
    window.addEventListener('keydown', primeAlertTone);
    return () => {
      window.removeEventListener('pointerdown', primeAlertTone);
      window.removeEventListener('keydown', primeAlertTone);
    };
  }, [enabled]);

  // Turning alerts on is the press that may ask for notification permission. A page over plain http on a LAN or VPN
  // address, a browser that cannot show notifications, or a site they are blocked for, keeps the tone (Web Audio needs
  // no secure context), and the press says why nothing will be shown.
  const toggle = useCallback(() => {
    const currentId = sessionIdRef.current;
    if (!currentId) return;
    const nextOn = !stateRef.current.has(currentId);
    const next = nextMessageAlertsState(stateRef.current, currentId, nextOn);
    stateRef.current = next;
    setState(next);
    persistMessageAlertsState(next);
    if (!nextOn) return;
    primeAlertTone();
    const support = notificationSupport();
    if (support === 'insecure') {
      info(t('chats.alerts.insecure'));
      return;
    }
    if (support === 'unsupported') {
      info(t('chats.alerts.unsupported'));
      return;
    }
    if (support === 'denied') {
      warning(t('chats.alerts.blocked'));
      return;
    }
    if (support === 'granted') return;
    window.Notification.requestPermission().then(
      permission => {
        if (permission === 'denied') warning(t('chats.alerts.blocked'));
      },
      () => undefined,
    );
  }, [info, warning, t]);

  const alert = useCallback(({ sessionId: messageSessionId, messageId, chatId, title, body }: MessageAlert) => {
    if (!mounted.current || !stateRef.current.has(messageSessionId)) return;
    // A message whose id could not be read has no key to tell a repeat by, so it is not held to one.
    if (messageId) {
      const key = `${messageSessionId}\u0000${messageId}`;
      if (seen.current.has(key)) return;
      seen.current.add(key);
      if (seen.current.size > SEEN_MAX) seen.current.delete(seen.current.values().next().value as string);
    }
    playAlertTone();
    if (notificationSupport() !== 'granted') return;
    try {
      // renotify: a later message of the chat replaces this notification and is announced again, where the browser
      // supports it (Chromium); elsewhere it is replaced in place.
      const options: NotificationOptions & { renotify?: boolean } = {
        body,
        tag: alertTag(messageSessionId, chatId),
        dir: 'auto',
        renotify: true,
      };
      const notice = new window.Notification(title, options);
      notice.onclick = () => {
        window.focus();
        notice.close();
        if (mounted.current) onOpenRef.current(messageSessionId, chatId);
      };
    } catch {
      // Chrome on Android shows notifications only through a service worker, which the dashboard has not.
    }
  }, []);

  return { enabled, toggle, alert };
}
