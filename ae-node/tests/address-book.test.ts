// Which addresses a node knows, which it dials next, and what it remembers
// across a restart (network/address-book.ts). Over real connections:
// peer-mesh.e2e.ts.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { AddressBook, isLoopback, isUsefulAt, listensOnThisMachineOnly } from '../src/network/address-book.js';
import { DEFAULT_CONFIG } from '../src/node/config.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempFile(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-book-'));
  dirs.push(d);
  return join(d, 'ae-node.db.known-peers');
}

const RETRY = 30_000;
function book(start = 1_800_000_000_000) {
  const clock = { now: start };
  return { clock, book: new AddressBook(RETRY, () => clock.now, (key) => key.startsWith('validator')) };
}
const hosts = (list: Array<{ host: string }>) => list.map((a) => a.host);

describe('AddressBook', () => {
  it('dials seeds first, then validators, then what worked, then what peers claim, then hearsay', () => {
    const { book: b } = book();
    b.heard('10.0.0.5', 9000, 'k');
    b.claimed('10.0.0.4', 9000, 'key-4');
    b.answered('10.0.0.3', 9000, 'key-3');
    b.claimed('10.0.0.2', 9000, 'validator-2');
    b.addSeed('10.0.0.1', 9000);
    assert.deepEqual(hosts(b.next(10, [])), ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5']);
    assert.deepEqual(hosts(b.next(2, [])), ['10.0.0.1', '10.0.0.2']);
  });

  it('dials the seeds also when there are enough peers, as long as there is room', () => {
    const { book: b } = book();
    b.addSeed('10.0.0.1', 9000);
    b.addSeed('10.0.0.2', 9000);
    b.answered('10.0.0.3', 9000, 'key-3');
    assert.deepEqual(hosts(b.next(0, [])).sort(), ['10.0.0.1', '10.0.0.2']);
    assert.equal(b.next(-5, [], [], 1).length, 1);
    assert.deepEqual(b.next(5, [], [], 0), []);
  });

  it('dials one node once, also when it is known at two addresses', () => {
    const { book: b } = book();
    b.answered('node-a.example', 9000, 'key-a');
    b.claimed('10.0.0.1', 9000, 'key-a');
    assert.equal(b.next(10, []).length, 1);
    assert.deepEqual(b.next(10, [], [{ host: '10.0.0.1', port: 9000 }]), [], 'being dialed at the other one');
  });

  it('two machines behind one router: who answers there counts, not who says it does', () => {
    const { book: b } = book();
    b.addSeed('198.51.100.7', 9000);
    b.answered('198.51.100.7', 9000, 'key-a');
    b.claimed('198.51.100.7', 9000, 'key-b');
    assert.equal(b.next(10, [{ publicKey: 'key-b' }]).length, 1);
    assert.equal(b.next(10, [{ publicKey: 'key-a' }]).length, 0);
  });

  it('leaves out nodes that are connected, also when that is at another address', () => {
    const { book: b } = book();
    b.answered('node-a.example', 9000, 'key-a');
    b.claimed('10.0.0.2', 9000, 'key-b');
    b.claimed('10.0.0.3', 9000, 'key-c');
    assert.deepEqual(hosts(b.next(10, [{ publicKey: 'key-a' }, { publicKey: 'key-b' }])), ['10.0.0.3']);
  });

  it('two nodes on one machine are two addresses', () => {
    const { book: b } = book();
    b.claimed('10.0.0.2', 9000, 'key-a');
    b.claimed('10.0.0.2', 9001, 'key-b');
    assert.deepEqual(b.next(10, [{ publicKey: 'key-a' }]), [{ host: '10.0.0.2', port: 9001 }]);
  });

  it('keeps asking for a machine it knows at a steady pace, and gives up on hearsay', () => {
    const { book: b, clock } = book();
    b.answered('10.0.0.1', 9000, 'key-1');
    b.heard('10.0.0.9', 9000, 'k');
    const tries = { known: 0, heard: 0 };
    for (let i = 0; i < 24 * 120; i++) {
      // The peer goes on naming it, in every list it sends.
      if (i < 120) b.heard('10.0.0.9', 9000, 'k');
      for (const a of b.next(10, [])) {
        tries[a.host === '10.0.0.1' ? 'known' : 'heard']++;
        b.dialing(a.host, a.port);
        b.failed(a.host, a.port);
      }
      clock.now += RETRY;
    }
    assert.equal(tries.known, 24 * 120, 'every 30 s, all day');
    assert.equal(tries.heard, AddressBook.MAX_HEARD_FAILURES);
    assert.deepEqual(hosts(b.list()), ['10.0.0.1']);
  });

  it('waits after a node said it is full, and tries a lost connection again soon', () => {
    const { book: b, clock } = book();
    b.answered('10.0.0.1', 9000, 'key-1');
    b.full('10.0.0.1', 9000);
    clock.now += RETRY;
    assert.deepEqual(b.next(1, []), []);
    b.retryIn('10.0.0.1', 9000, 2000);
    clock.now += 2000;
    assert.equal(b.next(1, []).length, 1);
  });

  it('does not dial itself, until another machine has the address', () => {
    const { book: b, clock } = book();
    b.addSeed('10.0.0.1', 9000);
    b.isSelf('10.0.0.1', 9000);
    b.heard('10.0.0.1', 9000, 'k');
    assert.deepEqual(b.list(), []);
    b.claimed('::ffff:10.0.0.1', 9000, 'key-1');
    assert.deepEqual(hosts(b.list()), ['10.0.0.1']);
    b.isSelf('10.0.0.1', 9000);
    clock.now += AddressBook.AVOID_MS;
    b.heard('10.0.0.1', 9000, 'k');
    assert.deepEqual(hosts(b.list()), ['10.0.0.1'], 'a few hours later');
  });

  it('a clock that is put back does not keep it waiting', () => {
    const { book: b, clock } = book();
    b.addSeed('10.0.0.1', 9000);
    b.dialing('10.0.0.1', 9000);
    b.failed('10.0.0.1', 9000);
    b.isSelf('10.0.0.2', 9000);
    assert.deepEqual(b.next(1, []), []);
    clock.now -= 5 * 3_600_000;
    assert.equal(b.next(1, []).length, 1);
    b.heard('10.0.0.2', 9000, 'k');
    assert.equal(b.list().length, 2);
  });

  it('one peer cannot fill the book, and hearsay never pushes out a known node', () => {
    const { book: b } = book();
    for (let i = 0; i < 1000; i++) b.heard(`10.1.${i >> 8}.${i & 255}`, 9000, 'faulty');
    assert.equal(b.list().length, AddressBook.MAX_HEARD_PER_PEER);
    for (let i = 0; i < AddressBook.MAX_ADDRESSES + 50; i++) b.claimed(`10.2.${i >> 8}.${i & 255}`, 9000, `key-${i}`);
    b.addSeed('10.9.9.9', 9000);
    assert.equal(b.list().length, AddressBook.MAX_ADDRESSES);
    assert.ok(!hosts(b.list()).some((h) => h.startsWith('10.1.')), 'hearsay makes room first');
    b.heard('10.3.0.1', 9000, 'another');
    assert.ok(!hosts(b.list()).includes('10.3.0.1'));
  });

  it('one machine cannot fill the book or the file, nor push a validator out', () => {
    const { book: b, clock } = book();
    b.answered('203.0.113.10', 9000, 'validator-1');
    for (let i = 0; i < 10; i++) b.failed('203.0.113.10', 9000); // down for now
    clock.now += 60_000;
    for (let i = 0; i < 200; i++) b.claimed('198.51.100.66', 1000 + i, `key-${i}`);
    assert.equal(b.list().length, AddressBook.MAX_PER_HOST + 1);
    for (let i = 0; i < AddressBook.MAX_ADDRESSES + 50; i++) b.answered(`n${i}.example`, 9000, `other-${i}`);
    assert.equal(b.list().length, AddressBook.MAX_ADDRESSES);
    assert.ok(hosts(b.list()).includes('203.0.113.10'));
    const path = tempFile();
    b.save(path, 'g');
    const again = book(clock.now).book;
    assert.equal(again.load(path, 'g'), AddressBook.MAX_REMEMBERED);
    assert.deepEqual(hosts(again.next(1, [])), ['203.0.113.10'], 'older than all the others, and still first');
  });

  it('a made-up port at a host does not keep out the node that is there', () => {
    const { book: b } = book();
    for (let i = 0; i < 32; i++) b.heard('10.0.0.1', 1 + i, 'faulty');
    b.claimed('10.0.0.1', 9000, 'key-1');
    assert.ok(b.list().some((a) => a.port === 9000));
  });

  it('takes nothing but a plain host from a peer', () => {
    const { book: b } = book();
    for (const h of ['evil.example/path', 'user@host', 'a b', '', '[::1', 'x#y', 'h?q=1']) b.heard(h, 9000, 'k');
    assert.deepEqual(b.list(), []);
    b.heard('fd00::1', 9000, 'k');
    b.heard('node-1.example', 9000, 'k');
    assert.equal(b.list().length, 2);
  });

  it('remembers the nodes it knows, not what it heard, for the same chain only', () => {
    const path = tempFile();
    const { book: b, clock } = book();
    b.answered('10.0.0.1', 9000, 'key-1');
    b.claimed('10.0.0.2', 9000, 'key-2');
    b.heard('10.0.0.3', 9000, 'k');
    b.addSeed('10.0.0.4', 9000);
    b.save(path, 'genesis-1');

    const again = book(clock.now + 1000).book;
    assert.equal(again.load(path, 'genesis-1'), 2);
    assert.deepEqual(hosts(again.next(10, [])).sort(), ['10.0.0.1', '10.0.0.2']);
    assert.deepEqual(again.next(10, [{ publicKey: 'key-1' }]), [{ host: '10.0.0.2', port: 9000 }]);

    assert.equal(book().book.load(path, 'genesis-2'), 0, 'another chain');
    assert.equal(book(clock.now + AddressBook.FORGET_AFTER_MS + 1).book.load(path, 'genesis-1'), 0, 'too long ago');
  });

  it('a missing or damaged file is an empty book, not an error', () => {
    const path = tempFile();
    assert.equal(book().book.load(path, 'g'), 0);
    for (const text of ['', '{"network":"g","peers":', 'null', '{"network":"g","peers":7}', '{"network":"g","peers":[null,{"host":1}]}']) {
      writeFileSync(path, text);
      assert.equal(book().book.load(path, 'g'), 0, text);
    }
  });
});

describe('isLoopback', () => {
  it('knows this machine by its names', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', '::1', 'localhost', '::ffff:127.0.0.1']) assert.equal(isLoopback(h), true, h);
    for (const h of ['10.0.0.1', '1270.example', 'example.org', '::2', '192.168.1.1']) assert.equal(isLoopback(h), false, h);
  });

  it('also when they are written in an unusual way', () => {
    const odd = ['2130706433', '0x7f.1', '0177.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:0:0:1', '0.0.0.0', '::', 'localhost.', 'LOCALHOST', '[::1]', 'a.localhost'];
    for (const h of odd) assert.equal(isLoopback(h), true, h);
  });
});

