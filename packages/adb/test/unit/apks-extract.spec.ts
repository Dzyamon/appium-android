import assert from 'node:assert/strict';
import path from 'node:path';
import {after, before, beforeEach, describe, it, mock} from 'node:test';

import * as appiumSupport from '@appium/support';

const {fs, tempDir, zip} = appiumSupport;

let openedDirs: string[] = [];

// `default` is not a valid named export
const {default: _default, ...supportExports} = appiumSupport as Record<string, any>;
mock.module('@appium/support', {
  namedExports: {
    ...supportExports,
    tempDir: {
      ...tempDir,
      openDir: async () => {
        const dir = await tempDir.openDir();
        openedDirs.push(dir);
        return dir;
      },
    },
  },
});

const {ADB} = await import('../../lib/adb.js');

describe('extracting files from .apks bundles', function () {
  let fixturesRoot: string;
  let adb: InstanceType<typeof ADB>;

  /** Every bundle gets unique content, so that the tests do not share the module level cache */
  async function makeApks(name: string, splits: string[]): Promise<string> {
    const content = path.join(fixturesRoot, name);
    await fs.mkdir(path.join(content, 'splits'), {recursive: true});
    await fs.writeFile(path.join(content, 'name.txt'), name);
    for (const split of splits) {
      await fs.writeFile(path.join(content, 'splits', split), split);
    }
    const apks = path.join(fixturesRoot, `${name}.apks`);
    await fs.writeFile(apks, await zip.toInMemoryZip(content, {level: 0}));
    return apks;
  }

  before(async function () {
    fixturesRoot = await tempDir.openDir();
    adb = new ADB();
  });

  beforeEach(function () {
    openedDirs = [];
  });

  after(async function () {
    await fs.rimraf(fixturesRoot);
  });

  it('extracts the language split if the bundle has it', async function () {
    const apks = await makeApks('with-language', ['base-master.apk', 'base-en.apk']);
    const result = await adb.extractLanguageApk(apks);
    assert.equal(path.basename(result), 'base-en.apk');
    assert.equal(await fs.readFile(result, 'utf8'), 'base-en.apk');
  });

  it('unpacks the bundle once if the language split is missing', async function () {
    const apks = await makeApks('without-language', ['base-master.apk']);
    for (let i = 0; i < 2; i++) {
      const result = await adb.extractLanguageApk(apks);
      assert.equal(path.basename(result), 'base-master.apk');
      assert.ok(await fs.exists(result));
    }
    assert.equal(openedDirs.length, 1);
  });

  it('fails if the bundle does not have the file', async function () {
    const apks = await makeApks('without-base', ['base-en.apk']);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(adb.extractBaseApk(apks), /base-master\.apk cannot be found/);
    }
    assert.equal(openedDirs.length, 1);
  });

  it('unpacks the bundle again if the cached copy has been damaged', async function () {
    const apks = await makeApks('damaged-cache', ['base-master.apk']);
    const first = await adb.extractBaseApk(apks);
    await fs.rimraf(first);
    const second = await adb.extractBaseApk(apks);
    assert.notEqual(second, first);
    assert.ok(await fs.exists(second));
    assert.equal(openedDirs.length, 2);
  });

  it('removes the temporary folder if the bundle cannot be unpacked', async function () {
    const apks = path.join(fixturesRoot, 'broken.apks');
    await fs.writeFile(apks, 'not a zip archive');
    await assert.rejects(adb.extractBaseApk(apks));
    assert.equal(openedDirs.length, 1);
    assert.equal(await fs.exists(openedDirs[0]), false);
  });
});
