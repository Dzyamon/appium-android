import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import {describe, it, beforeEach, afterEach} from 'node:test';
import type {TestContext} from 'node:test';

import * as support from '@appium/support';
import {ADB} from 'appium-adb';
import {errors} from 'appium/driver.js';
import sinon from 'sinon';

import type * as ImageInjectionModule from '../../../lib/commands/image-injection.js';
import {prepareEmulatorForImageInjection} from '../../../lib/commands/image-injection.js';
import {AndroidDriver} from '../../../lib/driver.js';
import {importFresh, mockModule} from '../mock-module-helper.js';

const IMAGE_INJECTION_PATH = '../../../lib/commands/image-injection.js';
const CONFIG_PATH = path.resolve('/sdk', 'emulator', 'resources', 'Toren1BD.posters');

function expectedPayload(size: string, position: string, rotation: string): string {
  return [
    'poster wall',
    'size 2 2',
    'position -0.807 0.320 5.316',
    'rotation 0 -150 0',
    'default poster.png',
    '',
    'poster table',
    `size ${size}`,
    `position ${position}`,
    `rotation ${rotation}`,
    '',
  ].join('\n');
}

const {default: _supportDefault, ...supportNamedExports} = support;

async function mockImageInjection(t: TestContext, tempDirPathStub: sinon.SinonStub) {
  mockModule(t, '@appium/support', {
    ...supportNamedExports,
    tempDir: {...support.tempDir, path: tempDirPathStub},
  });
  return await importFresh<typeof ImageInjectionModule>(IMAGE_INJECTION_PATH, import.meta.url);
}

