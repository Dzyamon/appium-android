import assert from 'node:assert/strict';
import {utimes} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, describe, it, mock} from 'node:test';

import * as appiumSupport from '@appium/support';
import {fs, system, tempDir} from '@appium/support';
import sinon from 'sinon';
import * as teenProcess from 'teen_process';

const realIsWindows = () => system.isWindows();
const realWhich = (...args: any[]) => fs.which(...(args as [string]));
let currentIsWindows: () => boolean = realIsWindows;
let currentWhich: (...args: any[]) => Promise<string> = realWhich;
let currentExec: (...args: any[]) => any = async () => ({stdout: '', stderr: '', code: 0});

// `default` is not a valid named export
const {default: _default, ...supportExports} = appiumSupport as Record<string, any>;
mock.module('@appium/support', {
  namedExports: {
    ...supportExports,
    system: {...system, isWindows: () => currentIsWindows()},
    fs: {...fs, which: (...args: any[]) => currentWhich(...args)},
  },
});
mock.module('teen_process', {
  namedExports: {
    ...teenProcess,
    exec: (...args: any[]) => currentExec(...args),
  },
});

const {ADB} = await import('../../lib/adb.js');
const {getResourcePath} = await import('../../lib/utils/index.js');
const {getAndroidBinaryPath, getBinaryNameForOS, getBuildToolsDirs, toAvdLocaleArgs} =
  await import('../../lib/tools/system-calls.js');

