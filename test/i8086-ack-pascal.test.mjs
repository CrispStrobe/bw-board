// This is the retained, real ACK output, not a newly assembled approximation.
// The fixture README names compiler/source/archive identities and the original
// exit-103 failure. Tests never fetch or require a host cross-compiler.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {I8086Machine} from '../src/i8086-machine.js';
import {createDos8086, DOSBOX8086_XT} from '../src/i8086-dos.js';

test('the original ACK Pascal DOS fixture prints its result and closes OUTPUT cleanly', () => {
    const fixture = new URL('./fixtures/ack-pascal-dos/', import.meta.url);
    const bytes = Buffer.from(readFileSync(new URL('pascal.com.b64', fixture), 'utf8'), 'base64');
    const digest = value => createHash('sha256').update(value).digest('hex');
    assert.equal(bytes.length, 3858);
    assert.equal(digest(bytes), '3e695ac41792bc0d34f32312e537788a4161667dff6696ff85efb9ff8412c4b4');
    assert.equal(digest(readFileSync(new URL('smoke.p', fixture))),
        '278ffdce7bc33df4cfb7cf1e09191d1a90121639515611fa91beb42fc33caaf2');
    const machine = new I8086Machine({...DOSBOX8086_XT, variant: '8086'});
    const dos = createDos8086(machine).install().loadCom(bytes);
    const result = dos.run(100_000);
    assert.equal(result.terminated, true);
    assert.equal(result.exhausted, false);
    assert.equal(result.exitCode, 0);
    const report = dos.report();
    assert.equal(report.stdout, 'ACK smoke ok\r\n');
    assert.equal(report.stdoutTruncated, false);
    assert.deepEqual(report.unsupported, []);
});
