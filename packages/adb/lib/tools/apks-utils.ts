import path from 'node:path';

import {fs, tempDir, util} from '@appium/support';
import {AsyncLock} from 'asyncbox';
import {LRUCache} from 'lru-cache';
import {exec} from 'teen_process';

import type {ADB} from '../adb.js';
import {extractApksEntries, hasApksEntry, isDirectory, readToc} from '../apks/archive.js';
import {deviceSpecToJson, probeDeviceSpec} from '../apks/device-spec.js';
import type {DeviceSpec} from '../apks/proto/devices_pb.js';
import {selectApks} from '../apks/select.js';
import {log} from '../logger.js';
import {
  APK_INSTALL_TIMEOUT,
  buildInstallArgs,
  getJavaForOs,
  redactExecError,
  redactSecrets,
  unzipFile,
} from '../utils/index.js';
import type {InstallMultipleApksOptions, InstallApksOptions, StringRecord} from './types.js';

const BASE_APK = 'base-master.apk';
const LANGUAGE_APK = (lang: string) => `base-${lang}.apk`;
const APKS_CACHE = new LRUCache<string, string>({
  max: 10,
  dispose: (extractedFilesRoot) => fs.rimraf(extractedFilesRoot),
});
const APKS_CACHE_GUARD = new AsyncLock();
const BUNDLETOOL_TIMEOUT_MS = 4 * 60 * 1000;
const APKS_INSTALL_TIMEOUT = APK_INSTALL_TIMEOUT * 2;
// e.g. `Failure [INSTALL_FAILED_ABORTED]` or `Failure [INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade detected]`
const INSTALL_FAILURE_PATTERN = /\[INSTALL[A-Z_]*FAILED[A-Z_]*(?::[^\]]*)?\]/;

process.on('exit', () => {
  if (!APKS_CACHE.size) {
    return;
  }

  const paths = [...APKS_CACHE.values()];
  log.debug(`Performing cleanup of ${paths.length} cached .apks ` + util.pluralize('package', paths.length));
  for (const appPath of paths) {
    try {
      // Asynchronous calls are not supported in onExit handler
      fs.rimrafSync(appPath);
    } catch (e) {
      log.warn((e as Error).message);
    }
  }
});

/**
 * Executes bundletool utility with given arguments and returns the actual stdout
 *
 * @param args - the list of bundletool arguments
 * @param errorMsg - The customized error message string
 * @returns the actual command stdout
 * @throws {Error} If bundletool jar does not exist in PATH or there was an error while
 * executing it
 * @deprecated Nothing in appium-adb needs bundletool.jar anymore. Will be removed in the next major version.
 */
export async function execBundletool(this: ADB, args: string[], errorMsg: string): Promise<string> {
  await this.initBundletool();
  const binaries = this.binaries as StringRecord;
  args = ['-jar', binaries.bundletool, ...args];
  const env = {...process.env};
  if (this.adbPort) {
    env.ANDROID_ADB_SERVER_PORT = `${this.adbPort}`;
  }
  if (this.adbHost) {
    env.ANDROID_ADB_SERVER_HOST = this.adbHost;
  }
  log.debug(`Executing bundletool with arguments: ${JSON.stringify(redactSecrets(args))}`);
  const java = await getJavaForOs();
  let stdout: string;
  try {
    ({stdout} = await exec(java, args, {
      env,
      timeout: BUNDLETOOL_TIMEOUT_MS,
    }));
    log.debug(`Command stdout: ${util.truncateString(stdout, {length: 300})}`);
    return stdout;
  } catch (e) {
    const err = redactExecError(e, java, args) as Error & {stdout?: string; stderr?: string};
    if (err.stdout) {
      log.debug(`Command stdout: ${err.stdout}`);
    }
    if (err.stderr) {
      log.debug(`Command stderr: ${err.stderr}`);
    }
    throw new Error(`${errorMsg}. Original error: ${err.message}`, {cause: e});
  }
}

/**
 * Retrieves the spec of the device under test and stores it as a JSON file in the format
 * understood by `bundletool extract-apks --device-spec`.
 *
 * @param specLocation - The full path to the generated device spec location.
 * Missing parent folders are created. An existing file is never overwritten.
 * @returns The same `specLocation` value
 * @throws {Error} If it is not possible to retrieve the spec for the current device
 * or if the file already exists
 */
