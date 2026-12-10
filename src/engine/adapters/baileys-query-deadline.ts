import { EngineTransportError } from '../../common/errors/engine-transport.error';

/**
 * A deadline OpenWA owns, for Baileys calls whose outcome cannot be read from their return value.
 *
 * Baileys gives up on a query WhatsApp never answers only at its own `defaultQueryTimeoutMs` (60 s); since 7.1 it
 * then rejects with a 408 naming the query (see {@link isUnansweredQuery}) where 7.0 resolved `undefined`. Callers
 * downstream split two ways:
 *
 *  - those that can still tell the cases apart from the value — `onWhatsApp` resolves `undefined`
 *    where a real answer is an array — and those check the value directly instead of using this;
 *  - those that cannot, because the library discards the result. Every group and profile WRITE is
 *    in this second group: `groupLeave`, `groupUpdateSubject`, `groupSettingUpdate` and their
 *    siblings all `await groupQuery(...)` and return void, so before the library's own 60 s nothing
 *    tells a change WhatsApp confirmed from one it has not answered.
 *
 * For the second group a clock is the only discriminator there is. Shape follows
 * `withInboundDownloadTimeout` (inbound-media-cap.ts): an unref'd timer, cleared in a `finally`,
 * and the abandoned call's late rejection defused so it cannot surface unhandled.
 *
 * Abandoning the call does NOT cancel it — the underlying query settles on Baileys' own 60s clock
 * and is discarded. That is harmless here because nothing loops on it; where an unanswered query
 * drives a loop instead (`resyncAppState`), a deadline would hide the leak rather than stop it and
 * the fix belongs in the library.
 */
export async function withQueryDeadline<T>(work: Promise<T>, timeoutMs: number, detail: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  // Defuse a post-settle rejection from the call we may stop awaiting.
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new EngineTransportError(detail)), Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    // Baileys gave up on the query first (a caller budget past its 60 s): a 408 with no WhatsApp code a caller can
    // classify, which would reach the client as a 500. A write that timed out (`promiseTimeout`, `data: { stack }`)
    // stays as it is: its frame may be on the wire.
    if (isUnansweredQuery(error)) throw new EngineTransportError(detail);
    throw error;
  } finally {
    // clearTimeout tolerates undefined, so no guard — a guard here would be a branch no test can
    // reach, since the race always assigns the timer before it can settle.
    clearTimeout(timer);
  }
}

/**
 * Baileys' rejection of a query WhatsApp never answered: since 7.1 `waitForMessage` throws a 408 naming the query
 * (`data: { msgId, timeoutMs }`). A write that timed out (`promiseTimeout`) carries `{ stack }` instead, and an
 * acknowledgement that never came carries no data, so neither reads as one.
 */
export function isUnansweredQuery(error: unknown): boolean {
  const boom = error as { isBoom?: unknown; data?: unknown; output?: { statusCode?: unknown } } | null;
  return (
    boom?.isBoom === true &&
    boom.output?.statusCode === 408 &&
    typeof boom.data === 'object' &&
    boom.data !== null &&
    'msgId' in boom.data
  );
}

/** {@link withQueryDeadline} for a write whose confirmation the library discards; the error names the operation. */
export function confirmedWrite<T>(work: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  return withQueryDeadline(work, timeoutMs, `WhatsApp did not confirm ${operation} in time`);
}

/**
 * Budget for a single bounded Baileys call, read or write. Anchored to MEDIA_DOWNLOAD_TIMEOUT_MS (inbound-media-cap.ts),
 * this repo's existing figure for one bounded network round trip over WhatsApp. It must stay under
 * Baileys' 60s `defaultQueryTimeoutMs` to be observable at all, and under `session.proxyTimeoutMs`
 * so a multi-node deployment does not race two deadlines against each other.
 *
 * A WhatsApp IQ normally answers in well under a second, so reaching this means something is wrong
 * — but a genuinely slow write that succeeds just after the deadline WILL be reported as
 * unconfirmed. That is the deliberate trade: an honest "not confirmed" beats a "done" for a change
 * WhatsApp never acknowledged, and every write bounded here is safe to repeat.
 */
export const BAILEYS_QUERY_BUDGET_MS = 30_000;