describe('tools/system-calls', function () {
  let tmpRoot: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async function () {
    tmpRoot = await tempDir.openDir();
    savedEnv = {ANDROID_HOME: process.env.ANDROID_HOME, ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT};
    delete process.env.ANDROID_SDK_ROOT;
    currentIsWindows = () => false;
    getBinaryNameForOS.cache.clear();
  });

  afterEach(async function () {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    currentIsWindows = realIsWindows;
    currentWhich = realWhich;
    getBinaryNameForOS.cache.clear();
    getBuildToolsDirs.cache.clear();
    await fs.rimraf(tmpRoot);
  });

  async function makeFile(...parts: string[]): Promise<string> {
    const file = path.join(tmpRoot, ...parts);
    await fs.mkdirp(path.dirname(file));
    await fs.writeFile(file, '');
    return file;
  }

  describe('getBinaryNameForOS', function () {
    it('should keep the name unchanged on non-Windows systems', function () {
      assert.equal(getBinaryNameForOS('adb'), 'adb');
    });

    it('should append .exe on Windows', function () {
      currentIsWindows = () => true;
      assert.equal(getBinaryNameForOS('adb'), 'adb.exe');
    });

    for (const name of ['android', 'apksigner', 'apkanalyzer']) {
      it(`should append .bat to ${name} on Windows`, function () {
        currentIsWindows = () => true;
        assert.equal(getBinaryNameForOS(name), `${name}.bat`);
      });
    }

    it('should keep an existing extension on Windows', function () {
      currentIsWindows = () => true;
      assert.equal(getBinaryNameForOS('apksigner.jar'), 'apksigner.jar');
    });
  });

  describe('getBuildToolsDirs', function () {
    it('should order by modification time when a folder name is not a semantic version', async function () {
      const olderDir = path.join(tmpRoot, 'build-tools', '34.0.0');
      const newerDir = path.join(tmpRoot, 'build-tools', 'android-4.4W');
      await fs.mkdirp(olderDir);
      await fs.mkdirp(newerDir);
      await utimes(olderDir, new Date('2024-01-01'), new Date('2024-01-01'));
      await utimes(newerDir, new Date('2025-01-01'), new Date('2025-01-01'));
      const dirs = await getBuildToolsDirs(tmpRoot);
      assert.deepEqual(
        dirs.map((dir) => path.basename(dir)),
        ['android-4.4W', '34.0.0'],
      );
    });
  });

  describe('getBinaryFromSdkRoot', function () {
    it('should find adb under platform-tools and cache the path', async function () {
      const adbPath = await makeFile('platform-tools', 'adb');
      const adb = new ADB({sdkRoot: tmpRoot});
      assert.equal(await adb.getBinaryFromSdkRoot('adb'), adbPath);
      assert.equal(adb.binaries?.adb, adbPath);
      await fs.rimraf(adbPath);
      assert.equal(await adb.getBinaryFromSdkRoot('adb'), adbPath);
    });

    it('should find apksigner.jar under the lib folder of the newest build tools', async function () {
      await makeFile('build-tools', '9.0.0', 'lib', 'apksigner.jar');
      const newest = await makeFile('build-tools', '34.0.0', 'lib', 'apksigner.jar');
      await makeFile('build-tools', '30.0.3', 'lib', 'apksigner.jar');
      const adb = new ADB({sdkRoot: tmpRoot});
      assert.equal(await adb.getBinaryFromSdkRoot('apksigner.jar'), newest);
    });

    it('should only use the build tools matching buildToolsVersion', async function () {
      await makeFile('build-tools', '34.0.0', 'aapt2');
      const pinned = await makeFile('build-tools', '30.0.3', 'aapt2');
      const adb = new ADB({sdkRoot: tmpRoot, buildToolsVersion: '30.0.3'});
      assert.equal(await adb.getBinaryFromSdkRoot('aapt2'), pinned);
    });

    it('should reject with the searched name and build tools version when nothing is found', async function () {
      await makeFile('build-tools', '34.0.0', 'zipalign');
      const adb = new ADB({sdkRoot: tmpRoot, buildToolsVersion: '30.0.3'});
      await assert.rejects(adb.getBinaryFromSdkRoot('aapt2'), (err: Error) => {
        assert.ok(err.message.includes(JSON.stringify(path.resolve(tmpRoot, 'platform-tools', 'aapt2'))), err.message);
        assert.ok(err.message.includes('30.0.3'), err.message);
        return true;
      });
    });

    it('should reject when the SDK root is not set', async function () {
      const adb = new ADB();
      adb.sdkRoot = undefined;
      await assert.rejects(adb.getBinaryFromSdkRoot('adb'), /SDK root/);
    });
  });

  describe('getAndroidBinaryPath', function () {
    it('should find the emulator under ANDROID_HOME', async function () {
      process.env.ANDROID_HOME = tmpRoot;
      const emulatorPath = await makeFile('emulator', 'emulator');
      assert.equal(await getAndroidBinaryPath('emulator'), emulatorPath);
    });

    it('should reject with the SDK root when the binary is missing', async function () {
      process.env.ANDROID_HOME = tmpRoot;
      await assert.rejects(getAndroidBinaryPath('emulator'), (err: Error) => {
        assert.ok(err.message.includes(`'emulator'`), err.message);
        assert.ok(err.message.includes(tmpRoot), err.message);
        return true;
      });
    });
  });

  describe('killAllEmulators', function () {
    afterEach(function () {
      currentExec = async () => ({stdout: '', stderr: '', code: 0});
    });

    it('should force kill emulator.exe and its child processes with taskkill on Windows', async function () {
      currentIsWindows = () => true;
      const execStub = sinon.stub().resolves({stdout: '', stderr: '', code: 0});
      currentExec = execStub;
      await new ADB().killAllEmulators();
      assert.deepEqual(execStub.firstCall.args, ['TASKKILL', ['/F', '/T', '/IM', 'emulator.exe']]);
    });

    it('should kill emulator processes with killall on other platforms', async function () {
      currentIsWindows = () => false;
      const execStub = sinon.stub().resolves({stdout: '', stderr: '', code: 0});
      currentExec = execStub;
      await new ADB().killAllEmulators();
      assert.deepEqual(execStub.firstCall.args, ['/usr/bin/killall', ['-m', 'emulator*']]);
    });

    it('should wrap the error of the kill command', async function () {
      currentExec = sinon.stub().rejects(new Error('No matching processes'));
      await assert.rejects(new ADB().killAllEmulators(), /Error killing emulators.*No matching processes/);
    });
  });

  describe('getBinaryFromPath', function () {
    it('should return the PATH location and cache it', async function () {
      const whichStub = sinon.stub().resolves('/usr/local/bin/bundletool');
      currentWhich = whichStub;
      const adb = new ADB();
      assert.equal(await adb.getBinaryFromPath('bundletool'), '/usr/local/bin/bundletool');
      assert.equal(await adb.getBinaryFromPath('bundletool'), '/usr/local/bin/bundletool');
      assert.equal(adb.binaries?.bundletool, '/usr/local/bin/bundletool');
      assert.equal(whichStub.callCount, 1);
    });

    it('should reject naming the SDK variables when the binary is not in PATH', async function () {
      currentWhich = sinon.stub().rejects(new Error('not found: bundletool'));
      const adb = new ADB();
      await assert.rejects(adb.getBinaryFromPath('bundletool'), (err: Error) => {
        assert.ok(err.message.includes(`'bundletool'`), err.message);
        assert.ok(err.message.includes('ANDROID_HOME'), err.message);
        return true;
      });
    });
  });
});

