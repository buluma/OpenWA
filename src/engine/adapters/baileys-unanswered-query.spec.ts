import { Boom } from '@hapi/boom';
import type { WASocket } from '@whiskeysockets/baileys';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { BaileysMessaging, type BaileysMessagingHost } from './baileys-messaging';
import { BaileysStatus } from './baileys-status';
import { countsTowardSendBreaker, sentNothing } from '../../modules/message/send-pacing.service';
import { sendFailureProvesNothingSent } from '../../modules/message/idempotency/send-idempotency.interceptor';

/**
 * Baileys 7.1 rejects a query WhatsApp never answers with a 408 naming the query (`data: { msgId, timeoutMs }`),
 * where 7.0 resolved it undefined. Every query a send awaits (devices, sessions, group roster) comes before the
 * message stanza is written, so such a failure sent nothing. A channel message edit or delete is the exception:
 * since 7.1 it waits for WhatsApp's acknowledgement AFTER the write.
 */
describe('Baileys 7.1 unanswered queries and channel acknowledgements', () => {
  function messaging(failure: unknown) {
    const sock = {
      ws: { isOpen: true },
      sendMessage: jest.fn().mockRejectedValue(failure),
    } as unknown as WASocket;
    const host = {
      sessionProxyUrl: () => undefined,
      ensureReady: () => undefined,
      getSocket: () => sock,
      getSocketOrNull: () => sock,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      toNeutralJid: (jid: string) => jid,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '628999@s.whatsapp.net',
      getEphemeralExpiration: () => undefined,
      toUnixSeconds: (ts: unknown) => Number(ts ?? 0),
      loadLib: () => Promise.resolve({ normalizeMessageContent: (m: unknown) => m }),
      putStoredMessage: () => undefined,
      recordMessage: jest.fn(),
      recordMessageEdit: jest.fn(),
      rememberOwnSend: jest.fn(),
      getStoredMessage: () => undefined,
      updateStoredMessage: () => undefined,
      wasDeletedForEveryone: () => false,
      markDeletedForEveryone: jest.fn(),
      pendingEditOf: () => undefined,
      recordLidMapping: jest.fn(),
      getOnMessageCreate: () => undefined,
      mapMessage: jest.fn(),
    } as unknown as BaileysMessagingHost;
    const delegate = new BaileysMessaging(host);
    jest.spyOn(delegate as unknown as { requireStored: () => Promise<unknown> }, 'requireStored').mockResolvedValue({
      key: { id: 'M1', remoteJid: '120363@newsletter', fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: 1,
    });
    jest
      .spyOn(delegate as unknown as { assertStoredInChat: () => Promise<void> }, 'assertStoredInChat')
      .mockResolvedValue(undefined);
    return { delegate, sock };
  }

  const settle = (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

  const unanswered = () =>
    new Boom('Timed out waiting for response to query 1.2-3', {
      statusCode: 408,
      data: { msgId: '1.2-3', timeoutMs: 60_000 },
    });

  it('reports a send whose lookup WhatsApp never answered as one that handed nothing to WhatsApp', async () => {
    const { delegate, sock } = messaging(unanswered());

    const error = await settle(delegate.sendTextMessage('120363000000000001@g.us', 'hello'));

    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(EngineNotSentError);
    expect(sendFailureProvesNothingSent(error)).toBe(true);
    expect(sentNothing(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(false);
  });

  it('leaves a write that timed out with its unknown outcome', async () => {
    const failure = new Boom('Timed Out', { statusCode: 408, data: { stack: 'at sendRawMessage' } });
    const { delegate } = messaging(failure);

    const error = await settle(delegate.sendTextMessage('120363000000000001@g.us', 'hello'));

    expect(error).toBe(failure);
    expect(sendFailureProvesNothingSent(error)).toBe(false);
  });

  it('reports a status post whose recipient lookup WhatsApp never answered as one that posted nothing', async () => {
    const sock = { sendMessage: jest.fn().mockRejectedValue(unanswered()) } as unknown as WASocket;
    const status = new BaileysStatus({
      sessionProxyUrl: () => undefined,
      ensureReady: () => undefined,
      getSocket: () => sock,
      getSocketOrNull: () => sock,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '628999@s.whatsapp.net',
      toUnixSeconds: (ts: unknown) => Number(ts ?? 0),
      rememberOwnSend: jest.fn(),
    });

    const error = await settle(status.postTextStatus('hello', { recipients: ['628111@c.us'] }));

    expect(sentNothing(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(false);
  });

  const rejected = (code: number) => new Boom('Server rejected the message', { statusCode: code });
  it.each<[string, unknown, new (...args: never[]) => Error, boolean]>([
    ['a lookup WhatsApp never answered', unanswered(), EngineNotSentError, true],
    [
      'Baileys turning it away while an earlier change awaits its acknowledgement',
      new Boom('A channel operation is already awaiting acknowledgement for this message', { statusCode: 409 }),
      EngineNotSentError,
      true,
    ],
    [
      'a reaction to a post whose server id the gateway does not hold',
      new Boom('Channel reactions require the original server ID (server_id). Wait for the ACK', { statusCode: 400 }),
      EngineNotSentError,
      true,
    ],
    ['an acknowledgement refusing it', rejected(479), EngineRefusedError, true],
    ['an acknowledgement refusing it with a 409 of WhatsApp', rejected(409), EngineRefusedError, true],
    ['an acknowledgement with an error code that is not a number', rejected(502), EngineRefusedError, true],
    ['an acknowledgement carrying an error node', new Boom('not-acceptable', { data: 406 }), EngineRefusedError, true],
    ['an acknowledgement rate-limiting it', rejected(429), EngineThrottledError, true],
    [
      'the connection closing after the write',
      new Boom('Connection Closed', { statusCode: 428 }),
      EngineTransportError,
      false,
    ],
    [
      'an acknowledgement that never came',
      new Boom('Timed Out', { statusCode: 408, data: { stack: 'at x' } }),
      EngineTransportError,
      false,
    ],
    [
      'an acknowledgement given up on',
      new Boom('Timed out waiting for a channel acknowledgement', { statusCode: 408 }),
      EngineTransportError,
      false,
    ],
  ])('maps a channel message change failing on %s', async (_label, failure, expected, nothingSent) => {
    const { delegate } = messaging(failure);

    for (const change of [
      () => delegate.editMessage('120363@newsletter', 'M1', 'updated'),
      () => delegate.deleteMessage('120363@newsletter', 'M1', true),
    ]) {
      const error = await settle(change());
      expect(error).toBeInstanceOf(expected);
      expect(sentNothing(error)).toBe(nothingSent);
    }
  });

  it('leaves a channel message change failure it cannot read as it is', async () => {
    const failure = new Error('something else');
    const { delegate } = messaging(failure);

    await expect(delegate.editMessage('120363@newsletter', 'M1', 'updated')).rejects.toBe(failure);
  });
});