export async function getDeviceSpec(this: ADB, specLocation: string): Promise<string> {
  log.debug(`Getting the spec for the device '${this.curDeviceId}'`);
  let spec: DeviceSpec;
  try {
    spec = await probeDeviceSpec(this);
  } catch (e) {
    throw new Error(`Cannot retrieve the device spec. Original error: ${(e as Error).message}`, {cause: e});
  }
  await fs.mkdirp(path.dirname(specLocation));
  try {
    await fs.writeFile(specLocation, JSON.stringify(deviceSpecToJson(spec), null, 2), {encoding: 'utf8', flag: 'wx'});
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Cannot save the device spec: '${specLocation}' already exists`, {cause: e});
    }
    throw e;
  }
  return specLocation;
}

/**
 * Installs the given apks into the device under test
 *
 * @param apkPathsToInstall - The full paths to install apks
 * @param options - Installation options
 */
export async function installMultipleApks(
  this: ADB,
  apkPathsToInstall: string[],
  options: InstallMultipleApksOptions = {},
): Promise<string> {
  const installArgs = buildInstallArgs(await this.getApiLevel(), options);
  if (options.noIncremental && (await this.isIncrementalInstallSupported())) {
    installArgs.push('--no-incremental');
  }
  return await this.adbExec(['install-multiple', ...installArgs, ...apkPathsToInstall], {
    // @ts-ignore This validation works
    timeout: isNaN(Number(options.timeout)) ? undefined : options.timeout,
    timeoutCapName: options.timeoutCapName,
  });
}

/**
 * Installs the given .apks package into the device under test.
 * The matching splits are selected the same way `bundletool install-apks` does it,
 * but neither Java nor bundletool.jar is needed.
 *
 * @param apks - The full path to the .apks file or to an unpacked .apks directory
 * @param options - Installation options
 * @throws {Error} If the .apks bundle cannot be installed
 */
export async function installApks(this: ADB, apks: string, options: InstallApksOptions = {}): Promise<void> {
  const {timeout, timeoutCapName, ...installOptions} = options;

  const toc = await readToc(apks);
  const spec = await probeDeviceSpec(this);
  const selected = selectApks(toc, spec);
  if (!selected.length) {
    throw new Error(`No APKs from '${path.basename(apks)}' match the device ${this.curDeviceId}`);
  }
  log.debug(
    `Selected ${util.pluralize('APK', selected.length, true)} to install: ${selected.map((x) => x.path).join(', ')}`,
  );

  // An unpacked .apks directory is installed in place
  const inPlace = await isDirectory(apks);
  const tmpRoot = inPlace ? apks : await tempDir.openDir();
  try {
    if (!inPlace) {
      await extractApksEntries(
        apks,
        selected.map(({path}) => path),
        tmpRoot,
      );
    }
    const apkPaths = selected.map(({path: apkPath}) => path.resolve(tmpRoot, apkPath));
    if (inPlace) {
      await assertInsideDir(apks, apkPaths);
    }
    const installTimeout = timeout || APKS_INSTALL_TIMEOUT;
    try {
      const output = await this.installMultipleApks(apkPaths, {
        ...installOptions,
        timeout: installTimeout,
        timeoutCapName,
      });
      // Older adb versions may report failures with a zero exit code
      if (INSTALL_FAILURE_PATTERN.test(output)) {
        throw new Error(output);
      }
    } catch (e) {
      const message = (e as Error).message;
      if (message.includes('INSTALL_FAILED_ALREADY_EXISTS')) {
        log.debug(`'${path.basename(apks)}' is already installed. Continuing.`);
        return;
      }
      if (isTestPackageOnlyError(message)) {
        log.warn(`Set 'allowTestPackages' capability to true in order to allow test packages installation.`);
      }
      throw new Error(
        `Cannot install '${path.basename(apks)}' to the device ${this.curDeviceId}. Original error: ${(e as Error).message}`,
        {
          cause: e,
        },
      );
    }
  } finally {
    if (!inPlace) {
      await fs.rimraf(tmpRoot);
    }
  }
}

/**
 * Ensures the real path of each file (symlinks resolved) is inside the real root directory,
 * since the toc of an unpacked .apks directory controls the paths.
 *
 * @throws {Error} If a file is missing or resolves outside of the directory
 */
async function assertInsideDir(rootDir: string, filePaths: string[]): Promise<void> {
  const realRoot = await fs.realpath(rootDir);
  for (const filePath of filePaths) {
    let realFile: string;
    try {
      realFile = await fs.realpath(filePath);
    } catch (e) {
      throw new Error(`Cannot access '${filePath}' listed in '${rootDir}': ${(e as Error).message}`, {cause: e});
    }
    const rel = path.relative(realRoot, realFile);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`'${filePath}' resolves outside of the '${rootDir}' bundle directory`);
    }
  }
}

/**
 * Extracts and returns the full path to the master .apk file inside the bundle.
 *
 * @param apks - The full path to the .apks file
 * @returns The full path to the master bundle .apk
 * @throws {Error} If there was an error while extracting/finding the file
 */
export async function extractBaseApk(this: ADB, apks: string): Promise<string> {
  return await extractFromApks(apks, ['splits', BASE_APK]);
}

/**
 * Extracts and returns the full path to the .apk, which contains the corresponding
 * resources for the given language in the .apks bundle.
 *
 * @param apks - The full path to the .apks file
 * @param language - The language abbreviation. The default language is
 * going to be selected if it is not set.
 * @returns The full path to the corresponding language .apk or the master .apk
 * if language split is not enabled for the bundle.
 * @throws {Error} If there was an error while extracting/finding the file
 */
export async function extractLanguageApk(this: ADB, apks: string, language: string | null = null): Promise<string> {
  if (language) {
    try {
      return await extractFromApks(apks, ['splits', LANGUAGE_APK(language)]);
    } catch (e) {
      log.debug((e as Error).message);
      log.info(
        `Assuming that splitting by language is not enabled for the '${apks}' bundle ` +
          `and returning the main apk instead`,
      );
      return await this.extractBaseApk(apks);
    }
  }

  const defaultLanguages = ['en', 'en_us'];
  for (const lang of defaultLanguages) {
    try {
      return await extractFromApks(apks, ['splits', LANGUAGE_APK(lang)]);
    } catch {}
  }

  log.info(
    `Cannot find any split apk for the default languages ${JSON.stringify(defaultLanguages)}. ` +
      `Returning the main apk instead.`,
  );
  return await this.extractBaseApk(apks);
}

/**
 * Checks whether the install output reports that a test-only package must be installed with `-t`.
 *
 * @param output - The adb install output
 * @returns True if the install failed because the package is test-only
 */
export function isTestPackageOnlyError(output: string): boolean {
  return /\[INSTALL_FAILED_TEST_ONLY\]/.test(output);
}

/**
 * Extracts the particular apks package into a temporary folder,
 * finds and returns the full path to the file contained in this apk.
 * The resulting temporary path, where the .apks file has been extracted,
 * will be stored into the internal LRU cache for better performance.
 *
 * @param apks - The full path to the .apks file
 * @param dstPath - The relative path to the destination file,
 * which is going to be extracted, where each path component is an array item
 * @returns Full path to the extracted file
 * @throws {Error} If the requested item does not exist in the extracted archive or the provides
 * apks file is not a valid bundle
 */
async function extractFromApks(apks: string, dstPath: string | string[]): Promise<string> {
  const normalizedDstPath = Array.isArray(dstPath) ? dstPath : [dstPath];

  return await APKS_CACHE_GUARD.acquire(apks, async () => {
    // It might be that the original file has been replaced,
    // so we need to keep the hash sums instead of the actual file paths
    // as caching keys
    const apksHash = await fs.hash(apks);
    log.debug(`Calculated '${apks}' hash: ${apksHash}`);
    const notFoundError = () =>
      new Error(
        `${normalizedDstPath.join(path.sep)} cannot be found in '${apks}' bundle. ` +
          `Does the archive contain a valid application bundle?`,
      );

    const cachedRoot = APKS_CACHE.get(apksHash);
    if (cachedRoot) {
      const resultPath = path.resolve(cachedRoot, ...normalizedDstPath);
      if (await fs.exists(resultPath)) {
        return resultPath;
      }
      if (!(await hasApksEntry(apks, normalizedDstPath.join('/')))) {
        throw notFoundError();
      }
      // The archive has the file, so the cached copy has been damaged since it was unpacked
      APKS_CACHE.delete(apksHash);
    }

    const tmpRoot = await tempDir.openDir();
    log.debug(`Unpacking application bundle at '${apks}' to '${tmpRoot}'`);
    try {
      await unzipFile(apks, tmpRoot);
    } catch (e) {
      await fs.rimraf(tmpRoot);
      throw e;
    }
    // Cache the unpacked bundle even if the requested file is missing:
    // the caller may ask for another file of the same bundle next
    APKS_CACHE.set(apksHash, tmpRoot);
    const resultPath = path.resolve(tmpRoot, ...normalizedDstPath);
    if (!(await fs.exists(resultPath))) {
      throw notFoundError();
    }
    return resultPath;
  });
}
