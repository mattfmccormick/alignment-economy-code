// Finding the other nodes and staying connected to them.
//
// Every node tells its peers in the handshake which port it accepts
// connections on (types.ts Handshake.listenPort), and asks each new peer whom
// it is connected to. So a node that is given one address connects directly to
// everyone it finds there, up to minPeers, and remembers them on disk
// (address-book.ts). In a network of a few machines everyone ends up connected
// to everyone.
//
// Before, a peer that had dialed us was recorded without its port, so it could
// not be passed on: four machines that all had the same one as their seed were
// connected to that one only. When it went down the other three, enough to
// make blocks, could not reach each other and the chain stopped.

import type { PeerManager } from './peer.js';
import { CLOSE_FULL, CLOSE_SELF_CONNECTION } from './peer.js';
import { AddressBook, isDialable, type Address } from './address-book.js';
import type { PeerInfo } from './types.js';
import { logger } from '../node/logger.js';

export interface DiscoveryConfig {
  seedNodes: Array<{ host: string; port: number }>;
  peerExchangeInterval: number; // ms between peer exchange rounds
  reconnectInterval: number;    // ms between reconnect attempts
  minPeers: number;             // try to maintain at least this many
  /** File to remember addresses in across restarts. Unset: only in memory. */
  storePath?: string;
  /** The chain they belong to (genesis hash): remembered addresses of another one are ignored. */
  network?: string;
  /** Has the chain gone without a new block for a while? Then this node looks further than minPeers. */
  stalled?: () => boolean;
}

const DEFAULT_CONFIG: DiscoveryConfig = {
  seedNodes: [],
  peerExchangeInterval: 60_000,  // 1 min
  reconnectInterval: 30_000,     // 30s
  // A network of up to nine machines is fully connected. In a larger one eight
  // connections picked at random keep it in one piece when some go, but two
  // halves that lost each other for a while each have eight of their own: see
  // maintainConnections for how they join up again.
  minPeers: 8,
};

/** Of the minPeers connections, at least this many are to validators or to nodes this one dialed itself. */
const MIN_TRUSTED_PEERS = 4;

/** A connection that lasted this long and then dropped is tried again within seconds. */
const STABLE_MS = 30_000;

/** An address that keeps failing is logged the first time and then every so many. */
const LOG_EVERY_FAILURES = 20;

export class PeerDiscovery {
  private peerManager: PeerManager;
  private config: DiscoveryConfig;
  private readonly book: AddressBook;
  private exchangeTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly soonTimers = new Set<ReturnType<typeof setTimeout>>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** Dials under way. */
  private readonly dialing = new Map<string, Address>();
  /** Since when each connected peer (by key) has been connected. */
  private readonly connectedSince = new Map<string, number>();

  constructor(peerManager: PeerManager, config: Partial<DiscoveryConfig> = {}) {
    this.peerManager = peerManager;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.book = new AddressBook(this.config.reconnectInterval, undefined, (key) => peerManager.isValidatorKey(key));
    this.setupListeners();
  }

  /** Connect to the seeds and the nodes known from before, and keep looking for more. */
  start(): void {
    this.running = true;
    const { storePath, network } = this.config;
    if (storePath !== undefined) {
      const n = this.book.load(storePath, network ?? '');
      if (n > 0) logger.info('p2p', `Remembering ${n} peer address${n === 1 ? '' : 'es'} from before the restart`);
    }
    for (const seed of this.config.seedNodes) this.book.addSeed(seed.host, seed.port);
    this.maintainConnections();

    // Periodic peer exchange
    this.exchangeTimer = setInterval(() => {
      this.peerManager.requestPeers();
    }, this.config.peerExchangeInterval);

    // Periodic reconnect to maintain minimum peers.
    //
    // Jittered (audit #22). Two nodes that lost each other and redial on the
    // same fixed interval keep colliding round after round - each dial races
    // the other's, and the duplicate-connection tiebreak has to fire every
    // time. A random offset per tick breaks the phase lock so one redial lands
    // cleanly. setTimeout rescheduling (not setInterval) so each gap differs.
    const scheduleReconnect = (): void => {
      const base = this.config.reconnectInterval;
      const jitter = Math.floor(Math.random() * base * 0.5); // up to +50%
      this.reconnectTimer = setTimeout(() => {
        this.maintainConnections(true);
        scheduleReconnect();
      }, base + jitter);
    };
    scheduleReconnect();
  }

  stop(): void {
    if (this.running) this.save();
    this.running = false;
    if (this.exchangeTimer) clearInterval(this.exchangeTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const t of this.soonTimers) clearTimeout(t);
    this.soonTimers.clear();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.exchangeTimer = this.reconnectTimer = this.saveTimer = null;
  }

  addAddress(host: string, port: number): void {
    // Port 0 is how a peer that does not say where it listens gets recorded.
    // It can never be dialed, so the book does not take it.
    this.book.heard(host, port);
  }

  getKnownAddresses(): Array<{ host: string; port: number }> {
    return this.book.list();
  }

