import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, it, mock} from 'node:test';

import * as appiumSupport from '@appium/support';
import {net, system} from '@appium/support';
import sinon from 'sinon';
import * as teenProcess from 'teen_process';

import {CHROMEDRIVER_STATES} from '../../lib/constants.js';

let currentIsWindows: () => boolean = () => false;
let currentPortStatus: (...args: any[]) => any = async () => 'closed';
let currentExec: (...args: any[]) => any = async () => ({stdout: '', stderr: '', code: 0});

// `default` is not a valid named export
const {default: _default, ...supportExports} = appiumSupport as Record<string, any>;
mock.module('@appium/support', {
  namedExports: {
    ...supportExports,
    system: {...system, isWindows: () => currentIsWindows()},
    net: {...net, checkPortStatus: (...args: any[]) => currentPortStatus(...args)},
  },
});
mock.module('teen_process', {
  namedExports: {
    ...teenProcess,
    exec: (...args: any[]) => currentExec(...args),
  },
});

const {buildChromedriverArgs, getStatus, killAll, waitForOnline} = await import('../../lib/commands/process.js');

const PORT = 9515;
const CHROMEDRIVER = '/home/user/.appium/chromedriver/chromedriver_linux64_v120.0.6099.109';
// The payload of the `GET /status` response of ChromeDriver 120
const READY_STATUS = {
  build: {version: '120.0.6099.109 (3419140ab665596f21b385ce136419fde0924272-refs/branch-heads/6099@{#1483})'},
  message: 'ChromeDriver ready for new sessions.',
  os: {arch: 'x86_64', name: 'Linux', version: '6.5.0-15-generic'},
  ready: true,
};

function makeContext(props: Record<string, any> = {}): any {
  return {
    log: {
      debug: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    },
    state: CHROMEDRIVER_STATES.STARTING,
    proxyPort: PORT,
    chromedriver: CHROMEDRIVER,
    disableBuildCheck: false,
    _driverVersion: null,
    _onlineStatus: null,
    ...props,
  };
}

function makeAdb(defaultArgs: string[], forwards: string[]): any {
  return {
    adbPort: 5037,
    executable: {defaultArgs},
    getForwardList: sinon.stub().resolves(forwards),
    removePortForward: sinon.stub().resolves(),
  };
}

