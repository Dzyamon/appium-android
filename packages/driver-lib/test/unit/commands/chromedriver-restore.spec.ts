import assert from 'node:assert/strict';
import {describe, it, beforeEach} from 'node:test';

import {ADB} from 'appium-adb';
import {Chromedriver} from 'appium-chromedriver';
import sinon from 'sinon';

import {bindChromedriverProxy, setupExistingChromedriver} from '../../../lib/commands/context/helpers.js';
import {AndroidDriver} from '../../../lib/driver.js';

const DEVTOOLS_MESSAGE = 'unknown error: disconnected: not connected to DevTools';
const LOST_MESSAGE = 'invalid session id: session deleted as the browser has closed the connection';

function errorBody(message: string, error = 'invalid session id') {
  return {value: {error, message}};
}

function w3cError(message: string, error: string) {
  return Object.assign(new Error(message), {error});
}

// Chromedriver reports a dropped session as "invalid session id"
function lostError() {
  return w3cError(LOST_MESSAGE, 'invalid session id');
}

function makeResponse() {
  const res: any = {};
  res.setHeader = sinon.stub().returns(res);
  res.status = sinon.stub().returns(res);
  res.json = sinon.stub().returns(res);
  return res;
}

function makeChromedriver(overrides: Record<string, any> = {}): any {
  let sessionCounter = 0;
  const cd: any = {
    state: Chromedriver.STATE_ONLINE,
    capabilities: {},
    proxyReq: sinon.stub().callsFake(async (_req: any, res: any) => {
      res.status(200).json({value: 'ok'});
    }),
    jwproxy: {command: sinon.stub().resolves('cmd'), sessionId: 'sid-0'},
    ...overrides,
  };
  // every (re)started session gets a new id
  const startSession = async () => {
    cd.state = Chromedriver.STATE_ONLINE;
    cd.jwproxy.sessionId = `sid-${++sessionCounter}`;
    return {};
  };
  cd.startSession = startSession;
  cd.restart = sinon.stub().callsFake(startSession);
  cd.start = sinon.stub().callsFake(startSession);
  return cd;
}

