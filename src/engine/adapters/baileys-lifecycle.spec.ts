jest.mock('qrcode', () => ({ toDataURL: jest.fn() }));
jest.mock('@whiskeysockets/baileys', () => ({
  __esModule: true,
  default: jest.fn(),
  initAuthCreds: jest.fn(),
  makeCacheableSignalKeyStore: jest.fn((keys: unknown) => keys),
}));
jest.mock('./baileys-auth-store', () => {
  const actual = jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store');
  return {
    ...actual,
    useAtomicMultiFileAuthState: jest.fn().mockRejectedValue(new Error('stop after auth load')),
    drainAuthFolder: jest.fn((folder: string) => actual.drainAuthFolder(folder)),
  };
});

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as qrcode from 'qrcode';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import * as BaileysLib from '@whiskeysockets/baileys';
import { useAtomicMultiFileAuthState } from './baileys-auth-store';
import { BaileysLifecycle, type BaileysLifecycleHost } from './baileys-lifecycle';
import type { BaileysVersionResolver, ResolveOptions } from './baileys-version-resolver';

describe('BaileysLifecycle.connect', () => {
  it('loads the auth state through the atomic store with the session auth dir, library and logger', async () => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const noCallback = (): undefined => undefined;
    const host = {
      authPath: '/data/baileys/session-sess-1',
      logger,
      config: { sessionId: 'sess-1' },
      getOnStateChanged: noCallback,
      getOnError: noCallback,
    } as unknown as BaileysLifecycleHost;

    await expect(new BaileysLifecycle(host).initialize()).rejects.toThrow('stop after auth load');

    expect(useAtomicMultiFileAuthState).toHaveBeenCalledTimes(1);
    const [folder, lib, authLogger] = jest.mocked(useAtomicMultiFileAuthState).mock.calls[0];
    expect(folder).toBe(host.authPath);
    expect(lib.initAuthCreds).toBe(BaileysLib.initAuthCreds);
    expect(authLogger).toBe(logger);
  });
});

