import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { BaileysMessaging, type BaileysMessagingHost } from './baileys-messaging';
import { BaileysLifecycle, type BaileysLifecycleHost } from './baileys-lifecycle';
import { BadRequestException } from '@nestjs/common';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';

type FakeSock = {
  onWhatsApp: jest.Mock;
  sendMessage: jest.Mock;
  waUploadToServer: jest.Mock;
  end: jest.Mock;
};

function makeFakeSock(): FakeSock {
  let seq = 1;
  return {
    onWhatsApp: jest.fn((jid: string) =>
      Promise.resolve([{ jid: jid.includes('@') ? jid : `${jid}@s.whatsapp.net`, exists: true }]),
    ),
    sendMessage: jest.fn(() => Promise.resolve({ key: { id: `MSG-${seq++}` }, messageTimestamp: 1_700_000_000 })),
    waUploadToServer: jest.fn(),
    end: jest.fn(),
  };
}

function makeHost(getSock: () => FakeSock | null): BaileysMessagingHost {
  return {
    sessionProxyUrl: () => undefined,
    ensureReady: () => undefined,
    getSocket: () => getSock() as unknown as WASocket,
    getSocketOrNull: () => getSock() as unknown as WASocket | null,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never,
    toNeutralJid: (jid: string) => jid.replace(/@s\.whatsapp\.net$/, '@c.us'),
    toEngineJid: (jid: string) => jid.replace(/@c\.us$/, '@s.whatsapp.net'),
    normalizedSelfJid: () => '628000000000@s.whatsapp.net',
    getEphemeralExpiration: () => undefined,
    toUnixSeconds: ts => (typeof ts === 'number' ? ts : 0),
    loadLib: () => Promise.resolve({} as never),
    putStoredMessage: () => undefined,
    recordMessage: () => undefined,
    recordMessageEdit: () => undefined,
    rememberOwnSend: () => undefined,
    getStoredMessage: () => undefined,
    updateStoredMessage: () => undefined,
    wasDeletedForEveryone: () => false,
    markDeletedForEveryone: () => undefined,
    pendingEditOf: () => undefined,
    recordLidMapping: () => undefined,
    getOnMessageCreate: () => undefined,
    mapMessage: jest.fn(),
  };
}