describe('Chromedriver auto restore', function () {
  let driver: AndroidDriver;

  beforeEach(function () {
    driver = new AndroidDriver();
    driver.adb = new ADB();
  });

  describe('proxyCommand', function () {
    it('passes through when the connection is fine', async function () {
      const cd = makeChromedriver();
      bindChromedriverProxy.bind(driver)(cd);
      assert.equal(await driver.proxyCommand?.('/url', 'GET'), 'cmd');
      assert.equal(cd.restart.called, false);
    });

    it('restores the session and retries once if the connection is lost', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      bindChromedriverProxy.bind(driver)(cd);
      assert.equal(await driver.proxyCommand?.('/element', 'POST', {}), 'cmd');
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.jwproxy.command.calledTwice, true);
    });

    it('does not restore on unrelated errors', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.rejects(new Error('no such element'));
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/element', 'POST', {}), /no such element/);
      assert.equal(cd.restart.called, false);
    });

    it('retries only once', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.rejects(w3cError(DEVTOOLS_MESSAGE, 'unknown error'));
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/element', 'POST', {}), /DevTools/);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.jwproxy.command.calledTwice, true);
    });

    it('shares a single restore between concurrent commands', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      cd.jwproxy.command.onSecondCall().rejects(lostError());
      bindChromedriverProxy.bind(driver)(cd);
      await Promise.all([driver.proxyCommand?.('/a', 'GET'), driver.proxyCommand?.('/b', 'GET')]);
      assert.equal(cd.restart.calledOnce, true);
    });

    it('does not restart again for a command that failed on an already replaced session', async function () {
      const cd = makeChromedriver();
      let failLate!: () => void;
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      // the second command was sent to the old session and fails after the restore has completed
      cd.jwproxy.command.onSecondCall().callsFake(
        async () =>
          await new Promise((_resolve, reject) => {
            failLate = () => reject(lostError());
          }),
      );
      bindChromedriverProxy.bind(driver)(cd);
      const first = driver.proxyCommand?.('/a', 'GET');
      const late = driver.proxyCommand?.('/b', 'GET');
      await first;
      failLate();
      await late;
      assert.equal(cd.restart.calledOnce, true);
    });

    it('restores but does not retry element-bound commands', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.rejects(lostError());
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/element/abc/click', 'POST', {}), /closed/);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.jwproxy.command.calledOnce, true);
    });

    it('restores but does not replay commands that are not known to be safe', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.rejects(lostError());
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/execute/sync', 'POST', {}), /closed/);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.jwproxy.command.calledOnce, true);
    });

    it('replays read commands', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      bindChromedriverProxy.bind(driver)(cd);
      assert.equal(await driver.proxyCommand?.('/source', 'GET'), 'cmd');
      assert.equal(cd.jwproxy.command.calledTwice, true);
    });

    it('returns the error of the retry, not the original one', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      cd.jwproxy.command.onSecondCall().rejects(new Error('no such element'));
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/element', 'POST', {}), /no such element/);
    });

    it('does not let a failed restore of one chromedriver suppress the restore of another', async function () {
      const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'performance', 'Date']});
      try {
        const cdA = makeChromedriver();
        cdA.restart.callsFake(async () => {
          cdA.state = Chromedriver.STATE_RESTARTING;
          throw new Error('boom');
        });
        cdA.start.rejects(new Error('boom'));
        cdA.jwproxy.command.rejects(lostError());
        bindChromedriverProxy.bind(driver)(cdA);
        const failedA = assert.rejects(async () => await driver.proxyCommand?.('/a', 'GET'), /closed/);
        await clock.tickAsync(20000);
        await failedA;

        // switch to another context, still within the backoff of the first one
        const cdB = makeChromedriver();
        cdB.jwproxy.command.onFirstCall().rejects(lostError());
        bindChromedriverProxy.bind(driver)(cdB);
        assert.equal(await driver.proxyCommand?.('/a', 'GET'), 'cmd');
        assert.equal(cdB.restart.calledOnce, true);
      } finally {
        clock.restore();
      }
    });

    it('restores on a bare invalid session id error', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(w3cError('invalid session id', 'invalid session id'));
      bindChromedriverProxy.bind(driver)(cd);
      assert.equal(await driver.proxyCommand?.('/a', 'GET'), 'cmd');
      assert.equal(cd.restart.calledOnce, true);
    });

    it('does not restore on a script error that mentions an invalid session id', async function () {
      const cd = makeChromedriver();
      const scriptError = w3cError('javascript error: invalid session id in application data', 'javascript error');
      cd.jwproxy.command.rejects(scriptError);
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/execute/sync', 'POST', {}), scriptError);
      assert.equal(cd.restart.called, false);
    });

    it('does not restore on a script error that mentions a lost connection', async function () {
      const cd = makeChromedriver();
      const scriptError = w3cError('javascript error: not connected to DevTools', 'javascript error');
      cd.jwproxy.command.rejects(scriptError);
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/execute/sync', 'POST', {}), scriptError);
      assert.equal(cd.restart.called, false);
    });

    it('restores on an unknown error that reports a lost DevTools connection', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(w3cError(DEVTOOLS_MESSAGE, 'unknown error'));
      bindChromedriverProxy.bind(driver)(cd);
      assert.equal(await driver.proxyCommand?.('/a', 'GET'), 'cmd');
      assert.equal(cd.restart.calledOnce, true);
    });

    it('does not restore if an error code other than a connection failure quotes a lost-connection phrase', async function () {
      const cd = makeChromedriver();
      const lookupError = w3cError('no such element: [title="chrome not reachable"]', 'no such element');
      cd.jwproxy.command.rejects(lookupError);
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.proxyCommand?.('/element', 'POST', {}), lookupError);
      assert.equal(cd.restart.called, false);
      assert.equal(cd.jwproxy.command.calledOnce, true);
    });

    it('replays element lookups with a trailing slash', async function () {
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      bindChromedriverProxy.bind(driver)(cd);
      assert.equal(await driver.proxyCommand?.('/element/', 'POST', {}), 'cmd');
      assert.equal(cd.jwproxy.command.calledTwice, true);
    });

    it('recovers an offline chromedriver on the first request after the backoff', async function () {
      const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'performance', 'Date']});
      try {
        const cd = makeChromedriver();
        cd.restart.callsFake(async () => {
          cd.state = Chromedriver.STATE_RESTARTING;
          throw new Error('boom');
        });
        cd.start.rejects(new Error('boom'));
        cd.jwproxy.command.callsFake(async () => {
          if (cd.state !== Chromedriver.STATE_ONLINE) {
            throw new Error('connect ECONNREFUSED 127.0.0.1:9515');
          }
          return 'cmd';
        });
        cd.jwproxy.command.onFirstCall().rejects(lostError());
        bindChromedriverProxy.bind(driver)(cd);

        const failed = assert.rejects(async () => await driver.proxyCommand?.('/a', 'GET'), /closed/);
        await clock.tickAsync(20000);
        await failed;
        assert.notEqual(cd.state, Chromedriver.STATE_ONLINE);

        // still within the backoff: no new attempts
        const startCalls = cd.start.callCount;
        await assert.rejects(async () => await driver.proxyCommand?.('/a', 'GET'), /ECONNREFUSED/);
        assert.equal(cd.start.callCount, startCalls);

        cd.start.callsFake(cd.startSession);
        await clock.tickAsync(11000);
        assert.equal(await driver.proxyCommand?.('/a', 'GET'), 'cmd');
        assert.equal(cd.start.callCount, startCalls + 1);
      } finally {
        clock.restore();
      }
    });

    it('starts instead of restarting if a failed restart left the instance offline', async function () {
      const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'performance', 'Date']});
      try {
        const cd = makeChromedriver();
        cd.jwproxy.command.onFirstCall().rejects(lostError());
        cd.restart.onFirstCall().callsFake(async () => {
          cd.state = Chromedriver.STATE_RESTARTING;
          throw new Error('no webview yet');
        });
        bindChromedriverProxy.bind(driver)(cd);
        const promise = driver.proxyCommand?.('/a', 'GET');
        await clock.tickAsync(5000);
        assert.equal(await promise, 'cmd');
        assert.equal(cd.restart.calledOnce, true);
        assert.equal(cd.start.calledWith(cd.capabilities, false), true);
      } finally {
        clock.restore();
      }
    });

    it('does not start an instance that has been stopped during a restore', async function () {
      const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'performance', 'Date']});
      try {
        const cd = makeChromedriver();
        cd.jwproxy.command.onFirstCall().rejects(lostError());
        cd.restart.callsFake(async () => {
          throw new Error("Can't restart when we're not online");
        });
        cd.restart.onFirstCall().callsFake(async () => {
          cd.state = Chromedriver.STATE_RESTARTING;
          throw new Error('no webview yet');
        });
        bindChromedriverProxy.bind(driver)(cd);
        const failed = assert.rejects(async () => await driver.proxyCommand?.('/a', 'GET'), /closed/);
        await clock.tickAsync(500);
        // the driver session is deleted
        cd.state = Chromedriver.STATE_STOPPED;
        await clock.tickAsync(20000);
        await failed;
        assert.equal(cd.start.called, false);
      } finally {
        clock.restore();
      }
    });
  });

  describe('setupExistingChromedriver', function () {
    // same as the real one: only an online instance answers and can be restarted
    function makeExistingChromedriver() {
      const cd = makeChromedriver();
      cd.hasWorkingWebview = sinon.stub().callsFake(async () => cd.state === Chromedriver.STATE_ONLINE);
      cd.restart.callsFake(async () => {
        if (cd.state !== Chromedriver.STATE_ONLINE) {
          throw new Error("Can't restart when we're not online");
        }
        cd.state = Chromedriver.STATE_RESTARTING;
        return await cd.start(cd.capabilities, false);
      });
      return cd;
    }

    it('starts the instance if a previous restart has failed', async function () {
      const cd = makeExistingChromedriver();
      cd.hasWorkingWebview.onFirstCall().resolves(false);
      cd.start.onFirstCall().rejects(new Error('chrome not reachable'));
      await assert.rejects(setupExistingChromedriver.bind(driver)(cd, 'WEBVIEW_1'), /chrome not reachable/);
      assert.equal(cd.state, Chromedriver.STATE_RESTARTING);

      // the web view is available again
      assert.equal(await setupExistingChromedriver.bind(driver)(cd, 'WEBVIEW_1'), cd);
      assert.equal(cd.state, Chromedriver.STATE_ONLINE);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.start.lastCall.calledWithExactly(cd.capabilities, false), true);
    });

    for (const state of [Chromedriver.STATE_STARTING, Chromedriver.STATE_STOPPING, Chromedriver.STATE_STOPPED]) {
      it(`does not start an instance in the ${state} state`, async function () {
        const cd = makeExistingChromedriver();
        cd.state = state;
        await assert.rejects(setupExistingChromedriver.bind(driver)(cd, 'WEBVIEW_1'), /not online/);
        assert.equal(cd.start.called, false);
      });
    }

    it('waits for a restore in progress instead of starting the instance twice', async function () {
      const cd = makeExistingChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      let finishStart!: () => void;
      const starting = new Promise<void>((resolve) => {
        cd.start.onFirstCall().callsFake(async () => {
          resolve();
          await new Promise<void>((done) => (finishStart = done));
          return await cd.startSession();
        });
      });
      bindChromedriverProxy.bind(driver)(cd);
      const command = driver.proxyCommand?.('/a', 'GET');
      await starting;

      const setup = setupExistingChromedriver.bind(driver)(cd, 'WEBVIEW_1');
      finishStart();
      await Promise.all([command, setup]);
      assert.equal(cd.start.calledOnce, true);
    });
  });

  describe('proxyReqRes', function () {
    it('replays a successful response without restoring', async function () {
      const cd = makeChromedriver();
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({}, res);
      assert.equal(cd.restart.called, false);
      assert.deepEqual(res.json.firstCall.args[0], {value: 'ok'});
    });

    it('restores the session and retries when the response reports a lost connection', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.onFirstCall().callsFake(async (_req: any, res: any) => {
        res.setHeader('content-type', 'application/json').status(404).json(errorBody(LOST_MESSAGE));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element', method: 'POST'}, res);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.proxyReq.calledTwice, true);
      assert.equal(res.json.calledOnce, true);
      assert.deepEqual(res.json.firstCall.args[0], {value: 'ok'});
      assert.equal(res.status.firstCall.args[0], 200);
    });

    it('returns the original error if the restore fails', async function () {
      const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'performance', 'Date']});
      const cd = makeChromedriver();
      cd.restart.rejects(new Error('boom'));
      cd.proxyReq.callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody(LOST_MESSAGE));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      const promise = driver.proxyReqRes?.({}, res);
      try {
        await clock.tickAsync(20000);
        await promise;
        assert.equal(cd.proxyReq.calledOnce, true);
        assert.equal(res.status.firstCall.args[0], 404);
        assert.deepEqual(res.json.firstCall.args[0], errorBody(LOST_MESSAGE));

        // no further restore attempts (and no 15s wait) right after a failure
        const restartCalls = cd.restart.callCount;
        const res2 = makeResponse();
        await driver.proxyReqRes?.({}, res2);
        assert.equal(cd.restart.callCount, restartCalls);
        assert.equal(res2.status.firstCall.args[0], 404);
      } finally {
        clock.restore();
      }
    });

    it('restores but does not retry element-bound requests', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody(LOST_MESSAGE));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element/abc/text', method: 'GET'}, res);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.proxyReq.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 404);
    });

    it('retries requests for the active element', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.onFirstCall().callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody(LOST_MESSAGE));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element/active', method: 'GET'}, res);
      assert.equal(cd.proxyReq.calledTwice, true);
      assert.equal(res.status.firstCall.args[0], 200);
    });

    it('restores but does not replay requests that are not known to be safe', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody(LOST_MESSAGE));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/execute/sync', method: 'POST'}, res);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.proxyReq.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 404);
    });

    it('returns the response of the retry, not the original one', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.onFirstCall().callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody(LOST_MESSAGE));
      });
      cd.proxyReq.onSecondCall().callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody('no such element', 'no such element'));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element', method: 'POST'}, res);
      assert.deepEqual(res.json.firstCall.args[0], errorBody('no such element', 'no such element'));
    });

    it('recovers an offline chromedriver before proxying the next request', async function () {
      const cd = makeChromedriver({state: Chromedriver.STATE_RESTARTING});
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/url', method: 'GET'}, res);
      assert.equal(cd.start.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 200);
    });

    it('retries element lookups with a trailing slash', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.onFirstCall().callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody(LOST_MESSAGE));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element/', method: 'POST'}, res);
      assert.equal(cd.proxyReq.calledTwice, true);
      assert.equal(res.status.firstCall.args[0], 200);
    });

    it('restores on a bare invalid session id response', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.onFirstCall().callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody('invalid session id'));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element', method: 'POST'}, res);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 200);
    });

    it('does not restore on a script error response that mentions an invalid session id', async function () {
      const cd = makeChromedriver();
      const body = errorBody('javascript error: invalid session id in application data', 'javascript error');
      cd.proxyReq.callsFake(async (_req: any, res: any) => {
        res.status(500).json(body);
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/execute/async', method: 'POST'}, res);
      assert.equal(cd.restart.called, false);
      assert.equal(cd.proxyReq.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 500);
      assert.deepEqual(res.json.firstCall.args[0], body);
    });

    it('restores on an unknown error response that reports a lost DevTools connection', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.onFirstCall().callsFake(async (_req: any, res: any) => {
        res.status(500).json(errorBody(DEVTOOLS_MESSAGE, 'unknown error'));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element', method: 'POST'}, res);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 200);
    });

    it('does not restore if a successful response looks like an error', async function () {
      const cd = makeChromedriver();
      const body = {value: {error: 'invalid session id', message: 'stored test result'}};
      cd.proxyReq.callsFake(async (_req: any, res: any) => {
        res.status(200).json(body);
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/execute/async', method: 'POST'}, res);
      assert.equal(cd.restart.called, false);
      assert.equal(cd.proxyReq.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 200);
      assert.deepEqual(res.json.firstCall.args[0], body);
    });

    it('does not restore if an error code other than a connection failure quotes a lost-connection phrase', async function () {
      const cd = makeChromedriver();
      const body = errorBody('no such element: [title="chrome not reachable"]', 'no such element');
      cd.proxyReq.callsFake(async (_req: any, res: any) => {
        res.status(404).json(body);
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({originalUrl: '/session/x/element', method: 'POST'}, res);
      assert.equal(cd.restart.called, false);
      assert.equal(cd.proxyReq.calledOnce, true);
      assert.equal(res.status.firstCall.args[0], 404);
      assert.deepEqual(res.json.firstCall.args[0], body);
    });

    it('does not restore on unrelated error responses', async function () {
      const cd = makeChromedriver();
      cd.proxyReq.callsFake(async (_req: any, res: any) => {
        res.status(404).json(errorBody('no such element', 'no such element'));
      });
      bindChromedriverProxy.bind(driver)(cd);
      const res = makeResponse();
      await driver.proxyReqRes?.({}, res);
      assert.equal(cd.restart.called, false);
      assert.equal(res.status.firstCall.args[0], 404);
    });
  });

  describe('execute', function () {
    it('restores the session on a lost connection without replaying the script', async function () {
      driver.curContext = 'WEBVIEW_foo';
      const cd = makeChromedriver();
      cd.jwproxy.command.onFirstCall().rejects(lostError());
      cd.jwproxy.command.onSecondCall().resolves('title');
      bindChromedriverProxy.bind(driver)(cd);
      await assert.rejects(async () => await driver.execute('return document.title'), /closed/);
      assert.equal(cd.restart.calledOnce, true);
      assert.equal(cd.jwproxy.command.calledOnce, true);
      // an explicitly issued second script succeeds
      assert.equal(await driver.execute('return document.title'), 'title');
      assert.equal(cd.restart.calledOnce, true);
    });
  });
});
