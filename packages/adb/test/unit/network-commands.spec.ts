import assert from 'node:assert/strict';
import {describe, it, afterEach} from 'node:test';

import sinon from 'sinon';

import {ADB} from '../../lib/adb.js';

const HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';

describe('network commands', function () {
  afterEach(function () {
    sinon.restore();
  });

  describe('listPorts', function () {
    it('parses the port and the state of every row of the IPv4 table', async function () {
      const adb = new ADB();
      const shell = sinon
        .stub(adb, 'shell')
        .resolves(
          [
            HEADER,
            '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10132 0 49104 1 0000 21 4 20 10 -1',
            '   1: 1002000A:D036 24CE3AD8:01BB 08 00000000:00000000 00:00000000 00000000 10132 0 49105 1 0000 21 4 20 10 -1',
            '',
          ].join('\n'),
        );
      assert.deepStrictEqual(await adb.listPorts(), [
        {port: 8080, family: '4', state: 10},
        {port: 0xd036, family: '4', state: 8},
      ]);
      sinon.assert.calledOnceWithExactly(shell, ['cat', '/proc/net/tcp']);
    });

    it('reads the IPv6 table for the family 6', async function () {
      const adb = new ADB();
      const shell = sinon
        .stub(adb, 'shell')
        .resolves(
          [
            HEADER,
            '   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 0:0 00:0 0 0 0 0',
          ].join('\n'),
        );
      assert.deepStrictEqual(await adb.listPorts('6'), [{port: 8080, family: '6', state: 10}]);
      sinon.assert.calledOnceWithExactly(shell, ['cat', '/proc/net/tcp6']);
    });

    it('returns an empty list if there are no open ports', async function () {
      const adb = new ADB();
      sinon.stub(adb, 'shell').resolves(HEADER);
      assert.deepStrictEqual(await adb.listPorts(), []);
    });

    it('skips the rows without a parsable address', async function () {
      const adb = new ADB();
      sinon.stub(adb, 'shell').resolves([HEADER, '   0: garbage', ''].join('\n'));
      assert.deepStrictEqual(await adb.listPorts(), []);
    });

    it('fails if the header row has no known columns', async function () {
      const adb = new ADB();
      sinon.stub(adb, 'shell').resolves('cat: /proc/net/tcp: Permission denied');
      await assert.rejects(adb.listPorts(), /Cannot parse the header row of \/proc\/net\/tcp/);
    });
  });

  for (const [method, subcommand] of [
    ['getForwardList', 'forward'],
    ['getReverseList', 'reverse'],
  ] as const) {
    describe(method, function () {
      for (const [name, eol] of [
        ['LF', '\n'],
        ['CRLF', '\r\n'],
      ]) {
        it(`returns one entry per line of ${name}-terminated output`, async function () {
          const adb = new ADB();
          const adbExec = sinon
            .stub(adb, 'adbExec')
            .resolves(['emulator-5554 tcp:8200 tcp:6790', 'emulator-5554 tcp:8201 tcp:6791', ''].join(eol));
          assert.deepStrictEqual(await adb[method](), [
            'emulator-5554 tcp:8200 tcp:6790',
            'emulator-5554 tcp:8201 tcp:6791',
          ]);
          sinon.assert.calledOnceWithExactly(adbExec, [subcommand, '--list']);
        });
      }

      it('returns an empty list if nothing is forwarded', async function () {
        const adb = new ADB();
        sinon.stub(adb, 'adbExec').resolves('');
        assert.deepStrictEqual(await adb[method](), []);
      });
    });
  }
});