describe('BaileysMessaging and a number with a leading 0', () => {
  // WhatsApp leaves the LID query for such digits unanswered, which held the send for the whole query budget.
  it('asks no LID for it first, so a number WhatsApp does not hold is refused at once', async () => {
    const getLIDForPN = jest.fn(() => new Promise<never>(() => undefined));
    const sock = Object.assign(makeFakeSock(), { signalRepository: { lidMapping: { getLIDForPN } } });
    sock.onWhatsApp.mockResolvedValueOnce([]);
    const messaging = new BaileysMessaging(
      makeHost(() => sock),
      50,
    );

    await expect(messaging.sendTextMessage('0812345678@c.us', 'hi')).rejects.toBeInstanceOf(BadRequestException);
    expect(getLIDForPN).not.toHaveBeenCalled();
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  it('still asks the LID for a phone number written with its country code', async () => {
    const getLIDForPN = jest.fn(() => Promise.resolve(null));
    const sock = Object.assign(makeFakeSock(), { signalRepository: { lidMapping: { getLIDForPN } } });
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await messaging.sendTextMessage('628111222333@c.us', 'hi');
    expect(getLIDForPN).toHaveBeenCalledWith('628111222333@s.whatsapp.net');
  });
});

describe('BaileysMessaging onWhatsApp send cache', () => {
  it('queries sock.onWhatsApp once for two sequential 1:1 sends to the same contact across JID dialects', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await messaging.sendTextMessage('628111222333@c.us', 'first');
    await messaging.sendTextMessage('628111222333@s.whatsapp.net', 'second');

    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    expect(sock.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent 1:1 sends to the same contact into one sock.onWhatsApp query', async () => {
    const sock = makeFakeSock();
    let resolveLookup!: (value: Array<{ jid: string; exists: boolean }>) => void;
    sock.onWhatsApp.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveLookup = resolve;
        }),
    );
    const messaging = new BaileysMessaging(makeHost(() => sock));

    const first = messaging.sendTextMessage('628111222333@c.us', 'one');
    const second = messaging.sendTextMessage('628111222333@c.us', 'two');

    // Flush toDeliverableJid microtasks before resolving the shared lookup.
    await new Promise(resolve => setImmediate(resolve));
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    resolveLookup([{ jid: '628111222333@s.whatsapp.net', exists: true }]);
    await Promise.all([first, second]);

    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    expect(sock.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('re-queries sock.onWhatsApp after the 15-minute positive TTL expires', async () => {
    jest.useFakeTimers();
    try {
      const sock = makeFakeSock();
      const messaging = new BaileysMessaging(makeHost(() => sock));

      await messaging.sendTextMessage('628111222333@c.us', 'before expiry');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(15 * 60_000 - 1);
      await messaging.sendTextMessage('628111222333@c.us', 'still cached');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1);
      await messaging.sendTextMessage('628111222333@c.us', 'after expiry');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('evicts and re-queries when the wall clock steps backward past storedAt', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(2_000_000_000);
      await messaging.sendTextMessage('628111222333@c.us', 'before clock step');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

      // Wall clock jumps backward by 1 minute (e.g. NTP adjustment).
      nowSpy.mockReturnValue(2_000_000_000 - 60_000);
      await messaging.sendTextMessage('628111222333@c.us', 'after clock step');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not cache transport or timeout errors from onWhatsApp', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce([{ jid: '628111222333@s.whatsapp.net', exists: true }]);
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await expect(messaging.sendTextMessage('628111222333@c.us', 'try 1')).rejects.toBeInstanceOf(EngineNotSentError);
    await expect(messaging.sendTextMessage('628111222333@c.us', 'try 2')).rejects.toBeInstanceOf(EngineNotSentError);
    await messaging.sendTextMessage('628111222333@c.us', 'try 3');

    expect(sock.onWhatsApp).toHaveBeenCalledTimes(3);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
  });

  // A rate limit on the recipient lookup is WhatsApp refusing this account's traffic: it stays a throttle, which the
  // send breaker counts, rather than becoming a plain not-sent failure, which it does not.
  it('keeps a WhatsApp 429 on the recipient lookup a throttle, with nothing sent', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp.mockRejectedValueOnce(
      // Baileys raises a refused query as a Boom whose data is WhatsApp's code.
      Object.assign(new Error('rate-overlimit'), { isBoom: true, data: 429 }),
    );
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await expect(messaging.sendTextMessage('628111222333@c.us', 'hi')).rejects.toBeInstanceOf(EngineThrottledError);
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  it('answers 400 when exists is false and does not cache the negative result', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp
      .mockResolvedValueOnce([{ jid: '628999000111@s.whatsapp.net', exists: false }])
      .mockResolvedValueOnce([{ jid: '628999000111@s.whatsapp.net', exists: true }]);
    const messaging = new BaileysMessaging(makeHost(() => sock));

    let caught: unknown;
    try {
      await messaging.sendTextMessage('628999000111@c.us', 'first');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    expect(sock.sendMessage).not.toHaveBeenCalled();

    // Second send re-queries live rather than reusing the unregistered verdict.
    await messaging.sendTextMessage('628999000111@c.us', 'second');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown]>([
    ['WA status 400 (data)', Object.assign(new Error('bad-request'), { data: 400 })],
    ['WA status 404 (data)', Object.assign(new Error('item-not-found'), { data: 404 })],
    ['Boom output statusCode 404', { isBoom: true, output: { statusCode: 404 } }],
  ])('invalidates the cached entry when sock.sendMessage fails with %s', async (_label, sendError) => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await messaging.sendTextMessage('628111222333@c.us', 'warm cache');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    sock.sendMessage.mockRejectedValueOnce(sendError);
    await expect(messaging.sendTextMessage('628111222333@c.us', 'fails')).rejects.toBeDefined();
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    // Cache entry was evicted on the 400/404 failure -> re-queries.
    await messaging.sendTextMessage('628111222333@c.us', 're-queries');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
  });

  it('clearNumberIdCache clears cached entries and fences in-flight writes from repopulating the cache', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    // Populate entry A and verify clearNumberIdCache drops it.
    await messaging.sendTextMessage('628100000001@c.us', 'a1');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    messaging.clearNumberIdCache();
    await messaging.sendTextMessage('628100000001@c.us', 'a2');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);

    // Fence an in-flight lookup started before clearNumberIdCache().
    let resolveInFlight!: (value: Array<{ jid: string; exists: boolean }>) => void;
    sock.onWhatsApp.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveInFlight = resolve;
        }),
    );
    const inFlightSend = messaging.sendTextMessage('628100000002@c.us', 'in-flight');
    await new Promise(resolve => setImmediate(resolve));
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(3);

    // Disconnect/clear while lookup is still pending.
    messaging.clearNumberIdCache();
    resolveInFlight([{ jid: '628100000002@s.whatsapp.net', exists: true }]);
    await inFlightSend;

    // Because the lookup belonged to the prior generation, it must not have populated the cache.
    await messaging.sendTextMessage('628100000002@c.us', 'after-clear');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(4);
  });

  it('evicts the least-recently-used entry when the cache exceeds capacity and preserves touched entries', async () => {
    const sock = makeFakeSock();
    // Exercise both the default 5000 capacity and LRU touch ordering.
    const messaging = new BaileysMessaging(makeHost(() => sock));

    for (let i = 0; i < 5000; i++) {
      await messaging.sendTextMessage(`6280000${String(i).padStart(5, '0')}@c.us`, 'fill');
    }
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5000);

    // Touch entry 0 so entry 1 becomes the oldest (LRU).
    await messaging.sendTextMessage('628000000000@c.us', 'touch-0');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5000);

    // Insert entry 5000 -> evicts entry 1, keeping entry 0.
    await messaging.sendTextMessage('628000005000@c.us', 'insert-5000');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5001);

    // Entry 0 is still cached.
    await messaging.sendTextMessage('628000000000@c.us', 'hit-0');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5001);

    // Entry 1 was evicted and must re-query.
    await messaging.sendTextMessage('628000000001@c.us', 'miss-1');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5002);
  });

  it('keeps public checkNumberExists() and getNumberId() querying sock.onWhatsApp live', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    // Warm the send cache for this number.
    await messaging.sendTextMessage('628111222333@c.us', 'warm');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    // Public probes always query live even when cached for sends.
    await expect(messaging.checkNumberExists('628111222333')).resolves.toBe(true);
    await expect(messaging.getNumberId('628111222333')).resolves.toBe('628111222333@c.us');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(3);

    // Calling getNumberId for a fresh number does not populate the send cache.
    await expect(messaging.getNumberId('628444555666')).resolves.toBe('628444555666@c.us');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(4);
    await messaging.sendTextMessage('628444555666@c.us', 'send-after-probe');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5);
  });

  it('clears the number-id cache when BaileysLifecycle drops connection state on disconnect', async () => {
    const clearNumberIdCache = jest.fn();
    const lifecycle = new BaileysLifecycle({
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      authPath: '/tmp/baileys-test-auth',
      config: { sessionId: 'test-sess' },
      liveCalls: new Map(),
      clearNumberIdCache,
      getOnStateChanged: () => undefined,
      getOnDisconnected: () => undefined,
    } as unknown as BaileysLifecycleHost);

    await lifecycle.disconnect();
    expect(clearNumberIdCache).toHaveBeenCalledTimes(1);
  });
});

