import {errors} from 'appium/driver.js';
import {sleep} from 'asyncbox';

import type {AndroidDriverConstraints} from '../../constraints.js';
import type {AndroidDriver, AndroidDriverCaps} from '../../driver.js';
import type {UnlockType} from '../types.js';
import {
  validateUnlockCapabilities,
  FINGERPRINT_UNLOCK,
  fastUnlock,
  PIN_UNLOCK,
  pinUnlock,
  PIN_UNLOCK_KEY_EVENT,
  pinUnlockWithKeyEvent,
  PASSWORD_UNLOCK,
  passwordUnlock,
  PATTERN_UNLOCK,
  patternUnlock,
  fingerprintUnlock,
  LOCKSETTINGS_STRATEGY,
  UNLOCK_STRATEGIES,
  toCredentialType,
  verifyUnlock,
} from './helpers.js';

declare module '../../driver.js' {
  interface AndroidDriver<C extends AndroidDriverConstraints> {
    lock(...args: Parameters<typeof lock>): ReturnType<typeof lock>;
    unlock(...args: Parameters<typeof unlock>): ReturnType<typeof unlock>;
    mobileUnlock(...args: Parameters<typeof mobileUnlock>): ReturnType<typeof mobileUnlock>;
    isLocked(...args: Parameters<typeof isLocked>): ReturnType<typeof isLocked>;
  }
}

/**
 * Locks the device and optionally unlocks it after a specified number of seconds.
 *
 * @param seconds - Optional number of seconds to wait before unlocking. If not provided or invalid, the device remains locked.
 */
export async function lock(this: AndroidDriver, seconds?: number): Promise<void> {
  await this.adb.lock();
  if (Number.isNaN(seconds ?? NaN)) {
    return;
  }

  const floatSeconds = parseFloat(String(seconds));
  if (floatSeconds <= 0) {
    return;
  }
  await sleep(1000 * floatSeconds);
  await this.unlock();
}

/**
 * Checks if the device screen is currently locked.
 *
 * @returns True if the screen is locked, false otherwise
 */
export async function isLocked(this: AndroidDriver): Promise<boolean> {
  return await this.adb.isScreenLocked();
}

/**
 * Unlocks the device using the unlock options from session capabilities.
 */
export async function unlock(this: AndroidDriver): Promise<void> {
  await unlockWithOptions.bind(this)();
}

/**
 * Unlocks the device with the specified options.
 * An option that is not provided or is empty is taken from the corresponding session capability.
 * The key is only taken from there if the unlock type is the same as in the capabilities.
 *
 * @param key - The unlock key. The value of this key depends on the actual unlock type and
 *              could be a pin/password/pattern value or a biometric finger id.
 * @param type - The unlock type.
 * @param strategy - Setting it to 'uiautomator' will enforce the driver to avoid using special
 *                  ADB shortcuts in order to speed up the unlock procedure. 'locksettings' by default.
 * @param timeoutMs - The maximum time in milliseconds to wait until the screen gets unlocked. 2000ms by default.
 * @throws {errors.InvalidArgumentError} If the strategy is not known.
 */
export async function mobileUnlock(
  this: AndroidDriver,
  key?: string,
  type?: UnlockType,
  strategy?: string,
  timeoutMs?: number,
): Promise<void> {
  if (strategy && !UNLOCK_STRATEGIES.includes(String(strategy).toLowerCase())) {
    throw new errors.InvalidArgumentError(
      `Unknown unlock strategy '${strategy}'. Supported values: ${UNLOCK_STRATEGIES.join(', ')}`,
    );
  }
  // A key of another type may still pass the validation, and then `locksettings` would change the lock type of the device
  const defaultKey = !type || type === this.opts.unlockType ? this.opts.unlockKey : undefined;
  await unlockWithOptions.bind(this)({
    ...this.opts,
    unlockKey: key || defaultKey,
    unlockType: type || this.opts.unlockType,
    unlockStrategy: strategy || this.opts.unlockStrategy,
    unlockSuccessTimeout: timeoutMs ?? this.opts.unlockSuccessTimeout,
  } as AndroidDriverCaps);
}

// #region Internal Helpers

/**
 * Unlocks the device with the specified capabilities.
 *
 * @param caps - Optional capabilities to use for unlocking. If not provided, uses session capabilities.
 */
export async function unlockWithOptions(this: AndroidDriver, caps: AndroidDriverCaps | null = null): Promise<void> {
  if (!(await this.adb.isScreenLocked())) {
    this.log.info('Screen already unlocked, doing nothing');
    return;
  }

  const capabilities = caps ?? this.opts;
  this.log.debug('Screen is locked, trying to unlock');
  if (!capabilities.unlockType && !capabilities.unlockKey) {
    this.log.info(
      `Neither 'unlockType' nor 'unlockKey' capability is provided. ` +
        `Assuming the device is locked with a simple lock screen.`,
    );
    await this.adb.dismissKeyguard();
    try {
      await verifyUnlock.bind(this)(capabilities.unlockSuccessTimeout);
    } catch {
      this.log.warn(
        `The device is still locked after dismissing the keyguard. ` +
          `Provide 'unlockType' and 'unlockKey' if it has a secure lock screen.`,
      );
    }
    return;
  }

  const validated = validateUnlockCapabilities(capabilities);
  const {unlockType, unlockKey, unlockStrategy, unlockSuccessTimeout} = validated;
  if (!unlockType) {
    throw new Error('unlockType is required after validation');
  }
  if (
    unlockKey &&
    unlockType !== FINGERPRINT_UNLOCK &&
    (unlockStrategy == null || String(unlockStrategy)?.toLowerCase() === LOCKSETTINGS_STRATEGY) &&
    (await this.adb.isLockManagementSupported())
  ) {
    await fastUnlock.bind(this)({
      credential: unlockKey,
      credentialType: toCredentialType(unlockType as UnlockType),
    });
  } else {
    const unlockMethodMap: Record<string, (this: AndroidDriver, caps: AndroidDriverCaps) => Promise<void>> = {
      [PIN_UNLOCK]: pinUnlock,
      [PIN_UNLOCK_KEY_EVENT]: pinUnlockWithKeyEvent,
      [PASSWORD_UNLOCK]: passwordUnlock,
      [PATTERN_UNLOCK]: patternUnlock,
      [FINGERPRINT_UNLOCK]: fingerprintUnlock,
    };
    const unlockMethod = unlockMethodMap[unlockType];
    if (!unlockMethod) {
      throw new Error(`Unknown unlock type: ${unlockType}`);
    }
    await unlockMethod.bind(this)(capabilities);
  }
  await verifyUnlock.bind(this)(unlockSuccessTimeout);
}

// #endregion