  private setupListeners(): void {
    // A peer's list of the nodes it is connected to.
    this.peerManager.on(
      'peers:discovered',
      (peerList: Array<{ host: string; port: number; nodeId: string }>, from?: string) => {
        for (const peer of peerList) {
          if (peer.nodeId === this.peerManager.getNodeId()) continue; // skip self
          this.book.heard(peer.host, peer.port, from ?? null);
        }
        this.maintainConnections();
      },
    );

    this.peerManager.on('peer:connected', (info?: PeerInfo) => {
      if (!info) return;
      this.connectedSince.set(info.publicKey, Date.now());
      this.remember(info);
      this.saveSoon();
      this.peerManager.requestPeersFrom(info.publicKey);
    });

    this.peerManager.on('peer:disconnected', (info?: PeerInfo) => {
      if (!info) return;
      const since = this.connectedSince.get(info.publicKey) ?? Date.now();
      this.connectedSince.delete(info.publicKey);
      // Usually a restart or a network hiccup. Randomly spread, so the two
      // sides do not dial each other at the same moment. One that did not last
      // waits longer: 10 to 15 s with the usual interval of 30.
      const wait =
        Date.now() - since >= STABLE_MS
          ? 1000 + Math.random() * 3000
          : this.config.reconnectInterval * (1 / 3 + Math.random() / 6);
      this.book.retryIn(info.host, info.port, wait);
      this.maintainSoon(wait + 50);
    });
  }

  /**
   * Dial whoever is missing. Strangers that dialed us are not enough, however
   * many: anyone could send them to keep us from looking further. (Nor does
   * every node dial minPeers others whoever dialed it: on a network of twenty
   * that takes up nearly all the places there are, and a newcomer finds none.)
   *
   * A network that was split in two (a link between two places down for a
   * minute) has to join up again by itself, although every node still has
   * enough peers on its own side. So the seeds are always dialed, however many
   * peers there are; and while no blocks are made, which is what a split does
   * to at least one side, each regular look (`regular`) tries one more known
   * node, as long as there are places left.
   */
  private maintainConnections(regular = false): void {
    if (!this.running) return;
    const connected = this.peerManager.getConnectedPeers();
    const max = this.peerManager.getMaxPeers();
    const wanted = Math.min(this.config.minPeers, max);
    const trusted = this.peerManager.getTrustedPeerCount();
    let missing = Math.max(wanted - connected.length, Math.min(MIN_TRUSTED_PEERS, wanted) - trusted) - this.dialing.size;
    if (regular && missing <= 0 && connected.length < 0.8 * max && this.config.stalled?.()) missing = 1;
    const room = max - connected.length - this.dialing.size;
    for (const { host, port } of this.book.next(missing, connected, [...this.dialing.values()], room)) this.dial(host, port);
  }

  /** Another look before the next regular one. */
  private maintainSoon(ms: number): void {
    if (!this.running) return;
    const timer = setTimeout(() => {
      this.soonTimers.delete(timer);
      this.maintainConnections();
    }, ms);
    this.soonTimers.add(timer);
  }

  private dial(host: string, port: number): void {
    const key = `${host}:${port}`;
    if (this.dialing.has(key)) return;
    this.dialing.set(key, { host, port });
    this.book.dialing(host, port);
    let answered = false;
    this.peerManager.connectToPeer(host, port, {
      quiet: this.book.failuresOf(host, port) % LOG_EVERY_FAILURES !== 0,
      onAnswer: (publicKey) => {
        answered = true;
        this.dialing.delete(key);
        if (!this.running) return;
        this.book.answered(host, port, publicKey);
        this.saveSoon();
      },
      onClosed: (code) => {
        this.dialing.delete(key);
        if (!this.running) return;
        if (code === CLOSE_SELF_CONNECTION) {
          this.book.isSelf(host, port);
          // Two machines running one key sign against each other, so say so.
          logger.info(
            'p2p',
            `${host}:${port} answers with this node's own key: that is this node itself, or another machine running a copy of its key file`,
          );
        } else if (code === CLOSE_FULL) this.book.full(host, port);
        else if (!answered) this.book.failed(host, port);
        else return;
        // There may be others to try.
        this.maintainSoon(1000);
      },
    });
  }

  /**
   * Note where a connected peer listens. Port 0: an older version that does
   * not say, or a node that takes no connections; nothing to dial or pass on.
   */
  private remember(peer: PeerInfo): void {
    if (isDialable(peer.host, peer.port)) this.book.claimed(peer.host, peer.port, peer.publicKey);
  }

  private saveSoon(): void {
    if (this.config.storePath === undefined || this.saveTimer || !this.running) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 2000);
  }

  private save(): void {
    if (this.config.storePath === undefined) return;
    // Peers connected right now were seen now, however long ago they connected.
    for (const p of this.peerManager.getConnectedPeers()) this.remember(p);
    this.book.save(this.config.storePath, this.config.network ?? '');
  }
}