describe('BaileysMessaging.forwardMessage strips messageContextInfo', () => {
  it.each([
    ['this version cannot read', { messageContextInfo: { messageSecret: Buffer.alloc(32, 3) } }],
    [
      'this version cannot read, in a disappearing chat',
      { ephemeralMessage: { message: { messageContextInfo: { messageSecret: Buffer.alloc(32, 3) } } } },
    ],
    ['an earlier version stored for a group call', { call: { callKey: Buffer.from('CALL1') } }],
  ])('refuses to forward a message %s, which holds nothing to send', async (_what, message) => {
    const sock = makeFakeSock();
    const stored = { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'EMPTY-1' }, message };
    const normalizeMessageContent = (content: WAMessage['message']) => content?.ephemeralMessage?.message ?? content;
    const messaging = new BaileysMessaging({
      ...makeHost(() => sock),
      loadLib: () => Promise.resolve({ normalizeMessageContent } as never),
      getStoredMessage: () => Promise.resolve(stored as unknown as WAMessage),
    });

    await expect(messaging.forwardMessage('628111@c.us', '628222@c.us', 'EMPTY-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  it('strips top-level messageContextInfo (album association and messageSecret) without mutating the stored message', async () => {
    const sock = makeFakeSock();
    const albumPhoto = {
      key: { id: 'ALBUM-IMG-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        messageContextInfo: {
          messageSecret: Buffer.alloc(32, 7),
          messageAssociation: {
            associationType: 1,
            parentMessageKey: { id: 'ALBUM-HEADER-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
          },
        },
        imageMessage: { caption: 'photo 1', mimetype: 'image/jpeg' },
      },
    } as unknown as WAMessage;

    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(albumPhoto),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('628111@c.us', '628222@c.us', 'ALBUM-IMG-1');

    const [, payload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    expect(payload.forward).not.toBe(albumPhoto);
    expect(payload.forward.message).toEqual({ imageMessage: { caption: 'photo 1', mimetype: 'image/jpeg' } });
    expect('messageContextInfo' in (payload.forward.message ?? {})).toBe(false);
    // Stored copy remains intact with its original association and secret.
    expect(albumPhoto.message?.messageContextInfo?.messageAssociation?.parentMessageKey?.id).toBe('ALBUM-HEADER-1');
    expect(albumPhoto.message?.messageContextInfo?.messageSecret).toEqual(Buffer.alloc(32, 7));
  });

  it('strips nested messageContextInfo inside an ephemeralMessage wrapper without mutating the stored message', async () => {
    const sock = makeFakeSock();
    const wrappedAlbumPhoto = {
      key: { id: 'ALBUM-EPH-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        ephemeralMessage: {
          message: {
            imageMessage: { caption: 'disappearing album photo', mimetype: 'image/jpeg' },
            messageContextInfo: {
              messageSecret: Buffer.alloc(32, 9),
              messageAssociation: { associationType: 1, parentMessageKey: { id: 'ALBUM-HEADER-2' } },
            },
          },
        },
        messageContextInfo: { messageSecret: Buffer.alloc(32, 8) },
      },
    } as unknown as WAMessage;

    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(wrappedAlbumPhoto),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('628111@c.us', '628222@c.us', 'ALBUM-EPH-1');

    const [, payload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    expect('messageContextInfo' in (payload.forward.message ?? {})).toBe(false);
    const inner = payload.forward.message?.ephemeralMessage?.message ?? {};
    expect('messageContextInfo' in inner).toBe(false);
    expect(inner.imageMessage).toEqual({ caption: 'disappearing album photo', mimetype: 'image/jpeg' });
    // Original stored object is untouched at both levels.
    expect(wrappedAlbumPhoto.message?.messageContextInfo).toBeDefined();
    expect(wrappedAlbumPhoto.message?.ephemeralMessage?.message?.messageContextInfo).toBeDefined();
  });

  it('strips messageContextInfo inside pollCreationOptionImageMessage and up to 5 wrapper levels deep', async () => {
    const sock = makeFakeSock();
    const deepWrapped = {
      key: { id: 'ALBUM-DEEP-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        ephemeralMessage: {
          message: {
            viewOnceMessage: {
              message: {
                viewOnceMessageV2: {
                  message: {
                    associatedChildMessage: {
                      message: {
                        pollCreationOptionImageMessage: {
                          message: {
                            imageMessage: { caption: 'deep photo', mimetype: 'image/jpeg' },
                            messageContextInfo: {
                              messageSecret: Buffer.alloc(32, 5),
                              messageAssociation: { associationType: 1, parentMessageKey: { id: 'HEADER-DEEP' } },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    } as unknown as WAMessage;

    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(deepWrapped),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('628111@c.us', '628222@c.us', 'ALBUM-DEEP-1');

    const [, payload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    const leaf =
      payload.forward.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.viewOnceMessageV2?.message
        ?.associatedChildMessage?.message?.pollCreationOptionImageMessage?.message ?? {};
    expect('messageContextInfo' in leaf).toBe(false);
    expect(leaf.imageMessage).toEqual({ caption: 'deep photo', mimetype: 'image/jpeg' });
    // Stored copy remains intact.
    const origLeaf =
      deepWrapped.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.viewOnceMessageV2?.message
        ?.associatedChildMessage?.message?.pollCreationOptionImageMessage?.message;
    expect(origLeaf?.messageContextInfo).toBeDefined();
  });

  it('strips senderKeyDistributionMessage and other protocol noise keys for conversation and non-conversation messages without mutating stored copies', async () => {
    const sock = makeFakeSock();
    const senderKeyDist = {
      groupId: '120363000111@g.us',
      axolotlSenderKeyDistributionMessage: Buffer.from([1, 2, 3, 4]),
    };
    const fastRatchetDist = {
      groupId: '120363000111@g.us',
      axolotlSenderKeyDistributionMessage: Buffer.from([5, 6, 7, 8]),
    };
    const conversationMsg = {
      key: { id: 'GRP-CONV-1', remoteJid: '120363000111@g.us', fromMe: false, participant: '628333@s.whatsapp.net' },
      messageTimestamp: 1_700_000_000,
      message: {
        senderKeyDistributionMessage: senderKeyDist,
        fastRatchetKeySenderKeyDistributionMessage: fastRatchetDist,
        messageHistoryNotice: { code: 1 },
        messageHistoryBundle: { mimetype: 'application/octet-stream' },
        messageContextInfo: { messageSecret: Buffer.alloc(32, 3) },
        conversation: 'hello group',
      },
    } as unknown as WAMessage;
    const extendedTextMsg = {
      key: { id: 'GRP-EXT-1', remoteJid: '120363000111@g.us', fromMe: false, participant: '628333@s.whatsapp.net' },
      messageTimestamp: 1_700_000_001,
      message: {
        senderKeyDistributionMessage: senderKeyDist,
        extendedTextMessage: { text: 'hello with link' },
      },
    } as unknown as WAMessage;
    const wrappedImageMsg = {
      key: { id: 'GRP-IMG-1', remoteJid: '120363000111@g.us', fromMe: false, participant: '628333@s.whatsapp.net' },
      messageTimestamp: 1_700_000_002,
      message: {
        senderKeyDistributionMessage: senderKeyDist,
        ephemeralMessage: {
          message: {
            senderKeyDistributionMessage: senderKeyDist,
            fastRatchetKeySenderKeyDistributionMessage: fastRatchetDist,
            messageHistoryNotice: { code: 2 },
            messageHistoryBundle: { mimetype: 'application/octet-stream' },
            messageContextInfo: { messageSecret: Buffer.alloc(32, 4) },
            imageMessage: { caption: 'group photo', mimetype: 'image/jpeg' },
          },
        },
      },
    } as unknown as WAMessage;

    const storedById = new Map<string, WAMessage>([
      ['GRP-CONV-1', conversationMsg],
      ['GRP-EXT-1', extendedTextMsg],
      ['GRP-IMG-1', wrappedImageMsg],
    ]);
    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: id => Promise.resolve(storedById.get(id) ?? null),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('120363000111@g.us', '628222@c.us', 'GRP-CONV-1');
    await messaging.forwardMessage('120363000111@g.us', '628222@c.us', 'GRP-EXT-1');
    await messaging.forwardMessage('120363000111@g.us', '628222@c.us', 'GRP-IMG-1');

    const [, convPayload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    expect(convPayload.forward).not.toBe(conversationMsg);
    expect(convPayload.forward.message).toEqual({ conversation: 'hello group' });
    expect(Object.keys(convPayload.forward.message ?? {})).toEqual(['conversation']);

    const [, extPayload] = sock.sendMessage.mock.calls[1] as [string, { forward: WAMessage }];
    expect(extPayload.forward).not.toBe(extendedTextMsg);
    expect(extPayload.forward.message).toEqual({ extendedTextMessage: { text: 'hello with link' } });
    expect(Object.keys(extPayload.forward.message ?? {})).toEqual(['extendedTextMessage']);

    const [, imgPayload] = sock.sendMessage.mock.calls[2] as [string, { forward: WAMessage }];
    expect(imgPayload.forward).not.toBe(wrappedImageMsg);
    expect(imgPayload.forward.message).toEqual({
      ephemeralMessage: {
        message: {
          imageMessage: { caption: 'group photo', mimetype: 'image/jpeg' },
        },
      },
    });
    expect(Object.keys(imgPayload.forward.message ?? {})).toEqual(['ephemeralMessage']);
    expect(Object.keys(imgPayload.forward.message?.ephemeralMessage?.message ?? {})).toEqual(['imageMessage']);

    // Stored originals keep all protocol keys untouched.
    expect(conversationMsg.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
    expect(conversationMsg.message?.fastRatchetKeySenderKeyDistributionMessage).toBe(fastRatchetDist);
    expect(conversationMsg.message?.messageHistoryNotice).toBeDefined();
    expect(conversationMsg.message?.messageHistoryBundle).toBeDefined();
    expect(conversationMsg.message?.messageContextInfo).toBeDefined();
    expect(extendedTextMsg.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
    expect(wrappedImageMsg.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
    expect(wrappedImageMsg.message?.ephemeralMessage?.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
  });
});