describe('toAvdLocaleArgs', function () {
  it('should build language, country and locale properties', function () {
    assert.deepEqual(toAvdLocaleArgs('FR', 'ca'), [
      '-prop',
      'persist.sys.language=fr',
      '-prop',
      'persist.sys.country=CA',
      '-prop',
      'persist.sys.locale=fr-CA',
    ]);
  });

  it('should use the language as the locale when no country is given', function () {
    assert.deepEqual(toAvdLocaleArgs('JA', null), [
      '-prop',
      'persist.sys.language=ja',
      '-prop',
      'persist.sys.locale=ja',
    ]);
  });

  it('should return no arguments when neither language nor country is given', function () {
    assert.deepEqual(toAvdLocaleArgs(null, null), []);
  });
});

const OPENSSL = '/usr/bin/openssl';
const CERT_HASH = 'db3a806b';
const CERT_TEXT =
  'Certificate:\n    Data:\n        Version: 3 (0x2)\n        Serial Number:\n            93:6e:ac:be:07:f2:01:df\n';

/**
 * Replaces `openssl` with a stub that answers like the real tool does for the
 * AOSP test certificate under `keys/`.
 */
function useOpenSslStubs() {
  const ctx = {} as {
    adb: InstanceType<typeof ADB>;
    certPem: Buffer;
    srcCertContent: Buffer | undefined;
  };

  beforeEach(async function () {
    ctx.adb = new ADB();
    ctx.certPem = await fs.readFile(await getResourcePath(path.join('keys', 'testkey.x509.pem')));
    ctx.srcCertContent = undefined;
    currentIsWindows = () => false;
    currentWhich = async (name: string) => {
      assert.equal(name, 'openssl');
      return OPENSSL;
    };
    currentExec = async (cmd: string, args: string[], opts?: {isBuffer?: boolean}) => {
      assert.equal(cmd, OPENSSL);
      let stdout: string;
      if (args.includes('-hash')) {
        ctx.srcCertContent = await fs.readFile(args.at(-1)!);
        stdout = `${CERT_HASH}\n`;
      } else {
        stdout = args.includes('-text') ? CERT_TEXT : ctx.certPem.toString();
      }
      return opts?.isBuffer
        ? {stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), code: 0}
        : {stdout, stderr: '', code: 0};
    };
  });

  afterEach(function () {
    sinon.restore();
    currentWhich = realWhich;
    currentIsWindows = realIsWindows;
  });

  return ctx;
}