describe('BaileysLifecycle unlink cleanup', () => {
  function lifecycle() {
    const noCallback = (): undefined => undefined;
    const fenceStoredWrites = jest.fn();
    const messageStore = { clearSession: jest.fn().mockResolvedValue(undefined) };
    const host = {
      authPath: '/nonexistent/openwa-lifecycle-spec/session-sess-1',
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      config: { sessionId: 'sess-1', dbSessionId: 'db-1', messageStore },
      liveCalls: new Map(),
      fenceStoredWrites,
      getOnStateChanged: noCallback,
      getOnDisconnected: noCallback,
      getOnError: noCallback,
      getOnCredentialTeardownStarted: noCallback,
    } as unknown as BaileysLifecycleHost;
    const sock = {
      user: { id: '628999:1@s.whatsapp.net' },
      query: jest.fn().mockResolvedValue({ tag: 'iq' }),
      generateMessageTag: () => 'tag-1',
      end: jest.fn(),
    };
    const engine = new BaileysLifecycle(host);
    engine.sock = sock as unknown as BaileysLifecycle['sock'];
    return { engine, fenceStoredWrites, clearSession: messageStore.clearSession };
  }

  // A message still being processed must not recreate a row of the unlinked account after its store
  // is wiped, so the store writes are fenced first.
  it('fences stored writes before wiping the message store on an API logout', async () => {
    const { engine, fenceStoredWrites, clearSession } = lifecycle();
    await engine.logout();
    expect(clearSession).toHaveBeenCalledWith('db-1');
    expect(fenceStoredWrites).toHaveBeenCalledTimes(1);
    expect(fenceStoredWrites.mock.invocationCallOrder[0]).toBeLessThan(clearSession.mock.invocationCallOrder[0]);
  });

  it('fences stored writes before wiping the message store on a WhatsApp-side logout', async () => {
    const { engine, fenceStoredWrites, clearSession } = lifecycle();
    await (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut();
    expect(clearSession).toHaveBeenCalledWith('db-1');
    expect(fenceStoredWrites).toHaveBeenCalledTimes(1);
    expect(fenceStoredWrites.mock.invocationCallOrder[0]).toBeLessThan(clearSession.mock.invocationCallOrder[0]);
  });
});

describe('BaileysLifecycle teardown fencing', () => {
  const noCallback = (): undefined => undefined;
  function makeHost(): BaileysLifecycleHost & { fenceStoredWrites: jest.Mock } {
    return {
      authPath: '/nonexistent/openwa-lifecycle-spec/session-sess-1',
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      config: { sessionId: 'sess-1', dbSessionId: 'db-1', messageStore: { clearSession: jest.fn() } },
      liveCalls: new Map(),
      fenceStoredWrites: jest.fn(),
      getOnStateChanged: noCallback,
      getOnDisconnected: noCallback,
      getOnError: noCallback,
      getOnReady: noCallback,
      getOnReconnecting: noCallback,
      getOnCredentialTeardownStarted: noCallback,
      extractPhone: () => '628999',
      hydrateNames: jest.fn().mockResolvedValue(undefined),
      addLidMappings: jest.fn(),
    } as unknown as BaileysLifecycleHost & { fenceStoredWrites: jest.Mock };
  }

  // A logout WhatsApp never acknowledged still stops the socket locally, so a message still being processed must
  // not write to the stores after it either.
  it('fences stored writes on a logout that failed', async () => {
    const host = makeHost();
    const engine = new BaileysLifecycle(host);
    engine.sock = {
      user: { id: '628999:1@s.whatsapp.net' },
      query: jest.fn().mockRejectedValue(new Error('iq timeout')),
      generateMessageTag: () => 'tag-1',
      end: jest.fn(),
    } as unknown as BaileysLifecycle['sock'];

    await expect(engine.logout()).rejects.toThrow('iq timeout');

    expect(host.fenceStoredWrites).toHaveBeenCalledTimes(1);
  });

  it('ignores a duplicate close emitted while a reconnect is already connecting and clears any pending timer on open', () => {
    const lifecycle = new BaileysLifecycle(makeHost());
    const sock = {
      user: { id: '628999:1@s.whatsapp.net' },
      authState: { creds: { me: { name: 'Bot' } } },
      fetchAccountReachoutTimelock: jest.fn().mockResolvedValue(undefined),
      end: jest.fn(),
      ev: { removeAllListeners: jest.fn() },
    } as unknown as BaileysLifecycle['sock'];
    lifecycle.sock = sock;
    const priv = lifecycle as unknown as {
      connecting: boolean;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      handleConnectionUpdate(update: { connection?: string; lastDisconnect?: { error?: unknown } }, s?: unknown): void;
    };

    // A duplicate close arriving while connectInner() awaits the auth state or version must not arm a timer.
    priv.connecting = true;
    priv.handleConnectionUpdate({ connection: 'close', lastDisconnect: { error: new Error('drop') } }, sock);
    expect(priv.reconnectTimer).toBeUndefined();

    // A reconnect timer left over from before the open is cleared by it.
    priv.connecting = false;
    const staleTimer = setTimeout(() => undefined, 60_000);
    staleTimer.unref();
    priv.reconnectTimer = staleTimer;
    priv.handleConnectionUpdate({ connection: 'open' }, sock);
    expect(priv.reconnectTimer).toBeUndefined();
  });
});

describe('BaileysLifecycle auth state wipe', () => {
  it('clearAuthState passes maxRetries/retryDelay to fs.promises.rm and fences + drains queued saveCreds before wiping', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-lifecycle-auth-'));
    const authPath = path.join(tmpRoot, 'session-1');
    const actualAuthStore = jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store');
    const realBaileys = jest.requireActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');

    try {
      const sock = {
        ev: new EventEmitter(),
        ws: Object.assign(new EventEmitter(), { isOpen: true, isConnecting: false }),
        user: { id: '628999:1@s.whatsapp.net' },
        authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
        query: jest.fn().mockResolvedValue({ tag: 'iq' }),
        generateMessageTag: () => 'tag-1',
        end: jest.fn(),
        fetchAccountReachoutTimelock: jest.fn().mockResolvedValue(undefined),
      };
      jest.mocked(BaileysLib.default).mockReturnValueOnce(sock as unknown as ReturnType<typeof BaileysLib.default>);

      let capturedSaveCreds!: () => Promise<void>;
      jest.mocked(useAtomicMultiFileAuthState).mockImplementationOnce(async (folder, _lib, logger) => {
        const auth = await actualAuthStore.useAtomicMultiFileAuthState(
          folder,
          {
            initAuthCreds: () => ({ me: { id: '628999:1@s.whatsapp.net' }, account: {}, tag: 'old' }) as never,
            BufferJSON: realBaileys.BufferJSON,
            proto: realBaileys.proto,
          },
          logger,
        );
        capturedSaveCreds = auth.saveCreds;
        return auth;
      });

      const noCallback = (): undefined => undefined;
      const host = {
        authPath,
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
        config: { sessionId: 'sess-drain', dbSessionId: 'db-drain' },
        liveCalls: new Map(),
        fenceStoredWrites: jest.fn(),
        extractPhone: () => '628999',
        toNeutralJid: (j: string) => j,
        upsertContacts: jest.fn(),
        upsertChats: jest.fn(),
        removeChats: jest.fn(),
        seedStoredPreviews: jest.fn(),
        addLidMappings: jest.fn(),
        handleMessagesUpsert: jest.fn(),
        handleMessagesUpdate: jest.fn(),
        handleMessageReceiptUpdate: jest.fn(),
        logContactEvent: jest.fn(),
        handleGroupParticipantsUpdate: jest.fn(),
        handleGroupsUpdate: jest.fn(),
        handleGroupsUpsert: jest.fn(),
        handleGroupJoinRequest: jest.fn(),
        handleCallEvents: jest.fn(),
        handlePresenceUpdate: jest.fn(),
        captureHistoryMessages: jest.fn().mockResolvedValue(undefined),
        hydrateNames: jest.fn().mockResolvedValue(undefined),
        restoreAddressbookSnapshot: jest.fn().mockResolvedValue(undefined),
        getOnQRCode: noCallback,
        getOnReady: noCallback,
        getOnPushNameChanged: noCallback,
        getOnDisconnected: noCallback,
        getOnReconnecting: noCallback,
        getOnError: noCallback,
        getOnStateChanged: noCallback,
        getOnCredentialTeardownStarted: noCallback,
        getOnAccountRestriction: noCallback,
      } as unknown as BaileysLifecycleHost;

      const engine = new BaileysLifecycle(host);
      const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
      jest.spyOn(resolver, 'resolve').mockResolvedValueOnce([2, 3000, 1]);
      await engine.initialize();

      // Hold the first atomic rename in flight, then queue a second creds.update write behind it.
      const realRename = fs.promises.rename.bind(fs.promises);
      let releaseRename!: () => void;
      let renameReached!: () => void;
      const atRename = new Promise<void>(resolve => {
        renameReached = resolve;
      });
      jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
        renameReached();
        await new Promise<void>(resolve => {
          releaseRename = resolve;
        });
        return realRename(from, to);
      });
      const rmSpy = jest.spyOn(fs.promises, 'rm');

      const staleWrite1 = capturedSaveCreds();
      await atRename;
      const staleWrite2 = capturedSaveCreds();

      // Trigger remote 401 loggedOut while staleWrite1 is mid-rename and staleWrite2 is queued.
      const loggedOut = (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut();
      await new Promise(resolve => setImmediate(resolve));

      // rm must not race the in-flight rename.
      expect(rmSpy).not.toHaveBeenCalledWith(authPath, expect.anything());

      releaseRename();
      await Promise.all([staleWrite1, staleWrite2, loggedOut]);

      expect(rmSpy).toHaveBeenCalledWith(authPath, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 50,
      });
      expect(fs.existsSync(authPath)).toBe(false);

      // Immediate restart in the same folder: stale saveCreds from the unlinked socket cannot resurrect creds.json.
      const fresh = await actualAuthStore.useAtomicMultiFileAuthState(
        authPath,
        {
          initAuthCreds: () => ({ fresh: true }) as never,
          BufferJSON: realBaileys.BufferJSON,
          proto: realBaileys.proto,
        },
        host.logger,
      );
      await capturedSaveCreds();
      expect(fresh.state.creds).toEqual({ fresh: true });
      expect(fs.existsSync(path.join(authPath, 'creds.json'))).toBe(false);
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('BaileysLifecycle QR refresh', () => {
  // Exercise the promise overload used by the adapter, rather than qrcode's
  // callback overload (whose return type is void).
  const renderQr = jest.mocked(qrcode.toDataURL as (qr: string) => Promise<string>);
  type Renderer = {
    handleQrCode: (qr: string) => Promise<void>;
    qrCode: string | null;
    sock: unknown;
    status: EngineStatus;
  };
  function fixture() {
    const onQRCode = jest.fn(),
      noCallback = () => undefined;
    const host = {
      authPath: '/fixture',
      config: { sessionId: 'fixture' },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      getOnQRCode: () => onQRCode,
      getOnStateChanged: noCallback,
      getOnError: noCallback,
    } as unknown as BaileysLifecycleHost;
    const lifecycle = new BaileysLifecycle(host);
    const renderer = lifecycle as unknown as Renderer;
    renderer.sock = { ws: { isOpen: true } };
    renderer.status = EngineStatus.QR_READY;
    renderer.qrCode = 'retired-image';
    return { renderer, onQRCode };
  }
  it('clears a retired image immediately and ignores a slow older render', async () => {
    const { renderer, onQRCode } = fixture();
    let finishOld!: (image: string) => void, finishNew!: (image: string) => void;
    renderQr
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            finishOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            finishNew = resolve;
          }),
      );
    const old = renderer.handleQrCode('retired-secret');
    expect(renderer.qrCode).toBeNull();
    const fresh = renderer.handleQrCode('current-secret');
    expect(renderer.qrCode).toBeNull();
    finishNew('current-image');
    await fresh;
    finishOld('retired-image');
    await old;
    expect(renderer.qrCode).toBe('current-image');
    expect(onQRCode).toHaveBeenCalledTimes(1);
    expect(onQRCode).toHaveBeenCalledWith('current-image');
  });
  it.each([EngineStatus.AUTHENTICATING, EngineStatus.READY])(
    'does not publish a pending render after linking enters %s',
    async status => {
      const { renderer, onQRCode } = fixture();
      let finish!: (image: string) => void;
      renderQr.mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            finish = resolve;
          }),
      );
      const pending = renderer.handleQrCode('pending');
      renderer.status = status;
      finish('expired-image');
      await pending;
      expect(renderer.qrCode).toBeNull();
      expect(onQRCode).not.toHaveBeenCalled();
    },
  );
  it('discards a pending render after the socket acquires a pairing-code identity', async () => {
    const { renderer, onQRCode } = fixture();
    let finish!: (image: string) => void;
    renderQr.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          finish = resolve;
        }),
    );
    const pending = renderer.handleQrCode('pending');
    (renderer.sock as { user?: { id: string } }).user = { id: 'fixture@s.whatsapp.net' };
    finish('expired-image');
    await pending;
    expect(renderer.qrCode).toBeNull();
    expect(onQRCode).not.toHaveBeenCalled();
  });
});

