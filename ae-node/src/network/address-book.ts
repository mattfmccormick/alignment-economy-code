// Every address this node could dial, and which to try next.
//
// Addresses come from four places, trusted in this order:
//   seed     the operator's config
//   worked   this node dialed it and a node of this network answered
//   claimed  a connected peer said in its handshake that it listens there
//            (at the address its connection comes from)
//   heard    a connected peer says another node listens there
// and, ahead of all but the seeds, the validators among them: a validator's key
// is on the chain, so a stranger cannot pass for one, while anyone can run any
// number of other nodes.
//
// Only the first three are remembered across a restart. Before that, a node
// knew its configured seeds and nothing else when it started: with everyone
// seeded to one machine, that machine going down cut the others off from each
// other, and restarting one of them made it worse.
//
// What a peer says about others is a hint, so it is bounded (a few dozen per
// peer), tried last, and dropped after a few failures. A peer passes on only
// nodes it is connected to itself (PeerManager.getPeerList), so a made-up
// address goes no further than the nodes it was told to.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { logger } from '../node/logger.js';

export interface Address {
  host: string;
  port: number;
}

interface Entry extends Address {
  seed: boolean;
  /** When a node of this network last answered a dial here (ms), or 0. */
  workedAt: number;
  /** When a connected peer last said it listens here (ms), or 0. */
  claimedAt: number;
  /** Key of the node that answered or claimed it. */
  publicKey: string | null;
  /** Dials in a row nobody answered. */
  failures: number;
  /** Not before this time (ms). */
  nextTry: number;
  /** Key of the peer that told us, for an address only heard. */
  from: string | null;
}

/**
 * Strip the IPv4-mapped IPv6 prefix Node reports for IPv4 sockets.
 *
 * A dual-stack listener hands back `::ffff:127.0.0.1` rather than `127.0.0.1`.
 * Left as-is it is neither a usable IPv4 literal nor a legal URL host (IPv6
 * literals need brackets), so `ws://::ffff:127.0.0.1:9302` throws Invalid URL.
 * Unwrapping to the plain IPv4 form is both correct and what an operator
 * expects to see in a log line.
 */
export function normalizeHost(host: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (mapped) return mapped[1];
  return host;
}

/**
 * The one way this book writes a host, or null for what is neither an IP
 * address nor a plain host name: nothing else ends up in a URL. "0x7f.1",
 * "2130706433" and "::ffff:7f00:1" all dial 127.0.0.1, so a check on the host
 * as it was sent would miss them.
 */
