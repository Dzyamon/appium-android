// Usage: node check.mjs <before|after> <server log>
import {execFileSync} from 'node:child_process';
import {readFileSync, appendFileSync} from 'node:fs';

const [state, serverLog] = process.argv.slice(2);
const URL = 'http://127.0.0.1:4723';
const PIN = '1234';

async function request(method, path, body) {
  const res = await fetch(URL + path, {
    method,
    headers: {'content-type': 'application/json'},
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  const {value} = await res.json();
  if (!res.ok) {
    throw new Error(`${value.error}: ${value.message}`);
  }
  return value;
}

const adb = (...args) => execFileSync('adb', ['shell', ...args], {encoding: 'utf8'}).trim();
const UI = 'keypad';
const ADB = 'locksettings';

const CASES = [
  {
    name: 'key and type given, strategy from the capability',
    caps: {unlockStrategy: 'uiautomator'},
    args: {key: PIN, type: 'pin'},
    expected: UI,
  },
  {
    name: 'strategy given, key and type from the capabilities',
    caps: {unlockKey: PIN, unlockType: 'pin'},
    args: {strategy: 'uiautomator'},
    expected: UI,
  },
  {
    name: 'only the key given, type and strategy from the capabilities',
    caps: {unlockKey: '9999', unlockType: 'pin', unlockStrategy: 'uiautomator'},
    args: {key: PIN},
    expected: UI,
  },
  {
    name: 'no arguments, everything from the capabilities',
    caps: {unlockKey: PIN, unlockType: 'pin', unlockStrategy: 'uiautomator'},
    args: {},
    expected: UI,
  },
  {
    name: 'given strategy wins over the capability',
    caps: {unlockStrategy: 'uiautomator'},
    args: {key: PIN, type: 'pin', strategy: 'locksettings'},
    expected: ADB,
  },
  {
    name: 'unknown strategy',
    caps: {unlockKey: PIN, unlockType: 'pin'},
    args: {strategy: 'locksetting'},
    expected: 'rejected, still locked',
  },
];

async function run({caps, args}) {
  const alwaysMatch = {platformName: 'Android', 'appium:automationName': 'UiAutomator2', 'appium:skipUnlock': true};
  for (const [name, value] of Object.entries(caps)) {
    alwaysMatch[`appium:${name}`] = value;
  }
  const {sessionId} = await request('POST', '/session', {capabilities: {alwaysMatch, firstMatch: [{}]}});
  const execute = (script, arg = {}) =>
    request('POST', `/session/${sessionId}/execute/sync`, {script, args: [arg]});
  try {
    await execute('mobile: lock');
    if (!(await execute('mobile: isLocked'))) {
      return 'NOT LOCKED BEFORE THE TEST';
    }
    const offset = readFileSync(serverLog, 'utf8').length;
    let error;
    try {
      await execute('mobile: unlock', args);
    } catch (e) {
      error = e;
      console.log(`  error: ${e.message.split('\n')[0]}`);
    }
    const log = readFileSync(serverLog, 'utf8').slice(offset);
    const used = [
      /Unlocking the device via ADB using/.test(log) && ADB,
      /Trying to unlock device using pin/.test(log) && UI,
    ].filter(Boolean);
    const locked = await execute('mobile: isLocked');
    if (error) {
      return `${used.length ? `failed with ${used}` : 'rejected'}, ${locked ? 'still locked' : 'unlocked'}`;
    }
    return locked ? `STILL LOCKED after ${used}` : used.join('+') || 'unlocked without a credential';
  } finally {
    await request('DELETE', `/session/${sessionId}`);
    // the PIN has to survive every scenario
    console.log(`  PIN check: ${adb('locksettings', 'verify', '--old', PIN)}`);
  }
}

console.log(`=== ${state}, API ${adb('getprop', 'ro.build.version.sdk')}`);
const rows = [];
let failed = 0;
for (const testCase of CASES) {
  console.log(testCase.name);
  let actual;
  try {
    actual = await run(testCase);
  } catch (e) {
    actual = `ERROR ${e.message.split('\n')[0]}`;
  }
  const ok = actual === testCase.expected;
  failed += ok ? 0 : 1;
  rows.push(`| ${testCase.name} | ${testCase.expected} | ${actual} | ${ok ? 'yes' : 'NO'} |`);
  console.log(`  RESULT expected=[${testCase.expected}] actual=[${actual}] ${ok ? 'ok' : 'DIFFERENT'}`);
}
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### ${state}\n\n| Case | Expected | Actual | Same |\n|--|--|--|--|\n${rows.join('\n')}\n\n`,
  );
}
// "before" is expected to differ, so only "after" decides
process.exitCode = state === 'after' && failed ? 1 : 0;