describe('process commands', function () {
  afterEach(function () {
    currentIsWindows = () => false;
    currentPortStatus = async () => 'closed';
    currentExec = async () => ({stdout: '', stderr: '', code: 0});
  });

  describe('buildChromedriverArgs', function () {
    it('should only pass the port and --verbose by default', function () {
      assert.deepStrictEqual(buildChromedriverArgs.call(makeContext()), [`--port=${PORT}`, '--verbose']);
    });

    it('should add the adb port, custom args, log path and --disable-build-check in order', function () {
      const ctx = makeContext({
        adb: makeAdb([], []),
        cmdArgs: ['--allowed-ips=127.0.0.1', '--readable-timestamp'],
        logPath: '/tmp/chromedriver.log',
        disableBuildCheck: true,
      });
      assert.deepStrictEqual(buildChromedriverArgs.call(ctx), [
        `--port=${PORT}`,
        '--adb-port=5037',
        '--allowed-ips=127.0.0.1',
        '--readable-timestamp',
        '--log-path=/tmp/chromedriver.log',
        '--disable-build-check',
        '--verbose',
      ]);
    });
  });

  describe('getStatus', function () {
    it('should return the response of GET /status from the proxy', async function () {
      const command = sinon.stub().resolves(READY_STATUS);
      const ctx = makeContext({jwproxy: {command}});
      assert.strictEqual(await getStatus.call(ctx), READY_STATUS);
      sinon.assert.calledOnceWithExactly(command, '/status', 'GET');
    });
  });

  describe('waitForOnline', function () {
    let clock: sinon.SinonFakeTimers;
    beforeEach(function () {
      clock = sinon.useFakeTimers({toFake: ['setTimeout']});
    });
    afterEach(function () {
      clock.restore();
    });

    it('should store the status and the driver version once ChromeDriver is ready', async function () {
      const ctx = makeContext({getStatus: sinon.stub().resolves(READY_STATUS)});
      await waitForOnline.call(ctx);
      assert.deepStrictEqual(ctx._onlineStatus, READY_STATUS);
      assert.strictEqual(ctx._driverVersion, '120.0.6099.109');
      sinon.assert.calledOnce(ctx.getStatus);
    });

    it('should poll again while the server is unreachable or not ready', async function () {
      const getStatusStub = sinon.stub();
      getStatusStub
        .onCall(0)
        .rejects(
          new Error(
            `Could not proxy command to the remote server. Original error: connect ECONNREFUSED 127.0.0.1:${PORT}`,
          ),
        );
      getStatusStub.onCall(1).resolves({...READY_STATUS, ready: false});
      getStatusStub.onCall(2).resolves(READY_STATUS);
      const ctx = makeContext({getStatus: getStatusStub});
      const promise = waitForOnline.call(ctx);
      await clock.tickAsync(400);
      await promise;
      sinon.assert.calledThrice(getStatusStub);
      assert.strictEqual(ctx._driverVersion, '120.0.6099.109');
    });

    it('should reject with the returned status after 20 attempts', async function () {
      const notReady = {...READY_STATUS, ready: false};
      const ctx = makeContext({getStatus: sinon.stub().resolves(notReady)});
      const promise = waitForOnline.call(ctx);
      const assertion = assert.rejects(promise, (err: Error) => err.message.includes(JSON.stringify(notReady)));
      await clock.tickAsync(19 * 200);
      await assertion;
      assert.strictEqual(ctx.getStatus.callCount, 20);
    });

    it('should stop polling and reject once the process has stopped', async function () {
      const ctx = makeContext();
      ctx.getStatus = sinon.stub().callsFake(async () => {
        // the process exit listener switches the state while ChromeDriver is starting
        ctx.state = CHROMEDRIVER_STATES.STOPPED;
        return {...READY_STATUS, ready: false};
      });
      const promise = waitForOnline.call(ctx);
      const assertion = assert.rejects(promise, Error);
      await clock.tickAsync(200);
      sinon.assert.calledOnce(ctx.getStatus);
      await assertion;
    });
  });

  describe('killAll', function () {
    let execStub: sinon.SinonStub;
    beforeEach(function () {
      execStub = sinon.stub().resolves({stdout: '', stderr: '', code: 0});
      currentExec = execStub;
    });

    it('should kill old drivers listening on the same port with pkill', async function () {
      await killAll.call(makeContext());
      sinon.assert.calledOnceWithExactly(execStub, 'pkill', ['-15', '-f', `${CHROMEDRIVER}.*--port=${PORT}`]);
    });

    it('should kill old drivers listening on the same port with PowerShell on Windows', async function () {
      currentIsWindows = () => true;
      const portStatusStub = sinon.stub().resolves('open');
      currentPortStatus = portStatusStub;
      execStub.resolves({
        stdout: '\r\nReturnValue PSComputerName\r\n----------- --------------\r\n          2\r\n',
        stderr: '',
        code: 0,
      });
      const context = makeContext();
      await killAll.call(context);
      sinon.assert.calledOnceWithExactly(portStatusStub, PORT);
      sinon.assert.calledOnceWithExactly(
        execStub,
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          // autodownloaded drivers are named like chromedriver-win64_v120.0.6099.109.exe,
          // and the space keeps drivers on longer port numbers, like 95150, alive
          `Get-CimInstance Win32_Process -Filter "Name LIKE '%chromedriver%.exe' AND CommandLine LIKE '%--port=${PORT} %'" | ` +
            'Invoke-CimMethod -MethodName Terminate',
        ],
        {timeout: 20000},
      );
      // Terminate reports a refusal only in its return value
      sinon.assert.calledWithMatch(context.log.debug, /ReturnValue[^]+2$/);
    });

    it('should log if the port is used by another program on Windows', async function () {
      currentIsWindows = () => true;
      currentPortStatus = async () => 'open';
      const context = makeContext();
      await killAll.call(context);
      sinon.assert.calledOnceWithMatch(context.log.info, /No old chromedrivers/);
      sinon.assert.notCalled(context.log.warn);
    });

    it('should not look for old drivers on Windows if the port is free', async function () {
      currentIsWindows = () => true;
      currentPortStatus = async () => 'closed';
      const adb = makeAdb(['-P', '5037'], ['emulator-5554 tcp:9222 localabstract:webview_devtools_remote_4321']);
      await killAll.call(makeContext({adb}));
      sinon.assert.notCalled(execStub);
      sinon.assert.calledOnceWithExactly(adb.removePortForward, '9222');
    });

    it('should warn if old drivers cannot be cleaned up on Windows', async function () {
      currentIsWindows = () => true;
      currentPortStatus = async () => 'open';
      execStub.rejects(new Error("Command 'powershell' not found. Is it installed?"));
      const context = makeContext();
      await killAll.call(context);
      sinon.assert.calledOnceWithMatch(context.log.warn, /'powershell' not found/);
    });

    it('should still clean the forwarded ports if no old driver was found', async function () {
      // pkill exits with 1 if no process matched
      execStub.rejects(
        Object.assign(new Error(`Command 'pkill -15 -f ${CHROMEDRIVER}.\\*--port\\=${PORT}' exited with code 1`), {
          stdout: '',
          stderr: '',
          code: 1,
        }),
      );
      const adb = makeAdb(['-P', '5037'], ['emulator-5554 tcp:9222 localabstract:webview_devtools_remote_4321']);
      await killAll.call(makeContext({adb}));
      sinon.assert.calledOnceWithExactly(adb.removePortForward, '9222');
    });

    it('should only remove the WebView devtools forwards of the device under test', async function () {
      const adb = makeAdb(
        ['-P', '5037', '-s', 'emulator-5554'],
        [
          'emulator-5554 tcp:9222 localabstract:webview_devtools_remote_4321',
          'emulator-5556 tcp:9223 localabstract:webview_devtools_remote_8765',
          'emulator-5554 tcp:8200 tcp:6790',
        ],
      );
      await killAll.call(makeContext({adb}));
      sinon.assert.calledOnceWithExactly(adb.removePortForward, '9222');
    });

    it('should remove the WebView devtools forwards of all devices if no device is selected', async function () {
      const adb = makeAdb(
        ['-P', '5037'],
        [
          'emulator-5554 tcp:9222 localabstract:webview_devtools_remote_4321',
          'emulator-5556 tcp:9223 localabstract:webview_devtools_remote_8765',
          'emulator-5554 tcp:8200 tcp:6790',
        ],
      );
      await killAll.call(makeContext({adb}));
      assert.deepStrictEqual(adb.removePortForward.args, [['9222'], ['9223']]);
    });

    it('should not fail if the forwarded ports cannot be listed', async function () {
      const adb = makeAdb(['-P', '5037', '-s', 'emulator-5554'], []);
      const error = new Error(
        `Error executing adbExec. Original error: 'Command '/opt/android-sdk/platform-tools/adb -P 5037 ` +
          `-s emulator-5554 forward --list' exited with code 1'; Command output: adb: device 'emulator-5554' not found\n`,
      );
      adb.getForwardList.rejects(error);
      const ctx = makeContext({adb});
      await killAll.call(ctx);
      sinon.assert.notCalled(adb.removePortForward);
      sinon.assert.calledWithMatch(
        ctx.log.warn,
        sinon.match((msg: string) => msg.includes(error.message)),
      );
    });
  });
});
