import assert from 'node:assert/strict';
import http from 'node:http';
import {describe, it, beforeEach, afterEach, before} from 'node:test';

import {ADB} from 'appium-adb';
import sinon from 'sinon';

import {DEVTOOLS_SOCKET_PATTERN} from '../../../lib/commands/context/helpers.js';
import * as webviewHelpers from '../../../lib/commands/context/helpers.js';
import {AndroidDriver} from '../../../lib/driver.js';

const sandbox = sinon.createSandbox();

describe('Webview Helpers', function () {
  const adb = new ADB();
  let driver = new AndroidDriver();
  let stubbedShell: sinon.SinonStub;

  before(async function () {
    driver = new AndroidDriver();
    driver.adb = adb;
  });

  afterEach(function () {
    sandbox.restore();
  });

  describe('DEVTOOLS_SOCKET_PATTERN', function () {
    it('patting patterns with webview_devtools_remote_22138', function () {
      assert.strictEqual(DEVTOOLS_SOCKET_PATTERN.test('@webview_devtools_remote_22138'), true);
    });
    it('patting patterns with webview_devtools_remote_m6x_27719', function () {
      assert.strictEqual(DEVTOOLS_SOCKET_PATTERN.test('@webview_devtools_remote_m6x_27719'), true);
    });
    it('patting patterns with chrome_devtools_remote', function () {
      assert.strictEqual(DEVTOOLS_SOCKET_PATTERN.test('@chrome_devtools_remote'), true);
    });
  });

  describe('When the webviews are obtained', function () {
    describe('for an app that embeds Chromium', function () {
      let webViews: string[];

      beforeEach(async function () {
        stubbedShell = sandbox.stub(adb, 'shell').callsFake(function () {
          return Promise.resolve(
            'Num       RefCount Protocol Flags    Type St Inode Path\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2818 /dev/socket/ss_conn_daemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  9231 @mcdaemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01 245445 @webview_devtools_remote_123\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2826 /dev/socket/installd\n',
          );
        }) as sinon.SinonStub;
        const webviewsMapping = await webviewHelpers.getWebViewsMapping.bind(driver)({
          androidDeviceSocket: 'webview_devtools_remote_123',
          ensureWebviewsHavePages: false,
          enableWebviewDetailsCollection: false,
        });
        webViews = webviewHelpers.parseWebviewNames.bind(driver)(webviewsMapping, {
          ensureWebviewsHavePages: false,
        });
      });

      it('then the unix sockets are queried', function () {
        assert.strictEqual(stubbedShell.calledOnce, true);
        assert.deepStrictEqual(stubbedShell.getCall(0).args[0], ['cat', '/proc/net/unix']);
      });

      it('then the webview is returned', function () {
        assert.strictEqual(webViews.length, 1);
        assert.deepStrictEqual(webViews, ['WEBVIEW_123']);
      });
    });

    describe('for a Chromium webview', function () {
      let webViews: string[];

      beforeEach(async function () {
        stubbedShell = sandbox.stub(adb, 'shell').callsFake(function () {
          return Promise.resolve(
            'Num       RefCount Protocol Flags    Type St Inode Path\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2818 /dev/socket/ss_conn_daemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  9231 @mcdaemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01 245445 @chrome_devtools_remote\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2826 /dev/socket/installd\n',
          );
        });

        const webviewsMapping = await webviewHelpers.getWebViewsMapping.bind(driver)({
          androidDeviceSocket: 'chrome_devtools_remote',
          ensureWebviewsHavePages: false,
          enableWebviewDetailsCollection: false,
        });
        webViews = webviewHelpers.parseWebviewNames.bind(driver)(webviewsMapping, {
          ensureWebviewsHavePages: false,
        });
      });

      it('then the unix sockets are queried', function () {
        assert.strictEqual(stubbedShell.calledOnce, true);
        assert.deepStrictEqual(stubbedShell.getCall(0).args[0], ['cat', '/proc/net/unix']);
      });

      it('then the webview is returned', function () {
        assert.strictEqual(webViews.length, 1);
        assert.deepStrictEqual(webViews, ['CHROMIUM']);
      });
    });

    describe('and the webview process may be frozen', function () {
      const pidSockets =
        'Num       RefCount Protocol Flags    Type St Inode Path\n' +
        '0000000000000000: 00000002 00000000 00010000 0001 01 245445 @webview_devtools_remote_123\n';
      let adbShell: sinon.SinonStub;
      let adbExec: sinon.SinonStub;

      async function getWebviews(unixSockets = pidSockets): Promise<void> {
        adbShell = sandbox.stub(adb, 'shell').resolves(unixSockets);
        sandbox.stub(adb, 'getProcessNameById').resolves('io.appium.android.apis');
        adbExec = sandbox.stub(adb, 'adbExec').rejects(new Error('forward failed'));
        await webviewHelpers.getWebViewsMapping.bind(driver)();
      }

      function assertPagesRequested(): void {
        assert.strictEqual(adbExec.firstCall?.args[0][0], 'forward');
      }

      it('then the activity manager is not queried', async function () {
        // 'dumpsys activity cao' may deadlock the system server
        await getWebviews();
        assert.deepStrictEqual(
          adbShell.getCalls().map(({args}) => args[0]),
          [['cat', '/proc/net/unix']],
        );
        assertPagesRequested();
      });

      describe('and its socket has connections nobody accepts', function () {
        const header = 'Num       RefCount Protocol Flags    Type St Inode Path\n';
        const listening = (inode: number, name: string): string =>
          `0000000000000000: 00000002 00000000 00010000 0001 01 ${inode} @${name}\n`;
        const queued = (name: string): string =>
          `0000000000000000: 00000003 00000000 00000000 0001 02     0 @${name}\n`;

        it('then the webview is not asked for its pages', async function () {
          await getWebviews(header + listening(1, 'Terrace_devtools_remote') + queued('Terrace_devtools_remote'));
          assert.strictEqual(adbExec.callCount, 0);
        });

        it('then the webview without a process id stays listed', async function () {
          const unixSockets = header + listening(1, 'Terrace_devtools_remote') + queued('Terrace_devtools_remote');
          await getWebviews(unixSockets);
          const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)({
            ensureWebviewsHavePages: false,
            enableWebviewDetailsCollection: false,
          });
          assert.deepStrictEqual(
            mapping.map(({webview}) => webview),
            ['WEBVIEW_Terrace'],
          );
        });

        it('then a webview with a process id is skipped too', async function () {
          await getWebviews(pidSockets + queued('webview_devtools_remote_123'));
          assert.strictEqual(adbExec.callCount, 0);
        });

        it('then the chromium socket is skipped too', async function () {
          adbShell = sandbox
            .stub(adb, 'shell')
            .resolves(header + listening(1, 'chrome_devtools_remote') + queued('chrome_devtools_remote'));
          adbExec = sandbox.stub(adb, 'adbExec').rejects(new Error('forward failed'));
          await webviewHelpers.getWebViewsMapping.bind(driver)({androidDeviceSocket: 'chrome_devtools_remote'});
          assert.strictEqual(adbExec.callCount, 0);
        });

        it('then other webviews are still asked for their pages', async function () {
          await getWebviews(
            header +
              listening(1, 'Terrace_devtools_remote') +
              queued('Terrace_devtools_remote') +
              listening(2, 'com.example.app_devtools_remote'),
          );
          assert.strictEqual(adbExec.callCount, 1);
          assert.strictEqual(adbExec.firstCall.args[0][2], 'localabstract:com.example.app_devtools_remote');
        });

        it('then the webview is asked for its pages if the connection is accepted meanwhile', async function () {
          const stalledSockets = header + listening(1, 'Terrace_devtools_remote') + queued('Terrace_devtools_remote');
          const healthySockets = header + listening(1, 'Terrace_devtools_remote');
          adbShell = sandbox.stub(adb, 'shell');
          adbShell.onFirstCall().resolves(stalledSockets);
          adbShell.resolves(healthySockets);
          adbExec = sandbox.stub(adb, 'adbExec').rejects(new Error('forward failed'));
          await webviewHelpers.getWebViewsMapping.bind(driver)();
          assertPagesRequested();
        });

        it('then an accepted connection does not stall the webview', async function () {
          const accepted = '0000000000000000: 00000003 00000000 00000000 0001 03 12345 @Terrace_devtools_remote\n';
          await getWebviews(header + listening(1, 'Terrace_devtools_remote') + accepted);
          assertPagesRequested();
        });

        it('then the sockets are read once if no details are collected', async function () {
          await getWebviews(header + listening(1, 'Terrace_devtools_remote') + queued('Terrace_devtools_remote'));
          adbShell.resetHistory();
          await webviewHelpers.getWebViewsMapping.bind(driver)({
            ensureWebviewsHavePages: false,
            enableWebviewDetailsCollection: false,
          });
          assert.strictEqual(adbShell.callCount, 1);
        });

        it('then the stalled flag is not exposed in the mapping', async function () {
          await getWebviews(header + listening(1, 'Terrace_devtools_remote') + queued('Terrace_devtools_remote'));
          const [item] = await webviewHelpers.getWebViewsMapping.bind(driver)({
            ensureWebviewsHavePages: false,
            enableWebviewDetailsCollection: false,
          });
          assert.ok(!('stalled' in item));
        });

        it('then queued connections to a non-devtools socket are ignored', async function () {
          await getWebviews(pidSockets + queued('some_other_socket') + queued('webview_devtools_remote_999'));
          assertPagesRequested();
        });
      });
    });

    describe('and the wait for webviews with pages is requested', function () {
      const header = 'Num       RefCount Protocol Flags    Type St Inode Path\n';
      const stetho = '0000000000000000: 00000002 00000000 00010000 0001 01 1 @stetho_com.example.app_devtools_remote\n';
      const worker = '0000000000000000: 00000002 00000000 00010000 0001 01 4 @com.example.worker_devtools_remote\n';
      const broken = '0000000000000000: 00000002 00000000 00010000 0001 01 5 @com.example.broken_devtools_remote\n';
      const nulls = '0000000000000000: 00000002 00000000 00010000 0001 01 6 @com.example.nulls_devtools_remote\n';
      const unreachable = '0000000000000000: 00000002 00000000 00010000 0001 01 3 @com.example.app_devtools_remote\n';
      const webview = '0000000000000000: 00000002 00000000 00010000 0001 01 2 @webview_devtools_remote_123\n';
      let adbShell: sinon.SinonStub;
      let servers: http.Server[];

      beforeEach(function () {
        servers = [];
        sandbox.stub(adb, 'getProcessNameById').resolves('io.appium.android.apis');
        sandbox.stub(adb, 'removePortForward').resolves();
        // The sockets serve different /json/list responses, the unreachable one cannot be forwarded
        const responses: [string, unknown][] = [
          ['webview_devtools_remote', [{id: 'page', type: 'page'}]],
          ['stetho', [{id: 'app', type: 'app'}]],
          ['worker', [{id: 'worker', type: 'service_worker'}]],
          ['broken', {error: 'unavailable'}],
          ['nulls', [null]],
        ];
        sandbox.stub(adb, 'adbExec').callsFake(async (args) => {
          const [, tcpPort, remote] = args as string[];
          const targets = responses.find(([name]) => remote.includes(name))?.[1];
          if (targets !== undefined) {
            const server = http.createServer((_req, res) => res.end(JSON.stringify(targets)));
            servers.push(server);
            await new Promise<void>((resolve) =>
              server.listen(Number(tcpPort.replace('tcp:', '')), '127.0.0.1', resolve),
            );
          } else {
            throw new Error('forward failed');
          }
          return '';
        });
      });

      afterEach(async function () {
        await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
      });

      function socketReads(): number {
        return adbShell.getCalls().filter(({args}) => (args[0] as string[])[0] === 'cat').length;
      }

      function stubSockets(...snapshots: string[]): void {
        adbShell = sandbox.stub(adb, 'shell');
        for (const [i, snapshot] of snapshots.entries()) {
          adbShell.onCall(i).resolves(header + snapshot);
        }
        adbShell.resolves(header + snapshots[snapshots.length - 1]);
      }

      it('then it waits past a stetho target until a webview with pages appears', async function () {
        stubSockets(stetho, stetho + webview);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)({waitForWebviewMs: 5000});
        assert.strictEqual(socketReads(), 2);
        assert.ok(mapping.some(({webview}) => webview === 'WEBVIEW_123'));
      });

      it('then it waits past an unreachable socket until a webview with pages appears', async function () {
        stubSockets(unreachable, unreachable + webview);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)({waitForWebviewMs: 5000});
        assert.strictEqual(socketReads(), 2);
        assert.deepStrictEqual(webviewHelpers.parseWebviewNames.bind(driver)(mapping), [
          'WEBVIEW_io.appium.android.apis',
        ]);
      });

      it('then a stetho app target is not returned as a webview', async function () {
        stubSockets(stetho);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)();
        assert.strictEqual(mapping.length, 1);
        assert.deepStrictEqual(webviewHelpers.parseWebviewNames.bind(driver)(mapping), []);
        assert.deepStrictEqual(
          webviewHelpers.parseWebviewNames.bind(driver)(mapping, {ensureWebviewsHavePages: false}),
          ['WEBVIEW_stetho_com.example.app'],
        );
      });

      it('then it waits past a service worker target until a webview with pages appears', async function () {
        stubSockets(worker, worker + webview);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)({waitForWebviewMs: 5000});
        assert.strictEqual(socketReads(), 2);
        assert.ok(mapping.some(({webview}) => webview === 'WEBVIEW_123'));
      });

      it('then a service worker target is not returned as a webview', async function () {
        stubSockets(worker);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)();
        assert.deepStrictEqual(webviewHelpers.parseWebviewNames.bind(driver)(mapping), []);
      });

      it('then malformed target lists do not break the discovery of other webviews', async function () {
        stubSockets(broken + nulls + webview);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)();
        assert.deepStrictEqual(webviewHelpers.parseWebviewNames.bind(driver)(mapping), [
          'WEBVIEW_io.appium.android.apis',
        ]);
      });

      it('then it keeps waiting if only malformed target lists are found', async function () {
        stubSockets(broken + nulls, broken + nulls + webview);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)({waitForWebviewMs: 5000});
        assert.strictEqual(socketReads(), 2);
        assert.ok(mapping.some(({webview}) => webview === 'WEBVIEW_123'));
      });

      it('then it returns webviews without pages after the timeout', async function () {
        stubSockets(unreachable);
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)({waitForWebviewMs: 300});
        assert.ok(socketReads() > 1);
        assert.strictEqual(mapping.length, 1);
        assert.deepStrictEqual(webviewHelpers.parseWebviewNames.bind(driver)(mapping), []);
      });

      it('then it does not wait if no timeout is set', async function () {
        stubSockets(unreachable);
        await webviewHelpers.getWebViewsMapping.bind(driver)();
        assert.strictEqual(socketReads(), 1);
      });

      it('then it does not wait for pages if they are not required', async function () {
        stubSockets(unreachable);
        await webviewHelpers.getWebViewsMapping.bind(driver)({
          waitForWebviewMs: 5000,
          ensureWebviewsHavePages: false,
          enableWebviewDetailsCollection: false,
        });
        assert.strictEqual(socketReads(), 1);
      });
    });

    describe('and no webviews exist', function () {
      let webViews: string[];

      beforeEach(async function () {
        stubbedShell = sandbox.stub(adb, 'shell').callsFake(function () {
          return Promise.resolve(
            'Num       RefCount Protocol Flags    Type St Inode Path\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2818 /dev/socket/ss_conn_daemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  9231 @mcdaemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2826 /dev/socket/installd\n',
          );
        });

        const webviewsMapping = await webviewHelpers.getWebViewsMapping.bind(driver)();
        webViews = webviewHelpers.parseWebviewNames.bind(driver)(webviewsMapping, {
          ensureWebviewsHavePages: false,
          enableWebviewDetailsCollection: false,
        });
      });

      it('then the unix sockets are queried', function () {
        assert.strictEqual(stubbedShell.calledOnce, true);
        assert.deepStrictEqual(stubbedShell.getCall(0).args[0], ['cat', '/proc/net/unix']);
      });

      it('then no webviews are returned', function () {
        assert.strictEqual(webViews.length, 0);
      });
    });

    describe('and crosswalk webviews exist', function () {
      let webViews: string[];

      beforeEach(function () {
        stubbedShell = sandbox.stub(adb, 'shell').callsFake(function () {
          return Promise.resolve(
            'Num       RefCount Protocol Flags    Type St Inode Path\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2818 /dev/socket/ss_conn_daemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  9231 @mcdaemon\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01 245445 @com.application.myapp_devtools_remote\n' +
              '0000000000000000: 00000002 00000000 00010000 0001 01  2826 /dev/socket/installd\n',
          );
        });
      });

      describe('and the device socket is not specified', function () {
        beforeEach(async function () {
          const webviewsMapping = await webviewHelpers.getWebViewsMapping.bind(driver)({
            ensureWebviewsHavePages: false,
            enableWebviewDetailsCollection: false,
          });
          webViews = webviewHelpers.parseWebviewNames.bind(driver)(webviewsMapping, {
            ensureWebviewsHavePages: false,
          });
        });

        it('then the unix sockets are queried', function () {
          assert.strictEqual(stubbedShell.calledOnce, true);
          assert.deepStrictEqual(stubbedShell.getCall(0).args[0], ['cat', '/proc/net/unix']);
        });

        it('then the webview is returned', function () {
          assert.strictEqual(webViews.length, 1);
          assert.deepStrictEqual(webViews, ['WEBVIEW_com.application.myapp']);
        });
      });

      describe('and the device socket is specified', function () {
        beforeEach(async function () {
          const webviewsMapping = await webviewHelpers.getWebViewsMapping.bind(driver)({
            androidDeviceSocket: 'com.application.myapp_devtools_remote',
            ensureWebviewsHavePages: false,
            enableWebviewDetailsCollection: false,
          });
          webViews = webviewHelpers.parseWebviewNames.bind(driver)(webviewsMapping, {
            ensureWebviewsHavePages: false,
          });
        });

        it('then the unix sockets are queried', function () {
          assert.strictEqual(stubbedShell.calledOnce, true);
          assert.deepStrictEqual(stubbedShell.getCall(0).args[0], ['cat', '/proc/net/unix']);
        });

        it('then the webview is returned', function () {
          assert.strictEqual(webViews.length, 1);
          assert.deepStrictEqual(webViews, ['WEBVIEW_com.application.myapp']);
        });
      });

      describe('and the device socket is specified but is not found', function () {
        beforeEach(async function () {
          const webviewsMapping = await webviewHelpers.getWebViewsMapping.bind(driver)({
            androidDeviceSocket: 'com.application.myotherapp_devtools_remote',
          });
          webViews = webviewHelpers.parseWebviewNames.bind(driver)(webviewsMapping);
        });

        it('then the unix sockets are queried', function () {
          assert.strictEqual(stubbedShell.calledOnce, true);
          assert.deepStrictEqual(stubbedShell.getCall(0).args[0], ['cat', '/proc/net/unix']);
        });

        it('then no webviews are returned', function () {
          assert.strictEqual(webViews.length, 0);
        });
      });
    });

    describe('and stetho socket exists', function () {
      const header = 'Num       RefCount Protocol Flags    Type St Inode Path\n';
      const stetho = '@stetho_com.google.android.apps.messaging_devtools_remote';
      let adbExec: sinon.SinonStub;

      async function getContexts(unixSockets: string): Promise<string[]> {
        sandbox.stub(adb, 'shell').resolves(unixSockets);
        adbExec = sandbox.stub(adb, 'adbExec').rejects(new Error('forward failed'));
        const mapping = await webviewHelpers.getWebViewsMapping.bind(driver)();
        return webviewHelpers.parseWebviewNames.bind(driver)(mapping);
      }

      it('then a stetho socket of a frozen process is not probed', async function () {
        const webViews = await getContexts(
          `${header}0000000000000000: 00000002 00000000 00010000 0001 01 245445 ${stetho}\n` +
            `0000000000000000: 00000003 00000000 00000000 0001 02     0 ${stetho}\n`,
        );
        assert.strictEqual(adbExec.callCount, 0);
        assert.deepStrictEqual(webViews, []);
      });

      it('then a stetho socket without CDP pages is not returned', async function () {
        const webViews = await getContexts(
          `${header}0000000000000000: 00000002 00000000 00010000 0001 01 245445 ${stetho}\n`,
        );
        assert.strictEqual(adbExec.callCount, 1);
        assert.deepStrictEqual(webViews, []);
      });
    });
  });
});