describe('image injection', function () {
  let driver: AndroidDriver;
  const sandbox = sinon.createSandbox();

  beforeEach(function () {
    driver = new AndroidDriver();
    driver.adb = new ADB();
    driver.opts = {} as any;
  });

  afterEach(function () {
    sandbox.restore();
  });

  describe('prepareEmulatorForImageInjection', function () {
    it('returns false without touching the filesystem when injectedImageProperties is unset', async function () {
      const existsStub = sandbox.stub(support.fs, 'exists');
      const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

      assert.strictEqual(result, false);
      assert.strictEqual(existsStub.called, false);
    });

    it('returns false without rewriting when existing config already matches', async function () {
      driver.opts = {
        injectedImageProperties: {
          size: {scaleX: 2, scaleY: 3},
          position: {x: 1, y: 2, z: -3},
          rotation: {x: 10, y: 20, z: 30},
        },
      } as any;
      const configPath = path.resolve('/sdk', 'emulator', 'resources', 'Toren1BD.posters');
      sandbox.stub(support.fs, 'exists').withArgs(configPath).resolves(true);
      sandbox
        .stub(support.fs, 'readFile')
        .withArgs(configPath, 'utf8')
        .resolves(expectedPayload('2 3', '1 2 -3', '10 20 30'));
      const writeStub = sandbox.stub(support.fs, 'writeFile');

      const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

      assert.strictEqual(result, false);
      assert.strictEqual(writeStub.called, false);
    });

    it('updates existing config using property defaults for omitted fields', async function () {
      driver.opts = {
        injectedImageProperties: {
          size: {scaleX: 2.5},
        },
      } as any;
      const configPath = path.resolve('/sdk', 'emulator', 'resources', 'Toren1BD.posters');
      sandbox.stub(support.fs, 'exists').withArgs(configPath).resolves(true);
      sandbox.stub(support.fs, 'readFile').withArgs(configPath, 'utf8').resolves('poster wall\n');
      const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

      const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

      assert.strictEqual(result, true);
      assert.strictEqual(writeStub.callCount, 1);
      assert.strictEqual(writeStub.firstCall.args[0], configPath);
      const written = String(writeStub.firstCall.args[1]);
      const expected = [
        'poster wall',
        'size 2 2',
        'position -0.807 0.320 5.316',
        'rotation 0 -150 0',
        'default poster.png',
        '',
        'poster table',
        'size 2.5 1',
        'position 0 0 -1.5',
        'rotation 0 0 0',
        '',
      ].join('\n');
      assert.strictEqual(written, expected);
      assert.strictEqual(writeStub.firstCall.args[2], 'utf-8');
    });

    it('does not rewrite when fed its own updated config', async function () {
      driver.opts = {
        injectedImageProperties: {
          size: {scaleX: 2.5},
        },
      } as any;
      const configPath = path.resolve('/sdk', 'emulator', 'resources', 'Toren1BD.posters');
      sandbox.stub(support.fs, 'exists').withArgs(configPath).resolves(true);
      const readStub = sandbox.stub(support.fs, 'readFile');
      readStub.withArgs(configPath, 'utf8').resolves('poster wall\n');
      const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

      const firstResult = await prepareEmulatorForImageInjection.call(driver, '/sdk');
      assert.strictEqual(firstResult, true);

      const written = String(writeStub.firstCall.args[1]);
      readStub.withArgs(configPath, 'utf8').resolves(written);
      const secondResult = await prepareEmulatorForImageInjection.call(driver, '/sdk');
      assert.strictEqual(secondResult, false);
      assert.strictEqual(writeStub.callCount, 1);
    });

    it('writes the default payload when the config file does not exist yet', async function () {
      driver.opts = {
        injectedImageProperties: {},
      } as any;
      const configPath = path.resolve('/sdk', 'emulator', 'resources', 'Toren1BD.posters');
      sandbox.stub(support.fs, 'exists').withArgs(configPath).resolves(false);
      const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

      const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

      assert.strictEqual(result, true);
      assert.strictEqual(writeStub.callCount, 1);
      assert.strictEqual(writeStub.firstCall.args[0], configPath);
      const written = String(writeStub.firstCall.args[1]);
      const expectedDefault = [
        'poster wall',
        'size 2 2',
        'position -0.807 0.320 5.316',
        'rotation 0 -150 0',
        'default poster.png',
        '',
        'poster table',
        'size 1 1',
        'position 0 0 -1.5',
        'rotation 0 0 0',
        '',
      ].join('\n');
      assert.strictEqual(written, expectedDefault);
      assert.strictEqual(writeStub.firstCall.args[2], 'utf-8');
    });

    it('writes the given properties when the config file does not exist yet', async function () {
      driver.opts = {
        injectedImageProperties: {
          size: {scaleX: 2, scaleY: 3},
          position: {x: 1, y: 2, z: -3},
          rotation: {x: 10, y: 20, z: 30},
        },
      } as any;
      const configPath = path.resolve('/sdk', 'emulator', 'resources', 'Toren1BD.posters');
      sandbox.stub(support.fs, 'exists').withArgs(configPath).resolves(false);
      const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

      const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

      assert.strictEqual(result, true);
      assert.strictEqual(writeStub.callCount, 1);
      assert.strictEqual(writeStub.firstCall.args[0], configPath);
      assert.strictEqual(String(writeStub.firstCall.args[1]), expectedPayload('2 3', '1 2 -3', '10 20 30'));
      assert.strictEqual(writeStub.firstCall.args[2], 'utf-8');
    });

    for (const [title, existing] of [
      [
        'the indented format written by older versions',
        [
          'poster wall',
          'size 2 2',
          'position -0.807 0.320 5.316',
          'rotation 0 -150 0',
          'default poster.png',
          '',
          'poster table',
          '    size 2 3',
          '    position 1 2 -3',
          '    rotation 10 20 30',
          '    ',
        ].join('\n'),
      ],
      ['a longer rotation value', expectedPayload('2 3', '1 2 -3', '10 20 30.5')],
      ['a longer size value', expectedPayload('2 3.5', '1 2 -3', '10 20 30')],
      [
        'a second poster table section',
        `${expectedPayload('2 3', '1 2 -3', '10 20 30')}\nposter table\nsize 1 1\nposition 0 0 -1.5\nrotation 0 0 0\n`,
      ],
      ['no poster table section', 'poster wall\nsize 2 3\nposition 1 2 -3\nrotation 10 20 30\n'],
      [
        'the requested values in the wall section only',
        [
          'poster wall',
          'size 2 3',
          'position 1 2 -3',
          'rotation 10 20 30',
          'default poster.png',
          '',
          'poster table',
          'size 1 1',
          'position 0 0 -1.5',
          'rotation 0 0 0',
          '',
        ].join('\n'),
      ],
    ] as const) {
      it(`rewrites an existing config that has ${title}`, async function () {
        driver.opts = {
          injectedImageProperties: {
            size: {scaleX: 2, scaleY: 3},
            position: {x: 1, y: 2, z: -3},
            rotation: {x: 10, y: 20, z: 30},
          },
        } as any;
        sandbox.stub(support.fs, 'exists').withArgs(CONFIG_PATH).resolves(true);
        sandbox.stub(support.fs, 'readFile').withArgs(CONFIG_PATH, 'utf8').resolves(existing);
        const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

        const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

        assert.strictEqual(result, true);
        assert.strictEqual(writeStub.callCount, 1);
        assert.strictEqual(String(writeStub.firstCall.args[1]), expectedPayload('2 3', '1 2 -3', '10 20 30'));
      });
    }

    for (const [title, existing] of [
      ['CRLF line endings', expectedPayload('2 3', '1 2 -3', '10 20 30').replaceAll('\n', '\r\n')],
      ['a BOM', `\uFEFF${expectedPayload('2 3', '1 2 -3', '10 20 30')}`],
      [
        'trailing whitespace',
        expectedPayload('2 3', '1 2 -3', '10 20 30')
          .split('\n')
          .map((line) => `${line} \t`)
          .join('\n'),
      ],
      ['no trailing newline', expectedPayload('2 3', '1 2 -3', '10 20 30').trimEnd()],
      ['trailing blank lines', `${expectedPayload('2 3', '1 2 -3', '10 20 30')}\n\n`],
      [
        'an extra poster section',
        `${expectedPayload('2 3', '1 2 -3', '10 20 30')}\nposter floor\nsize 1 1\nposition 0 -1 0\nrotation -90 0 0\n`,
      ],
    ] as const) {
      it(`does not rewrite a matching config that has ${title}`, async function () {
        driver.opts = {
          injectedImageProperties: {
            size: {scaleX: 2, scaleY: 3},
            position: {x: 1, y: 2, z: -3},
            rotation: {x: 10, y: 20, z: 30},
          },
        } as any;
        sandbox.stub(support.fs, 'exists').withArgs(CONFIG_PATH).resolves(true);
        sandbox.stub(support.fs, 'readFile').withArgs(CONFIG_PATH, 'utf8').resolves(existing);
        const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

        const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

        assert.strictEqual(result, false);
        assert.strictEqual(writeStub.called, false);
      });
    }

    it('writes numeric strings in injectedImageProperties as numbers', async function () {
      driver.opts = {
        injectedImageProperties: {
          size: {scaleX: ' 2.5 '},
          rotation: {x: '10', z: '-1e1'},
        },
      } as any;
      sandbox.stub(support.fs, 'exists').withArgs(CONFIG_PATH).resolves(false);
      const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

      const result = await prepareEmulatorForImageInjection.call(driver, '/sdk');

      assert.strictEqual(result, true);
      assert.strictEqual(String(writeStub.firstCall.args[1]), expectedPayload('2.5 1', '0 0 -1.5', '10 0 -10'));
    });

    for (const [title, props, expectedMessage] of [
      ['NaN', {size: {scaleX: NaN}}, `'injectedImageProperties.size.scaleX' value must be a finite number. NaN`],
      [
        'Infinity',
        {position: {z: Infinity}},
        `'injectedImageProperties.position.z' value must be a finite number. Infinity`,
      ],
      [
        'a non-numeric string',
        {size: {scaleY: '1.5m'}},
        `'injectedImageProperties.size.scaleY' value must be a finite number. "1.5m"`,
      ],
      [
        'an empty string',
        {rotation: {x: ''}},
        `'injectedImageProperties.rotation.x' value must be a finite number. ""`,
      ],
      [
        'a whitespace-only string',
        {rotation: {y: ' \t'}},
        `'injectedImageProperties.rotation.y' value must be a finite number. " \\t"`,
      ],
      [
        'a non-finite numeric string',
        {position: {x: 'Infinity'}},
        `'injectedImageProperties.position.x' value must be a finite number. "Infinity"`,
      ],
      [
        'a boolean',
        {size: {scaleX: true}},
        `'injectedImageProperties.size.scaleX' value must be a finite number. true`,
      ],
      ['a number as a group', {size: 2}, `'injectedImageProperties.size' value must be an object. 2`],
      [
        'an array as a group',
        {position: [1, 2, 3]},
        `'injectedImageProperties.position' value must be an object. [1,2,3]`,
      ],
      [
        'a string with a line break',
        {rotation: {z: '0\ndefault evil.png'}},
        `'injectedImageProperties.rotation.z' value must be a finite number. "0\\ndefault evil.png"`,
      ],
    ] as const) {
      it(`rejects ${title} in injectedImageProperties with InvalidArgumentError`, async function () {
        driver.opts = {injectedImageProperties: props} as any;
        const existsStub = sandbox.stub(support.fs, 'exists').resolves(false);
        const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();

        await assert.rejects(
          prepareEmulatorForImageInjection.call(driver, '/sdk'),
          (err: unknown) => err instanceof errors.InvalidArgumentError && err.message.includes(expectedMessage),
        );
        assert.strictEqual(existsStub.called, false);
        assert.strictEqual(writeStub.called, false);
      });
    }
  });

  describe('mobileInjectEmulatorCameraImage', function () {
    it('rejects on non-emulator devices', async function () {
      sandbox.stub(driver, 'isEmulator').returns(false);

      await assert.rejects(driver.mobileInjectEmulatorCameraImage('iVBORw0KGgo='), /only available on emulators/);
    });

    it('rejects non-string or too-short payloads with InvalidArgumentError', async function () {
      sandbox.stub(driver, 'isEmulator').returns(true);

      await assert.rejects(
        driver.mobileInjectEmulatorCameraImage(null as unknown as string),
        (err: unknown) => err instanceof errors.InvalidArgumentError,
      );
      await assert.rejects(
        driver.mobileInjectEmulatorCameraImage('abcd'),
        (err: unknown) => err instanceof errors.InvalidArgumentError,
      );
    });

    it('rejects non-PNG payloads with InvalidArgumentError', async function () {
      sandbox.stub(driver, 'isEmulator').returns(true);
      const jpegPayload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');

      await assert.rejects(
        driver.mobileInjectEmulatorCameraImage(jpegPayload),
        (err: unknown) => err instanceof errors.InvalidArgumentError && /base64-encoded \.PNG/.test(err.message),
      );
    });

    it('writes decoded PNG bytes to a hashed temp path and injects it via emulator console', async function (t) {
      sandbox.stub(driver, 'isEmulator').returns(true);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const payload = pngBytes.toString('base64');
      const expectedHash = crypto.createHash('sha1').update(pngBytes).digest('hex');
      const tmpImagePath = `/tmp/${expectedHash}.png`;

      const tempDirPathStub = sandbox.stub().resolves(tmpImagePath);
      const {mobileInjectEmulatorCameraImage} = await mockImageInjection(t, tempDirPathStub);
      const writeStub = sandbox.stub(support.fs, 'writeFile').resolves();
      const execEmuStub = sandbox.stub(driver.adb, 'execEmuConsoleCommand').resolves();

      await mobileInjectEmulatorCameraImage.call(driver, payload);

      assert.deepStrictEqual(tempDirPathStub.firstCall.args, [{prefix: expectedHash, suffix: '.png'}]);
      assert.strictEqual(writeStub.callCount, 1);
      assert.strictEqual(writeStub.firstCall.args[0], tmpImagePath);
      assert.deepStrictEqual(writeStub.firstCall.args[1], pngBytes);
      assert.deepStrictEqual(execEmuStub.firstCall.args, [`virtualscene-image table ${tmpImagePath}`]);
    });
  });
});
