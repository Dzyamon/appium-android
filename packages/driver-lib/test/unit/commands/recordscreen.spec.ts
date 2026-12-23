import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {describe, it, beforeEach, afterEach} from 'node:test';

import {ADB} from 'appium-adb';
import sinon from 'sinon';
import type {SubProcess} from 'teen_process';

import {AndroidDriver} from '../../../lib/driver.js';

describe('recording the screen', {timeout: 60000}, function () {
  let driver: AndroidDriver;
  let adb: ADB;
  const sandbox = sinon.createSandbox();

  beforeEach(function () {
    driver = new AndroidDriver();
    adb = new ADB();
    driver.adb = adb;
  });

  afterEach(function () {
    sandbox.restore();
  });

  describe('basic', function () {
    it('should fail to recording the screen on an older emulator', async function () {
      sandbox.stub(driver, 'isEmulator').returns(true);
      sandbox.stub(adb, 'getApiLevel').resolves(26);

      await assert.rejects(driver.startRecordingScreen(), /Screen recording does not work on emulators/);
    });
  });

  describe('after a failed start', function () {
    let processes: FakeScreenRecord[];
    let fileExists: sinon.SinonStub;

    beforeEach(function () {
      processes = [];
      sandbox.stub(driver, 'isEmulator').returns(false);
      sandbox.stub(adb, 'getApiLevel').resolves(34);
      sandbox.stub(adb, 'getProcessIdsByName').callsFake(async () => (processes.some((p) => p.isOnDevice) ? [42] : []));
      sandbox
        .stub(adb, 'shell')
        .withArgs(sinon.match.array.startsWith(['kill']))
        .callsFake(async () => {
          for (const proc of processes) {
            proc.isOnDevice = false;
          }
          return '';
        });
      sandbox.stub(adb, 'screenrecord').callsFake(() => {
        const proc = new FakeScreenRecord();
        processes.push(proc);
        return proc as unknown as SubProcess;
      });
      // an error ends the wait for the file at once, so the tests do not have to wait for the timeout
      fileExists = sandbox.stub(adb, 'fileExists').rejects(new Error('no file'));
    });

    it('should be able to start a new recording', async function () {
      await assert.rejects(driver.startRecordingScreen({videoSize: 'invalid'}), /does not exist after/);

      fileExists.resolves(true);
      assert.equal(await driver.startRecordingScreen(), '');
      assert.equal(driver._screenRecordingProperties?.records.length, 1);
    });

    it('should have nothing to stop', async function () {
      await assert.rejects(driver.startRecordingScreen(), /does not exist after/);

      assert.equal(await driver.stopRecordingScreen(), '');
    });

    it('should not leave the recording process running', async function () {
      await assert.rejects(driver.startRecordingScreen(), /does not exist after/);

      assert.equal(processes.length, 1);
      assert.equal(processes[0].isOnDevice, false);
      assert.equal(processes[0].isRunning, false);
    });

    it('should not start the next chunk when the process ends', async function () {
      await assert.rejects(driver.startRecordingScreen(), /does not exist after/);

      processes[0].emit('end');
      assert.equal(processes.length, 1);
    });

    it('should throw the original error if the cleanup fails', async function () {
      sandbox.stub(FakeScreenRecord.prototype, 'stop').rejects(new Error('cannot stop'));
      await assert.rejects(driver.startRecordingScreen(), /does not exist after/);

      assert.equal(driver._screenRecordingProperties, undefined);
    });
  });
});

class FakeScreenRecord extends EventEmitter {
  isRunning = false;
  isOnDevice = false;

  async start(): Promise<void> {
    this.isRunning = true;
    this.isOnDevice = true;
  }

  async stop(): Promise<void> {
    this.isRunning = false;
  }
}
