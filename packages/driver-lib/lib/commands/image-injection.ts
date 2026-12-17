import crypto from 'node:crypto';
import path from 'node:path';

import {fs, tempDir} from '@appium/support';
import {errors} from 'appium/driver.js';

import type {AndroidDriverConstraints} from '../constraints.js';
import type {AndroidDriver} from '../driver.js';

declare module '../driver.js' {
  interface AndroidDriver<C extends AndroidDriverConstraints> {
    mobileInjectEmulatorCameraImage(
      ...args: Parameters<typeof mobileInjectEmulatorCameraImage>
    ): ReturnType<typeof mobileInjectEmulatorCameraImage>;
  }
}

const EMULATOR_RESOURCES_ROOT = ['emulator', 'resources'];
const CONFIG_NAME = 'Toren1BD.posters';
const DEFAULT_CONFIG_PAYLOAD_PREFIX = `poster wall
size 2 2
position -0.807 0.320 5.316
rotation 0 -150 0
default poster.png

poster table`;
const PNG_MAGIC = '89504e47';
const PNG_MAGIC_LENGTH = 4;

/**
 * Updates the emulator configuration to show the
 * image using the given properties when one opens the Camera app.
 *
 * @param sdkRoot ADB SDK root folder path
 * @returns Promise that resolves to `true` if emulator services restart is needed
 * to load the updated config or `false` if the current config is already up to date
 * or does not need to be updated
 */
export async function prepareEmulatorForImageInjection(this: AndroidDriver, sdkRoot: string): Promise<boolean> {
  const {injectedImageProperties: props} = this.opts;
  if (!props) {
    return false;
  }

  const size = `size ${toPosterValue(props, 'size', 'scaleX', 1)} ${toPosterValue(props, 'size', 'scaleY', 1)}`;
  const position =
    `position ${toPosterValue(props, 'position', 'x', 0)} ${toPosterValue(props, 'position', 'y', 0)} ` +
    `${toPosterValue(props, 'position', 'z', -1.5)}`;
  const rotation =
    `rotation ${toPosterValue(props, 'rotation', 'x', 0)} ${toPosterValue(props, 'rotation', 'y', 0)} ` +
    `${toPosterValue(props, 'rotation', 'z', 0)}`;
  const payload = `${DEFAULT_CONFIG_PAYLOAD_PREFIX}\n${size}\n${position}\n${rotation}\n`;
  const configPath = path.resolve(sdkRoot, ...EMULATOR_RESOURCES_ROOT, CONFIG_NAME);
  // Only the exact payload counts as up to date. A partial match could hide a different value,
  // e.g. 'rotation 0 0 0' is a prefix of 'rotation 0 0 0.5'.
  if ((await fs.exists(configPath)) && (await fs.readFile(configPath, 'utf8')) === payload) {
    this.log.info(`The image injection config at '${configPath}' is already up to date. Doing nothing`);
    return false;
  }
  await fs.writeFile(configPath, payload, 'utf-8');
  this.log.info(
    `The image injection config at '${configPath}' has been successfully updated with ` +
      `${size}, ${position}, ${rotation}. ` +
      `Expecting further emulator restart to reload the changed config.`,
  );
  return true;
}

/**
 * Updates the emulator configuration to show the given
 * image on the foreground when one opens the Camera app.
 * It is expected that the rear camera of the emulator is
 * configured to show VirtualScene for this feature to work.
 * It is expected that the Virtual Scene posters config is
 * already prepared and loaded either manually or using the
 * `injectedImageProperties` capability.
 *
 * @param payload Base64-encoded payload of a .png image to be injected
 * @returns Promise that resolves when the image is injected.
 * @throws {Error} If called on a non-emulator device.
 * @throws {errors.InvalidArgumentError} If the payload is not a valid base64-encoded PNG.
 */
export async function mobileInjectEmulatorCameraImage(this: AndroidDriver, payload: string): Promise<void> {
  if (!this.isEmulator()) {
    throw new Error('The image injection feature is only available on emulators');
  }

  if (typeof payload !== 'string' || payload.length <= PNG_MAGIC_LENGTH) {
    throw new errors.InvalidArgumentError(
      `You must provide a valid base64-encoded .PNG data as the 'payload' argument`,
    );
  }
  const pngBuffer = Buffer.from(payload, 'base64');
  const magic = pngBuffer.toString('hex', 0, PNG_MAGIC_LENGTH);
  if (magic !== PNG_MAGIC) {
    throw new errors.InvalidArgumentError('The provided image payload must contain a valid base64-encoded .PNG data');
  }

  const tmpImagePath = await tempDir.path({
    // this is needed to avoid creation of multiple temp files for the same image payload
    prefix: calculateImageHash(pngBuffer),
    suffix: '.png',
  });
  await fs.writeFile(tmpImagePath, pngBuffer);
  await this.adb.execEmuConsoleCommand(`virtualscene-image table ${tmpImagePath}`);
  this.log.info(`The provided image has been successully injected to the ${this.adb.curDeviceId} emulator`);
}

// #region Internal helpers

/**
 * The emulator ignores the whole posters file if any value in it is not a number,
 * so invalid values are rejected before anything is written.
 */
function toPosterValue(props: object, group: string, key: string, defaultValue: number): number {
  const value: unknown = (props as Record<string, Record<string, unknown> | undefined>)[group]?.[key];
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new errors.InvalidArgumentError(
      `The 'injectedImageProperties.${group}.${key}' value must be a finite number. ` +
        `${typeof value === 'number' ? value : JSON.stringify(value)} has been provided instead`,
    );
  }
  return value;
}

function calculateImageHash(buffer: Buffer): string {
  const hasher = crypto.createHash('sha1');
  hasher.update(buffer);
  return hasher.digest('hex');
}

// #endregion