export function plainHost(host: string): string | null {
  const h = normalizeHost(host).replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  const v6 = isIP(h) === 6;
  if (!v6 && !/^[a-z0-9_](?:[a-z0-9_.-]{0,252})$/i.test(h)) return null;
  let out: string;
  try {
    out = new URL(`ws://${v6 ? `[${h}]` : h}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(out);
  if (!mapped) return out;
  const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Can this address actually be dialed? Guards the port-0 case above all. */
export function isDialable(host: string, port: number): boolean {
  if (!host) return false;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  return true;
}

/** From where an address is of use: 0 this machine only, 1 the same private network, 2 anywhere. */
function reach(host: string): 0 | 1 | 2 {
  const h = (plainHost(host) ?? host).toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::' || /^(127|0)\./.test(h)) return 0;
  const isPrivate =
    isIP(h) === 4
      ? /^(10|192\.168|169\.254|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(h)
      : isIP(h) === 6 && /^f([cd]|e[89ab])/.test(h);
  return isPrivate ? 1 : 2;
}

/** An address that means "this machine", whoever reads it. */
export function isLoopback(host: string): boolean {
  return reach(host) === 0;
}

/**
 * Does a node listening on `host` (its p2pHost setting) take connections from
 * this machine only? 0.0.0.0 and :: mean "this machine" to whoever dials them,
 * but listening there is listening on every address the machine has.
 */
export function listensOnThisMachineOnly(host: string | undefined): boolean {
  if (!host) return false;
  const h = plainHost(host);
  return h !== '0.0.0.0' && h !== '::' && isLoopback(host);
}

/**
 * Is `address` of use between this node and one at `peerHost`? 127.0.0.1 from
 * another machine means that machine, and 192.168.1.5 from across the internet
 * is something in its own house, or something in ours that it would like us to
 * knock on.
 */
export function isUsefulAt(peerHost: string, address: string): boolean {
  return reach(address) >= reach(peerHost);
}

const addressKey = (host: string, port: number): string => `${plainHost(host) ?? host}:${port}`;

/** The rank (AddressBook.rank) of an address only a peer vouched for. */
const HEARD = 4;

const DAY_MS = 86_400_000;

export class AddressBook {
  static readonly MAX_ADDRESSES = 500;
  /** Addresses one peer may have told us that nothing else has confirmed. */
  static readonly MAX_HEARD_PER_PEER = 32;
  /** An address nobody but a peer vouched for is dropped after this many failures. */
  static readonly MAX_HEARD_FAILURES = 5;
  /** Longest wait between dials of an address that has never worked. */
  static readonly MAX_BACKOFF_MS = 600_000;
  /** Wait after a node answered but had no room. */
  static readonly FULL_BACKOFF_MS = 120_000;
  /** Addresses kept for one host (seeds and this machine apart), so that one machine cannot fill the book. */
  static readonly MAX_PER_HOST = 16;
  /** How long an address that was given up on, or is this node itself, is not taken from a peer again. */
  static readonly AVOID_MS = 3 * 3_600_000;
  static readonly MAX_REMEMBERED = 100;
  static readonly FORGET_AFTER_MS = 30 * DAY_MS;

  private readonly entries = new Map<string, Entry>();
  /**
   * Addresses not to take from a peer's list, and until when (ms): given up
   * on, or this node itself. Not for good: a home connection's address can be
   * another machine's next week.
   */
  private readonly avoid = new Map<string, number>();

  constructor(
    /** Wait between dials of an address that has worked before, or is a seed. */
    private readonly retryMs: number,
    private readonly now: () => number = () => Date.now(),
    /** Is this the node key of an active validator? */
    private readonly isValidator: (publicKey: string) => boolean = () => false,
  ) {}

  /** How far to trust an address: 0 seed, 1 validator, 2 worked, 3 claimed, 4 heard. */
  private rank(e: Entry): number {
    if (e.seed) return 0;
    if (e.workedAt === 0 && e.claimedAt === 0) return HEARD;
    if (e.publicKey !== null && this.isValidator(e.publicKey)) return 1;
    return e.workedAt > 0 ? 2 : 3;
  }

  list(): Address[] {
    return [...this.entries.values()].map(({ host, port }) => ({ host, port }));
  }

  /** The operator's configured seed. */
  addSeed(host: string, port: number): void {
    const e = this.entry(host, port);
    if (e) e.seed = true;
  }

  /** A connected peer (`from`: its key) says a node listens here. */
  heard(host: string, port: number, from: string | null = null): void {
    const key = addressKey(host, port);
    if (plainHost(host) === null || this.entries.has(key)) return;
    const until = this.avoid.get(key) ?? 0;
    // (Further off than any we set: the clock was put back since.)
    if (until > this.now() && until <= this.now() + AddressBook.AVOID_MS) return;
    if (from !== null) {
      let n = 0;
      for (const e of this.entries.values()) if (e.from === from) n++;
      if (n >= AddressBook.MAX_HEARD_PER_PEER) return;
    }
    const e = this.entry(host, port);
    if (e) e.from = from;
  }

  /** The connected peer with this key listens here, by its own account. */
  claimed(host: string, port: number, publicKey: string): void {
    const e = this.entry(host, port, 3, publicKey);
    if (!e) return;
    e.claimedAt = this.now();
    // Who answers there counts for more than who says it does: two machines
    // behind one router both claim the router's address.
    if (e.workedAt === 0) e.publicKey = publicKey;
    e.from = null;
  }

  /** About to dial: not again for a while. */
  dialing(host: string, port: number): void {
    const e = this.entries.get(addressKey(host, port));
    if (e) e.nextTry = this.now() + this.retryMs;
  }

  /** The node with this key answered a dial here. */
  answered(host: string, port: number, publicKey: string): void {
    const e = this.entry(host, port, 2, publicKey);
    if (!e) return;
    e.workedAt = this.now();
    e.publicKey = publicKey;
    e.failures = 0;
    e.from = null;
  }

  /** Nobody of this network answered. */
  failed(host: string, port: number): void {
    const key = addressKey(host, port);
    const e = this.entries.get(key);
    if (!e) return;
    e.failures++;
    // A machine that is known to be part of the network may be back any
    // moment, and a paused network waits for it: keep asking at a steady pace.
    const steady = e.seed || e.workedAt > 0;
    e.nextTry = this.now() + (steady ? this.retryMs : Math.min(this.retryMs * 2 ** e.failures, AddressBook.MAX_BACKOFF_MS));
    if (this.rank(e) === HEARD && e.failures >= AddressBook.MAX_HEARD_FAILURES) this.drop(key);
  }

  /** Dials of this address in a row that nobody answered. */
  failuresOf(host: string, port: number): number {
    return this.entries.get(addressKey(host, port))?.failures ?? 0;
  }

  /** It answered, but has as many connections as it takes. */
  full(host: string, port: number): void {
    const e = this.entries.get(addressKey(host, port));
    if (e) e.nextTry = this.now() + AddressBook.FULL_BACKOFF_MS;
  }

  /** A connection to this address was lost: try again in `ms`. */
  retryIn(host: string, port: number, ms: number): void {
    const e = this.entries.get(addressKey(host, port));
    if (e) e.nextTry = this.now() + ms;
  }

  /** This address is this node. */
  isSelf(host: string, port: number): void {
    this.drop(addressKey(host, port));
  }

  /** Forget an address, and do not take it from a peer's list for a while. */
  private drop(key: string): void {
    this.entries.delete(key);
    this.avoid.delete(key);
    this.avoid.set(key, this.now() + AddressBook.AVOID_MS);
    if (this.avoid.size > 2 * AddressBook.MAX_ADDRESSES) this.avoid.delete(this.avoid.keys().next().value!);
  }

  /**
   * Addresses to dial now: every seed that is due, and others up to `limit` in
   * all, but no more than `room`. One per node, and not of a node that is
   * connected (under the same key, also when that is at another address) or
   * being dialed (`busy`): two connections to one node made at the same moment
   * can end with both closed. The most trusted first, in random order among
   * equals so that not everyone ends up hanging off the same few nodes.
   */
  next(
    limit: number,
    connected: ReadonlyArray<{ publicKey: string }>,
    busy: readonly Address[] = [],
    room = Infinity,
  ): Address[] {
    const now = this.now();
    const dialing = new Set(busy.map((a) => addressKey(a.host, a.port)));
    const keys = new Set<string | null>(connected.map((p) => p.publicKey));
    for (const key of dialing) keys.add(this.entries.get(key)?.publicKey ?? null);
    keys.delete(null); // not known who it is: nothing to compare
    // A wait longer than any we set: the clock was put back since.
    const longest = now + Math.max(AddressBook.MAX_BACKOFF_MS, this.retryMs);
    const due = [...this.entries.entries()]
      .filter(([key, e]) => (e.nextTry <= now || e.nextTry > longest) && !dialing.has(key))
      .map(([, e]) => ({ e, order: this.rank(e) + Math.random() }))
      .sort((a, b) => a.order - b.order);
    const out: Address[] = [];
    for (const { e } of due) {
      if (out.length >= room || (out.length >= limit && !e.seed)) break;
      if (keys.has(e.publicKey)) continue;
      if (e.publicKey !== null) keys.add(e.publicKey);
      out.push({ host: e.host, port: e.port });
    }
    return out;
  }

  /** Read what save() wrote for the same network. Anything else, or a damaged file, reads as nothing. */
  load(path: string, network: string): number {
    let raw: { network?: unknown; peers?: unknown };
    try {
      raw = JSON.parse(readFileSync(path, 'utf8')) as typeof raw;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('p2p', `Could not read the remembered peer addresses in ${path}; starting from the seeds`);
      }
      return 0;
    }
    if (raw === null || typeof raw !== 'object' || raw.network !== network || !Array.isArray(raw.peers)) return 0;
    let n = 0;
    for (const p of raw.peers.slice(0, AddressBook.MAX_REMEMBERED) as Array<Partial<Entry> | null>) {
      if (!p || typeof p.host !== 'string' || typeof p.port !== 'number' || typeof p.publicKey !== 'string') continue;
      const workedAt = Number.isFinite(p.workedAt) ? (p.workedAt as number) : 0;
      const claimedAt = Number.isFinite(p.claimedAt) ? (p.claimedAt as number) : 0;
      if (this.now() - Math.max(workedAt, claimedAt) > AddressBook.FORGET_AFTER_MS) continue;
      const e = this.entry(p.host, p.port, 2, p.publicKey);
      if (!e) continue;
      Object.assign(e, { workedAt, claimedAt, publicKey: p.publicKey });
      n++;
    }
    return n;
  }

  /**
   * Write the addresses that belong to known nodes: the most trusted first,
   * then the latest. Best effort: losing them costs a slower start.
   */
  save(path: string, network: string): void {
    const peers = [...this.entries.values()]
      .filter((e) => e.publicKey !== null && (e.workedAt > 0 || e.claimedAt > 0))
      .sort((a, b) => this.rank(a) - this.rank(b) || Math.max(b.workedAt, b.claimedAt) - Math.max(a.workedAt, a.claimedAt))
      .slice(0, AddressBook.MAX_REMEMBERED)
      .map(({ host, port, publicKey, workedAt, claimedAt }) => ({ host, port, publicKey, workedAt, claimedAt }));
    try {
      const text = JSON.stringify({ network, peers }, null, 1);
      writeFileSync(`${path}.tmp`, text);
      renameSync(`${path}.tmp`, path);
    } catch (err) {
      logger.warn('p2p', `Could not save peer addresses to ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The entry for an address, made if there is room. `newRank`: how far the
   * caller trusts it (see rank); more when `publicKey` is a validator's.
   */
  private entry(address: string, port: number, newRank = HEARD, publicKey: string | null = null): Entry | null {
    const host = plainHost(address);
    if (host === null || !isDialable(host, port)) return null;
    const key = addressKey(host, port);
    const known = this.entries.get(key);
    if (known) return known;
    const rank = publicKey !== null && this.isValidator(publicKey) ? 1 : newRank;
    const sameHost = isLoopback(host) ? [] : [...this.entries].filter(([, e]) => e.host === host && !e.seed);
    if (sameHost.length >= AddressBook.MAX_PER_HOST && !this.makeRoom(sameHost, rank)) return null;
    if (this.entries.size >= AddressBook.MAX_ADDRESSES && !this.makeRoom(this.entries, rank)) return null;
    const e: Entry = {
      host,
      port,
      seed: false,
      workedAt: 0,
      claimedAt: 0,
      publicKey: null,
      failures: 0,
      nextTry: 0,
      from: null,
    };
    this.entries.set(key, e);
    this.avoid.delete(key);
    return e;
  }

  /** Drop the least useful of these addresses that is not more trusted than a new one of `newRank`. */
  private makeRoom(addresses: Iterable<[string, Entry]>, newRank: number): boolean {
    let worst: { key: string; rank: number; failures: number } | null = null;
    for (const [key, e] of addresses) {
      const rank = this.rank(e);
      if (e.seed || rank < newRank) continue;
      if (!worst || rank > worst.rank || (rank === worst.rank && e.failures > worst.failures)) {
        worst = { key, rank, failures: e.failures };
      }
    }
    if (!worst) return false;
    this.entries.delete(worst.key);
    return true;
  }
}