describe('BaileysLifecycle proxy fetch dispatcher', () => {
  function lifecycle() {
    const noCallback = (): undefined => undefined;
    const host = {
      authPath: '/nonexistent/openwa-lifecycle-spec/session-sess-1',
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      config: {
        sessionId: 'sess-1',
        dbSessionId: 'db-1',
        proxyUrl: 'http://user:pass@proxy.example:8080',
        messageStore: { clearSession: jest.fn().mockResolvedValue(undefined) },
      },
      liveCalls: new Map(),
      fenceStoredWrites: jest.fn(),
      getOnStateChanged: noCallback,
      getOnDisconnected: noCallback,
      getOnError: noCallback,
      getOnCredentialTeardownStarted: noCallback,
    } as unknown as BaileysLifecycleHost;
    const engine = new BaileysLifecycle(host);
    engine.sock = {
      user: { id: '628999:1@s.whatsapp.net' },
      query: jest.fn().mockResolvedValue({ tag: 'iq' }),
      generateMessageTag: () => 'tag-1',
      end: jest.fn(),
    } as unknown as BaileysLifecycle['sock'];
    return engine;
  }

  // The pooled proxy tunnels must not outlive the session: teardown closes the dispatcher (gracefully,
  // so a request already in progress still finishes) and forgets it, so a later fetch gets a fresh one.
  it.each([
    ['disconnect', (engine: BaileysLifecycle) => engine.disconnect()],
    ['destroy', (engine: BaileysLifecycle) => engine.destroy()],
    ['logout', (engine: BaileysLifecycle) => engine.logout()],
    [
      'a failed logout',
      async (engine: BaileysLifecycle) => {
        jest.mocked(engine.sock!.query).mockRejectedValue(new Error('timed out'));
        await expect(engine.logout()).rejects.toThrow('timed out');
      },
    ],
    [
      'a WhatsApp-side logout',
      (engine: BaileysLifecycle) =>
        (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut(),
    ],
  ])('closes the dispatcher on %s and builds a fresh one afterwards', async (_name, teardown) => {
    const engine = lifecycle();
    const dispatcher = engine.fetchDispatcher();
    if (!dispatcher) throw new Error('Expected a proxy dispatcher');
    const close = jest.spyOn(dispatcher, 'close');
    const destroy = jest.spyOn(dispatcher, 'destroy');

    await teardown(engine);

    expect(close).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
    const fresh = engine.fetchDispatcher();
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(dispatcher);
    await fresh?.close();
  });

  describe('teardown while connecting', () => {
    const settle = () => new Promise(resolve => setImmediate(resolve));
    function connecting() {
      const engine = lifecycle();
      engine.sock = null;
      type AuthState = Awaited<ReturnType<typeof useAtomicMultiFileAuthState>>;
      let releaseAuth: ((value: AuthState) => void) | undefined;
      jest.mocked(useAtomicMultiFileAuthState).mockImplementationOnce(
        () =>
          new Promise<AuthState>(resolve => {
            releaseAuth = resolve;
          }),
      );
      const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
      const resolve = jest.spyOn(resolver, 'resolve');
      const authRequested = async () => {
        while (!releaseAuth) await settle();
      };
      const loadAuth = () =>
        releaseAuth?.({ state: { creds: {}, keys: {} }, saveCreds: jest.fn() } as unknown as AuthState);
      return { engine, resolve, authRequested, loadAuth };
    }

    // The teardown closed the only dispatcher there was; a lookup after it would build one nothing
    // closes and send a stopped session's requests through its proxy.
    it('skips the version lookup when the session stops while its auth state loads', async () => {
      const { engine, resolve, authRequested, loadAuth } = connecting();
      const init = engine.initialize();
      await authRequested();
      await engine.disconnect();
      loadAuth();
      await init;

      expect(resolve).not.toHaveBeenCalled();
      expect((engine as unknown as { dispatcher?: unknown }).dispatcher).toBeUndefined();
      expect(engine.sock).toBeNull();
    });

    it('aborts the version lookup when the session stops during it', async () => {
      const { engine, resolve, authRequested, loadAuth } = connecting();
      let signal: AbortSignal | undefined;
      let finish: ((version: [number, number, number]) => void) | undefined;
      resolve.mockImplementationOnce(
        (_lib, options?: ResolveOptions) =>
          new Promise(done => {
            signal = options?.signal;
            finish = done;
          }),
      );
      const init = engine.initialize();
      await authRequested();
      loadAuth();
      while (!finish) await settle();
      expect(signal?.aborted).toBe(false);

      await engine.destroy();

      expect(signal?.aborted).toBe(true);
      finish([2, 3000, 1]);
      await init;
      expect(engine.sock).toBeNull();
    });
  });
});