describe('listensOnThisMachineOnly', () => {
  it('is false for the default setting, and for every way to write "all addresses"', () => {
    for (const h of [DEFAULT_CONFIG.p2pHost, undefined, '', '0.0.0.0', '0', '::', '[::]', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '192.168.1.5']) {
      assert.equal(listensOnThisMachineOnly(h), false, String(h));
    }
  });

  it('is true for an address only this machine can dial', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', '::1', 'localhost']) assert.equal(listensOnThisMachineOnly(h), true, h);
  });
});

describe('isUsefulAt', () => {
  it("an address on somebody's own network is of no use elsewhere", () => {
    for (const h of ['192.168.1.5', '10.1.2.3', '172.20.0.1', '169.254.1.1', '100.101.1.1', 'fd00::1', 'fe80::1']) {
      assert.equal(isUsefulAt('203.0.113.1', h), false, h);
      assert.equal(isUsefulAt('192.168.1.9', h), true, h);
    }
    for (const h of ['203.0.113.5', '172.32.0.1', '100.63.0.1', '2001:db8::1', 'node.example']) assert.equal(isUsefulAt('203.0.113.1', h), true, h);
    assert.equal(isUsefulAt('192.168.1.9', '127.0.0.1'), false);
    assert.equal(isUsefulAt('127.0.0.1', '127.0.0.1'), true);
  });
});