describe('installMitmCertificate', function () {
  const ctx = useOpenSslStubs();

  it('should remount, push the certificate named by its hash into the system CA store and remount again', async function () {
    let pushedContent: Buffer | undefined;
    const pushStub = sinon.stub(ctx.adb, 'push').callsFake(async (localPath: string) => {
      pushedContent = await fs.readFile(localPath);
    });
    const adbExecStub = sinon.stub(ctx.adb, 'adbExec').resolves('remount succeeded');
    await ctx.adb.installMitmCertificate(ctx.certPem.toString('base64'));
    assert.deepEqual(ctx.srcCertContent, ctx.certPem);
    assert.equal(path.basename(pushStub.firstCall.args[0]), `${CERT_HASH}.0`);
    assert.equal(pushStub.firstCall.args[1], '/system/etc/security/cacerts');
    assert.deepEqual(pushedContent, Buffer.concat([ctx.certPem, Buffer.from(CERT_TEXT)]));
    assert.deepEqual(
      adbExecStub.args.map((args) => args[0]),
      [['remount'], ['remount']],
    );
    assert.ok(adbExecStub.firstCall.calledBefore(pushStub.firstCall));
    assert.ok(pushStub.firstCall.calledBefore(adbExecStub.secondCall));
  });

  it('should retry the first remount after 2000ms when it fails', async function () {
    const clock = sinon.useFakeTimers({toFake: ['setTimeout']});
    let onFirstRemount!: () => void;
    const firstRemount = new Promise<void>((resolve) => {
      onFirstRemount = resolve;
    });
    const pushStub = sinon.stub(ctx.adb, 'push').resolves();
    const adbExecStub = sinon.stub(ctx.adb, 'adbExec');
    adbExecStub.onFirstCall().callsFake(async () => {
      onFirstRemount();
      throw new Error(
        `Error executing adbExec. Original error: 'Command 'adb -P 5037 -s emulator-5554 remount' exited with code 1'; ` +
          'Command output: remount of the / superblock failed: Permission denied',
      );
    });
    adbExecStub.resolves('remount succeeded');
    const installed = ctx.adb.installMitmCertificate(ctx.certPem);
    await firstRemount;
    await clock.tickAsync(1999);
    assert.equal(adbExecStub.callCount, 1);
    await clock.tickAsync(1);
    await installed;
    assert.equal(adbExecStub.callCount, 3);
    assert.equal(pushStub.callCount, 1);
  });

  it('should reject with the original error when the push fails', async function () {
    const pushError = new Error(`adb: error: failed to copy '${CERT_HASH}.0': Read-only file system`);
    sinon.stub(ctx.adb, 'push').rejects(pushError);
    sinon.stub(ctx.adb, 'adbExec').resolves('');
    await assert.rejects(ctx.adb.installMitmCertificate(ctx.certPem), (err: Error) => {
      assert.ok(err.message.includes(pushError.message), err.message);
      assert.equal(err.cause, pushError);
      return true;
    });
  });
});

describe('isMitmCertificateInstalled', function () {
  const ctx = useOpenSslStubs();

  for (const installed of [true, false]) {
    it(`should return ${installed} from the check of the hash-named file in the CA store`, async function () {
      const fileExistsStub = sinon.stub(ctx.adb, 'fileExists').resolves(installed);
      assert.equal(await ctx.adb.isMitmCertificateInstalled(ctx.certPem), installed);
      assert.deepEqual(ctx.srcCertContent, ctx.certPem);
      assert.deepEqual(fileExistsStub.firstCall.args, [`/system/etc/security/cacerts/${CERT_HASH}.0`]);
    });
  }

  it('should reject without checking the device when openssl fails', async function () {
    const srcCert = '/tmp/20261212-4242-1x2y3z.abcd/source.cer';
    const opensslError = new Error(`Command '${OPENSSL} x509 -noout -hash -in ${srcCert}' exited with code 1`);
    currentExec = sinon.stub().rejects(opensslError);
    const fileExistsStub = sinon.stub(ctx.adb, 'fileExists').resolves(true);
    await assert.rejects(ctx.adb.isMitmCertificateInstalled(ctx.certPem), (err: Error) => {
      assert.ok(err.message.includes(opensslError.message), err.message);
      assert.equal(err.cause, opensslError);
      return true;
    });
    assert.equal(fileExistsStub.callCount, 0);
  });

  it('should reject when openssl is not in PATH', async function () {
    currentWhich = sinon.stub().rejects(new Error('not found: openssl'));
    await assert.rejects(ctx.adb.isMitmCertificateInstalled(ctx.certPem), /\bopenssl\b/);
  });
});
