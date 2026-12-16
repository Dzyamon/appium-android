import path from 'node:path';

import {fs, tempDir, zip} from '@appium/support';
import {create, fromBinary, fromJsonString} from '@bufbuild/protobuf';

import {InvalidApksError} from './errors.js';
import type {BuildApksResult} from './proto/commands_pb.js';
import {BuildApksResultSchema, BuildSdkApksResultSchema} from './proto/commands_pb.js';

const TOC_PB = 'toc.pb';
const TOC_JSON = 'toc.json';
const TOC_ENTRIES = [TOC_PB, TOC_JSON];

/**
 * Extracts only the given entries of a .apks archive, keeping their relative paths.
 *
 * @throws {InvalidApksError} If any of the entries is missing
 */
export async function extractApksEntries(apksPath: string, entries: Iterable<string>, dstDir: string): Promise<void> {
  const wanted = new Set(entries);
  const remaining = new Set(wanted);
  if (!wanted.size) {
    return;
  }
  await zip.readEntries(apksPath, async ({entry, extractEntryTo}) => {
    if (!wanted.has(entry.fileName)) {
      return;
    }
    await extractEntryTo(dstDir);
    remaining.delete(entry.fileName);
    return remaining.size > 0;
  });
  if (remaining.size) {
    throw new InvalidApksError(
      `${[...remaining].join(', ')} cannot be found in '${apksPath}'. Is it a valid .apks archive?`,
    );
  }
}

/**
 * Checks whether a .apks archive has the given entry, without extracting anything.
 *
 * @param entryName - The entry path inside the archive, with `/` as the separator
 */
export async function hasApksEntry(apksPath: string, entryName: string): Promise<boolean> {
  let found = false;
  await zip.readEntries(apksPath, ({entry}) => {
    found = entry.fileName === entryName;
    return !found;
  });
  return found;
}

/**
 * Reads and parses the table of contents (`toc.pb` or `toc.json`) of an .apks archive
 * or of an unpacked .apks directory, as bundletool does.
 *
 * @throws {InvalidApksError} If the table of contents is missing, ambiguous or malformed
 */
export async function readToc(apksPath: string): Promise<BuildApksResult> {
  return (await isDirectory(apksPath)) ? await readTocFromDir(apksPath) : await readTocFromArchive(apksPath);
}

/** Whether the path points to an unpacked .apks directory. */
export async function isDirectory(apksPath: string): Promise<boolean> {
  try {
    return (await fs.stat(apksPath)).isDirectory();
  } catch {
    return false;
  }
}

async function readTocFromDir(dir: string): Promise<BuildApksResult> {
  const [hasPb, hasJson] = await Promise.all(TOC_ENTRIES.map((name) => fs.exists(path.join(dir, name))));
  const entry = pickTocEntry(dir, hasPb, hasJson);
  return parseToc(dir, entry, await fs.readFile(path.join(dir, entry)));
}

async function readTocFromArchive(apksPath: string): Promise<BuildApksResult> {
  const tmpRoot = await tempDir.openDir();
  try {
    const found = new Set<string>();
    await zip.readEntries(apksPath, async ({entry, extractEntryTo}) => {
      if (TOC_ENTRIES.includes(entry.fileName)) {
        await extractEntryTo(tmpRoot);
        found.add(entry.fileName);
      }
      return found.size < TOC_ENTRIES.length;
    });
    const entry = pickTocEntry(apksPath, found.has(TOC_PB), found.has(TOC_JSON));
    return parseToc(apksPath, entry, await fs.readFile(path.join(tmpRoot, entry)));
  } finally {
    await fs.rimraf(tmpRoot);
  }
}

function pickTocEntry(apksPath: string, hasPb: boolean, hasJson: boolean): string {
  if (hasPb && hasJson) {
    throw new InvalidApksError(`'${apksPath}' cannot have both ${TOC_PB} and ${TOC_JSON} at the same time.`);
  }
  if (!hasPb && !hasJson) {
    throw new InvalidApksError(`${TOC_PB} cannot be found in '${apksPath}'. Is it a valid .apks archive?`);
  }
  return hasPb ? TOC_PB : TOC_JSON;
}

function parseToc(apksPath: string, entry: string, content: Uint8Array): BuildApksResult {
  try {
    return entry === TOC_JSON
      ? fromJsonString(BuildApksResultSchema, Buffer.from(content).toString('utf8'), {ignoreUnknownFields: true})
      : parseBinaryToc(content);
  } catch (e) {
    throw new InvalidApksError(`Cannot parse ${entry} of '${apksPath}': ${(e as Error).message}`, {cause: e});
  }
}

/** Like bundletool, retries with the SDK schema (`build-sdk-apks` output) if the app one fails to parse. */
function parseBinaryToc(content: Uint8Array): BuildApksResult {
  try {
    return fromBinary(BuildApksResultSchema, content);
  } catch (appError) {
    let sdk;
    try {
      sdk = fromBinary(BuildSdkApksResultSchema, content);
    } catch {
      throw appError;
    }
    // Only the fields shared with the app result are needed for the selection
    return create(BuildApksResultSchema, {
      packageName: sdk.packageName,
      variant: sdk.variant,
      bundletool: sdk.bundletool,
    });
  }
}
