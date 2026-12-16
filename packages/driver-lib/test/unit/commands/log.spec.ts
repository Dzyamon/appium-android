import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {describe, it, before, beforeEach, afterEach} from 'node:test';

import {ADB} from 'appium-adb';
import type {LogEntry} from 'appium-adb';
import sinon from 'sinon';

import {BIDI_EVENT_NAME} from '../../../lib/commands/bidi/constants.js';
import {AndroidDriver} from '../../../lib/driver.js';

describe('commands - logging', function () {
  let driver: AndroidDriver;

  before(async function () {
    driver = new AndroidDriver();
    driver.adb = new ADB();
  });
  describe('getLogTypes', function () {
    it('should respond to the command', function () {
      assert.ok(driver.getLogTypes instanceof Function);
    });
    it('should get log types', async function () {
      const types = await driver.getLogTypes();
      // all the types should be returned
      assert.ok(['logcat', 'bugreport', 'server'].every((e) => types.includes(e)));
    });
  });
  describe('getLog', function () {
    it('should respond to the command', function () {
      assert.ok(driver.getLog instanceof Function);
    });
    it('should get logcat logs', async function () {
      const logEntries: LogEntry[] = [{timestamp: Date.now(), level: 'ALL', message: 'logs'} as LogEntry];
      const getLogcatLogsStub = sinon.stub(driver.adb, 'getLogcatLogs').resolves(logEntries);
      assert.deepStrictEqual(await driver.getLog('logcat'), logEntries);
      assert.strictEqual(getLogcatLogsStub.called, true);
      getLogcatLogsStub.restore();
    });
    for (const [name, eol] of [
      ['LF', '\n'],
      ['CRLF', '\r\n'],
    ]) {
      it(`should get bugreport logs with ${name} line endings`, async function () {
        const bugreportStub = sinon.stub(driver.adb, 'bugreport').resolves(`line1${eol}line2`);
        try {
          const records: LogEntry[] = await driver.getLog('bugreport');
          assert.deepStrictEqual(
            records.map(({message}) => message),
            ['line1', 'line2'],
          );
          assert.strictEqual(bugreportStub.called, true);
        } finally {
          bugreportStub.restore();
        }
      });
    }
  });
  describe('assignBiDiLogListener', function () {
    let bidiDriver: AndroidDriver;
    let emitted: any[];

    beforeEach(function () {
      bidiDriver = new AndroidDriver();
      emitted = [];
      bidiDriver.eventEmitter.on(BIDI_EVENT_NAME, (e) => emitted.push(e));
    });

    const entry = {timestamp: 1, level: 'ALL', message: 'hello'} as LogEntry;

    it('should not emit events while nobody is subscribed', function () {
      const [logEmitter] = bidiDriver.assignBiDiLogListener(new EventEmitter(), {type: 'syslog'});
      logEmitter.emit('output', entry);
      assert.deepStrictEqual(emitted, []);
    });

    for (const sub of ['log.entryAdded', 'log']) {
      it(`should emit events for a '${sub}' subscription`, function () {
        bidiDriver.bidiEventSubs = {[sub]: ['']};
        const [logEmitter] = bidiDriver.assignBiDiLogListener(new EventEmitter(), {type: 'syslog'});
        logEmitter.emit('output', entry);
        assert.strictEqual(emitted.length, 1);
        assert.strictEqual(emitted[0].method, 'log.entryAdded');
        assert.strictEqual(emitted[0].params.text, 'hello');
      });
    }

    it('should not emit events if the subscription is scoped to another context', function () {
      bidiDriver.bidiEventSubs = {'log.entryAdded': ['WEBVIEW_1']};
      const [logEmitter] = bidiDriver.assignBiDiLogListener(new EventEmitter(), {type: 'syslog'});
      logEmitter.emit('output', entry);
      assert.deepStrictEqual(emitted, []);
    });

    it('should emit events if the subscription is scoped to the event context', function () {
      bidiDriver.bidiEventSubs = {log: ['NATIVE_APP']};
      const [logEmitter] = bidiDriver.assignBiDiLogListener(new EventEmitter(), {type: 'syslog'});
      logEmitter.emit('output', entry);
      assert.strictEqual(emitted.length, 1);
    });

    it('should not apply the transformer while nobody is subscribed', function () {
      const entryTransformer = sinon.stub().returnsArg(0);
      const [logEmitter] = bidiDriver.assignBiDiLogListener(new EventEmitter(), {type: 'syslog', entryTransformer});
      logEmitter.emit('output', entry);
      assert.strictEqual(entryTransformer.called, false);
    });
  });
  describe('mobileStartLogsBroadcast / mobileStopLogsBroadcast', function () {
    const sandbox = sinon.createSandbox();
    let broadcastDriver: AndroidDriver;
    let addWebSocketHandlerStub: sinon.SinonStub;

    function makeFakeSocket() {
      const socket = new EventEmitter() as EventEmitter & {
        readyState: number;
        send: sinon.SinonStub;
      };
      socket.readyState = 1; // WebSocket.OPEN
      socket.send = sandbox.stub();
      return socket;
    }

    beforeEach(function () {
      broadcastDriver = new AndroidDriver();
      broadcastDriver.adb = new ADB();
      broadcastDriver.sessionId = 'session-id';
      addWebSocketHandlerStub = sandbox.stub().resolves();
      broadcastDriver.server = {
        getWebSocketHandlers: sandbox.stub().resolves({}),
        address: sandbox.stub().returns({}),
        addWebSocketHandler: addWebSocketHandlerStub,
        removeWebSocketHandler: sandbox.stub().resolves(),
      } as any;
    });
    afterEach(function () {
      sandbox.restore();
    });

    it('should broadcast logcat lines to every connected socket and only stop listening after the last one closes', async function () {
      const setLogcatListenerStub = sandbox.stub(broadcastDriver.adb, 'setLogcatListener');
      const removeLogcatListenerStub = sandbox.stub(broadcastDriver.adb, 'removeLogcatListener');

      await broadcastDriver.mobileStartLogsBroadcast();

      const wss = addWebSocketHandlerStub.getCall(0).args[1];
      const socket1 = makeFakeSocket();
      const socket2 = makeFakeSocket();
      wss.emit('connection', socket1);
      wss.emit('connection', socket2);

      const listener = setLogcatListenerStub.lastCall.args[0];
      listener({timestamp: Date.now(), level: 'ALL', message: 'hello'} as LogEntry);

      assert.strictEqual(socket1.send.calledWithExactly('hello'), true);
      assert.strictEqual(socket2.send.calledWithExactly('hello'), true);

      socket1.emit('close', 1000, Buffer.from(''));
      assert.strictEqual(removeLogcatListenerStub.called, false);

      socket2.emit('close', 1000, Buffer.from(''));
      assert.strictEqual(removeLogcatListenerStub.calledOnce, true);
    });

    it('should not broadcast to sockets that already closed', async function () {
      sandbox.stub(broadcastDriver.adb, 'setLogcatListener');
      sandbox.stub(broadcastDriver.adb, 'removeLogcatListener');

      await broadcastDriver.mobileStartLogsBroadcast();

      const wss = addWebSocketHandlerStub.getCall(0).args[1];
      const socket1 = makeFakeSocket();
      const socket2 = makeFakeSocket();
      wss.emit('connection', socket1);
      wss.emit('connection', socket2);

      socket1.readyState = 3; // WebSocket.CLOSED
      const listener = (broadcastDriver.adb.setLogcatListener as sinon.SinonStub).lastCall.args[0];
      listener({timestamp: Date.now(), level: 'ALL', message: 'hello'} as LogEntry);

      assert.strictEqual(socket1.send.called, false);
      assert.strictEqual(socket2.send.calledWithExactly('hello'), true);
    });

    it('should attach a single logcat listener for all connected sockets', async function () {
      const logcat = new EventEmitter();
      broadcastDriver.adb.logcat = logcat as any;

      await broadcastDriver.mobileStartLogsBroadcast();

      const wss = addWebSocketHandlerStub.getCall(0).args[1];
      const socket1 = makeFakeSocket();
      const socket2 = makeFakeSocket();
      wss.emit('connection', socket1);
      wss.emit('connection', socket2);

      logcat.emit('output', {timestamp: Date.now(), level: 'ALL', message: 'hello'});
      assert.deepStrictEqual(socket1.send.args, [['hello']]);
      assert.deepStrictEqual(socket2.send.args, [['hello']]);
      assert.strictEqual(logcat.listenerCount('output'), 1);

      socket1.emit('close', 1000, Buffer.from(''));
      socket2.emit('close', 1000, Buffer.from(''));
      assert.strictEqual(logcat.listenerCount('output'), 0);
    });

    it('should log the close code of a disconnected socket', async function () {
      sandbox.stub(broadcastDriver.adb, 'setLogcatListener');
      sandbox.stub(broadcastDriver.adb, 'removeLogcatListener');
      const debugSpy = sandbox.spy(broadcastDriver.log, 'debug');

      await broadcastDriver.mobileStartLogsBroadcast();

      const wss = addWebSocketHandlerStub.getCall(0).args[1];
      const socket = makeFakeSocket();
      wss.emit('connection', socket);
      socket.emit('close', 1001, Buffer.from('going away'));

      assert.strictEqual(
        debugSpy.calledWithExactly('Logcat listener web socket is closed. Code: 1001. Reason: going away.'),
        true,
      );
    });
  });
});
