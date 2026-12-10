import { MAX_MESSAGE_BYTES, MAX_NEW_BLOCK_MESSAGE_BYTES, withoutUnreadBlockFields } from '../core/block-size.js';
import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { randomBytes } from 'node:crypto';
import { createMessage, parseMessage, buildHandshake, verifyHandshake } from './messages.js';
import type { PeerInfo, Handshake, NetworkMessage } from './types.js';
import type { NodeIdentity } from './node-identity.js';
import { logger } from '../node/logger.js';
import { blockContentDigest, contentDigest } from './content-digest.js';

const HANDSHAKE_REPLAY_WINDOW_SEC = 300; // 5 minutes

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

/** Can this address actually be dialed? Guards the port-0 case above all. */
export function isDialable(host: string, port: number): boolean {
  if (!host) return false;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  return true;
}

/**
 * Build a WebSocket URL, bracketing bare IPv6 literals. `ws://::1:9000` is
 * invalid; `ws://[::1]:9000` is not.
 */
export function peerUrl(host: string, port: number): string {
  const h = normalizeHost(host);
  const needsBrackets = h.includes(':') && !h.startsWith('[');
  return `ws://${needsBrackets ? `[${h}]` : h}:${port}`;
}


/**
 * Dedup key for a gossiped candidate block: its hash plus the consensus round
 * the sender (re-)proposed it in (`proposalRound`, outside the block hash).
 *
 * Keyed on the hash alone, a locked validator's re-proposal of a block peers
 * had seen in an earlier round was dropped by every peer, so a validator that
 * had lost the payload could never get it back. With the round in the key each
 * (hash, round) is still relayed at most once per node, so relaying cannot
 * loop. Only a small non-negative integer counts as a round; anything else
 * falls back to the bare hash.
 */
export function blockDedupKey(data: unknown): string | undefined {
  const d = data as { hash?: unknown; proposalRound?: unknown } | null;
  if (!d || typeof d.hash !== 'string') return undefined;
  const r = d.proposalRound;
  if (typeof r === 'number' && Number.isInteger(r) && r >= 0 && r <= 100_000) return `${d.hash}:${r}`;
  return d.hash;
}

/** The node key a proposal or vote says signed it (unchecked), or null when it names none. */
function claimedConsensusSigner(type: 'proposal' | 'prevote' | 'precommit', data: unknown): string | null {
  if (data === null || typeof data !== 'object') return null;
  const k = (data as Record<string, unknown>)[type === 'proposal' ? 'proposerPublicKey' : 'validatorPublicKey'];
  return typeof k === 'string' && k.length === 64 ? k : null;
}


/** Token bucket settings for one gossip message type: burst size and steady rate. */
export interface GossipRate {
  burst: number;
  perSec: number;
}

/**
 * How many messages of each type one peer may send us. Over the limit a
 * message is dropped (never a ban: an honest node relaying a burst is not an
 * attacker). Generous for consensus traffic, which scales with the validator
 * count, tighter for operations nobody sends in bulk. Types not listed are not
 * limited (the handshake has its own deadline and pending-connection cap).
 */
export const DEFAULT_GOSSIP_RATES: Readonly<Partial<Record<NetworkMessage['type'], GossipRate>>> = {
  prevote: { burst: 4000, perSec: 1000 },
  precommit: { burst: 4000, perSec: 1000 },
  proposal: { burst: 400, perSec: 100 },
  new_block: { burst: 128, perSec: 32 },
  new_transaction: { burst: 1000, perSec: 200 },
  new_account: { burst: 200, perSec: 20 },
  new_vouch_op: { burst: 200, perSec: 20 },
  new_miner_op: { burst: 200, perSec: 20 },
  new_panel_op: { burst: 200, perSec: 20 },
  new_tagging_op: { burst: 200, perSec: 20 },
  new_court_op: { burst: 200, perSec: 20 },
  new_param_change: { burst: 20, perSec: 2 },
  new_evidence: { burst: 50, perSec: 5 },
  get_blocks: { burst: 40, perSec: 4 },
  blocks: { burst: 40, perSec: 4 },
  get_peers: { burst: 10, perSec: 1 },
  peers: { burst: 10, perSec: 1 },
  ping: { burst: 20, perSec: 2 },
  // A peer handshakes once per connection. Another handshake on a connection
  // that already completed one costs a signature check and a signed reply.
  handshake: { burst: 2, perSec: 0.05 },
  handshake_ack: { burst: 2, perSec: 0.05 },
};

/** The consensus message types, which are admitted by the consensus gate before they are passed on. */
export type ConsensusMessageType = 'proposal' | 'prevote' | 'precommit';

/**
 * How many proposals and votes one VALIDATOR (the signer, whoever relays the
 * message) may get passed on by this node. An honest validator signs one
 * prevote and one precommit per round, and a proposal only in rounds it is
 * selected for; these leave room for very fast rounds. A faulty validator
 * spamming validly signed messages is held to this at every node, so it
 * cannot use honest relays to flood the network, and it does not use up
 * anyone else's budget.
 */
export const DEFAULT_SIGNER_RATES: Readonly<Record<ConsensusMessageType, GossipRate>> = {
  proposal: { burst: 100, perSec: 30 },
  prevote: { burst: 600, perSec: 200 },
  precommit: { burst: 600, perSec: 200 },
};

/**
 * What PeerManager asks the consensus engine about a proposal or vote before
 * passing it on (core/consensus/gossip-gate.ts implements it). `message` is
 * the normalized message, which is what gets handed to listeners and relayed;
 * `signer` keys the signer's own rate limit. A refusal is `invalid` when it is
 * provable on any honest node's view (an honest peer never relays one): only
 * those count against the peer that sent it.
 */
export interface ConsensusAdmission {
  check(
    type: ConsensusMessageType,
    data: unknown,
  ): { ok: true; message: unknown; signer: string } | { ok: false; invalid: boolean; reason: string };
}

/** Optional knobs for PeerManager (tests mostly). */
export interface PeerManagerOptions {
  /** Override per-type gossip rate limits (merged over DEFAULT_GOSSIP_RATES). */
  gossipRates?: Partial<Record<NetworkMessage['type'], GossipRate>>;
  /** Override per-signer consensus rate limits (merged over DEFAULT_SIGNER_RATES). */
  signerRates?: Partial<Record<ConsensusMessageType, GossipRate>>;
  /**
   * Provably invalid messages (consensus messages, candidate blocks) one peer
   * may send within a minute before it is disconnected.
   */
  invalidMessageLimit?: number;
  /** Clock in milliseconds for rate limits and the refused set. Defaults to Date.now. */
  now?: () => number;
}

/**
 * The relay callback handed to every gossip listener with the item. Calling it
 * passes the item on to our other peers; only the first call does anything.
 * A listener calls it once it has accepted the item (queued, stashed): a node
 * that refuses something no longer spreads it.
 *
 * Every gossip event is emitted as (data, senderId, senderPublicKey, relay).
 * senderId is the sender's own claim; senderPublicKey is the node key this
 * connection authenticated in its handshake (isAuthenticatedSender), so it is
 * what listeners key per-peer quotas and limits on.
 *
 * Calling it is also what marks the item seen. An item no listener accepted
 * is not marked seen, so a copy from another peer is considered afresh (the
 * refusal may have been local and passing: a clock a little off, a block not
 * applied yet, a junk copy that got here first). The same peer resending the
 * same refused item within REFUSED_TTL_MS is not reconsidered.
 *
 * It may be called later than the emit (the block producer passes a
 * candidate block on only once a proposal names it).
 *
 * Proposals and votes do not get a relay callback: they are relayed when the
 * consensus gate (setConsensusAdmission) admits them, before any listener
 * sees them, and listeners get the normalized message.
 */
export type RelayFn = () => void;

export class PeerManager extends EventEmitter {
  private peers = new Map<string, { info: PeerInfo; ws: WebSocket }>();
  // Dedup sets for gossip relay. Each entry remembers a message we've
  // already received + relayed once, so we don't loop the network.
  // LRU eviction at the cap keeps memory bounded over long uptime.
  private seenTx = new Set<string>();
  private seenAccounts = new Set<string>();
  private seenVouchOps = new Set<string>();
  private seenMinerOps = new Set<string>();
  private seenPanelOps = new Set<string>();
  private seenTaggingOps = new Set<string>();
  private seenCourtOps = new Set<string>();
  private seenParamChanges = new Set<string>();
  private seenEvidence = new Set<string>();
  private seenProposals = new Set<string>();
  private seenVotes = new Set<string>();
  /**
   * Candidate-block copies seen, per block hash: proposal round, then content
   * digest. A copy is new if its (round, digest) is; the caps stop one hash
   * from being replayed under endless round tags or endless copies.
   */
  private blockVariants = new Map<string, Map<string, Set<string>>>();
  static readonly MAX_BLOCK_HASHES_TRACKED = 1000;
  static readonly MAX_ROUNDS_PER_BLOCK = 16;
  static readonly MAX_COPIES_PER_BLOCK_ROUND = 4;
  /** Gossip token buckets, by `publicKey|type`. Only handshaken peers get one. */
  private buckets = new Map<string, { tokens: number; at: number }>();
  private readonly gossipRates: Partial<Record<NetworkMessage['type'], GossipRate>>;
  private rateDropsLogged = 0;
  /** Consensus token buckets by `signer|type`: the validator that signed the message, not the peer relaying it. */
  private signerBuckets = new Map<string, { tokens: number; at: number }>();
  private readonly signerRates: Record<ConsensusMessageType, GossipRate>;
  /** Checks proposals and votes before they are passed on (installed by the consensus runtime). */
  private consensusAdmission: ConsensusAdmission | null = null;
  /**
   * Items a listener refused, by `type|peer key|digest`, with the time the
   * refusal expires. Only the same peer's resend of the same item is skipped;
   * see RelayFn.
   */
  private refused = new Map<string, number>();
  static readonly REFUSED_TTL_MS = 30_000;
  private static readonly MAX_REFUSED = 10_000;
  /** Provably invalid messages per peer key in the current window. */
  private invalidStrikes = new Map<string, { count: number; since: number }>();
  private readonly invalidMessageLimit: number;
  static readonly DEFAULT_INVALID_MESSAGE_LIMIT = 20;
  private static readonly INVALID_WINDOW_MS = 60_000;
  /**
   * Messages a socket may send before it completes a handshake: one handshake
   * (or ack) is all an honest node sends. Counted before the signature check,
   * so a stranger cannot make this node verify or sign without limit.
   */
  static readonly PRE_HANDSHAKE_RATE: GossipRate = { burst: 4, perSec: 0.5 };
  private preHandshakeBuckets = new WeakMap<WebSocket, { tokens: number; at: number }>();
  private readonly now: () => number;
  private maxPeers: number;
  private nodeId: string;
  private version: string;
  private blockHeight: number;
  private genesisHash: string;
  private networkId: string;
  private identity: NodeIdentity;
  /** Banned peer publicKeys (hex). Survives node restarts only if persisted by the caller. */
  // Time-based bans with escalating backoff (audit #9).
  //
  // Bans used to be a permanent Set, cleared only by restarting the banning
  // node. Because a node relays a block before validating it, one crafted bad
  // block made every honest node that relayed it get banned by its neighbours -
  // permanently - so a single message could partition the whole network until
  // every node was restarted. An expiring ban keeps the punishment for a real
  // misbehaving peer while letting an honest node that relayed one bad payload
  // recover on its own. Strikes escalate the duration for a genuinely bad peer.
  private bannedKeys = new Map<string, { until: number; strikes: number }>();
  // Sockets THIS node opened (outbound dials), as opposed to inbound accepts.
  // Used only for the deterministic duplicate-connection tiebreak in addPeer.
  private outboundSockets = new WeakSet<WebSocket>();
  // Inbound sockets that have connected but not yet completed a handshake, each
  // with a deadline timer (audit #19). Bounds how many half-open connections an
  // attacker can hold, and closes any socket that never handshakes.
  private pendingHandshakes = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private static readonly HANDSHAKE_DEADLINE_MS = 10_000;
  private static readonly MAX_PENDING_HANDSHAKES = 64;

  constructor(
    identity: NodeIdentity,
    nodeId: string,
    genesisHash: string,
    /**
     * Human-readable network identifier matching this node's genesis spec.
     * Defaults to 'ae-test' for unit tests that don't care about networkId
     * mismatch. Production callers (the runner) MUST pass the real value
     * from the loaded GenesisSpec or peers will reject each other with the
     * "you're on testnet" message.
     */
    networkId: string = 'ae-test',
    maxPeers: number = 20,
    options: PeerManagerOptions = {},
  ) {
    super();
    this.gossipRates = { ...DEFAULT_GOSSIP_RATES, ...options.gossipRates };
    this.signerRates = { ...DEFAULT_SIGNER_RATES, ...options.signerRates };
    this.invalidMessageLimit = options.invalidMessageLimit ?? PeerManager.DEFAULT_INVALID_MESSAGE_LIMIT;
    this.now = options.now ?? (() => Date.now());
    this.identity = identity;
    this.nodeId = nodeId;
    this.version = '0.1.0';
    this.blockHeight = 0;
    this.genesisHash = genesisHash;
    this.networkId = networkId;
    this.maxPeers = maxPeers;
  }

  setBlockHeight(height: number): void {
    this.blockHeight = height;
  }

  /**
   * Install the check proposals and votes must pass before this node hands
   * them to listeners or passes them on (the consensus runtime does this).
   * Without one, this node has nothing to check them with: it hands them to
   * its listeners and never relays them.
   */
  setConsensusAdmission(admission: ConsensusAdmission | null): void {
    this.consensusAdmission = admission;
  }

  getBlockHeight(): number {
    return this.blockHeight;
  }

  /**
   * Update a connected peer's advertised block height from a height-bearing
   * message (e.g. a gossiped block). The handshake captures a peer's height
   * exactly once; without this, a peer that advances after we connect looks
   * frozen at its connect-time height, and catch-up sync can never tell it
   * has moved ahead. publicKey-gated and monotonic so a peer can't spoof
   * another's height or roll one backward.
   */
  recordPeerHeight(senderId: string, publicKey: string, height: number): void {
    const peer = this.peers.get(senderId);
    if (peer && peer.info.publicKey === publicKey && height > peer.info.blockHeight) {
      peer.info.blockHeight = height;
      peer.info.lastSeen = Math.floor(Date.now() / 1000);
    }
  }

  /**
   * Lower a peer's recorded height (recordPeerHeight only ever raises it).
   * Catch-up sync calls this when a peer that claimed to be ahead had nothing
   * to give: an empty or short reply, or none at all. Left in place, the claim
   * would make sync pick the same peer forever while honest peers sat idle.
   */
  resetPeerHeight(senderId: string, publicKey: string, height: number): void {
    const peer = this.peers.get(senderId);
    if (peer && peer.info.publicKey === publicKey && height < peer.info.blockHeight) {
      peer.info.blockHeight = Math.max(0, height);
    }
  }

  /** Ban a peer by their long-lived public key. The friendly nodeId is spoofable; the public key is not. */
  private static readonly BAN_BASE_MS = 30_000; // first strike: 30s
  private static readonly BAN_MAX_MS = 3_600_000; // cap: 1h

  banPeer(publicKey: string, reason?: string): void {
    const prior = this.bannedKeys.get(publicKey);
    const strikes = (prior?.strikes ?? 0) + 1;
    // 30s, 60s, 120s, ... capped at 1h. Repeat offenders stay out longer.
    const duration = Math.min(
      PeerManager.BAN_BASE_MS * 2 ** (strikes - 1),
      PeerManager.BAN_MAX_MS,
    );
    this.bannedKeys.set(publicKey, { until: Date.now() + duration, strikes });
    // Disconnect any open connection from this key.
    for (const [id, peer] of this.peers) {
      if (peer.info.publicKey === publicKey) {
        peer.ws.close(4002, reason ?? 'banned');
        peer.info.status = 'disconnected';
        this.peers.delete(id);
      }
    }
    this.emit('peer:banned', { publicKey, reason });
  }

  isBanned(publicKey: string): boolean {
    const entry = this.bannedKeys.get(publicKey);
    if (!entry) return false;
    if (entry.until <= Date.now()) {
      // Expired. Keep the strike history so a re-offender escalates, but the
      // key is no longer blocked.
      return false;
    }
    return true;
  }

  /** Test/admin helper: clear the ban list. */
  clearBanList(): void {
    this.bannedKeys.clear();
  }

  getBannedKeys(): string[] {
    const now = Date.now();
    return Array.from(this.bannedKeys.entries())
      .filter(([, v]) => v.until > now)
      .map(([k]) => k);
  }

  connectToPeer(host: string, port: number): void {
    if (!isDialable(host, port)) {
      // Almost always port 0, which is what an inbound peer's socket reports
      // as its source port. That is an ephemeral client port, not the port the
      // peer listens on, so dialing it can never succeed. Dropping it here
      // stops a dead address from consuming a reconnect slot every interval
      // while real peers go unconnected.
      logger.debug('p2p', `skipping undialable peer address ${host}:${port}`);
      return;
    }

    const url = peerUrl(host, port);

    try {
      // The same message limit as inbound sockets (node.ts): ws would
      // otherwise accept 100 MiB on the sockets this node dials.
      const ws = new WebSocket(url, { maxPayload: MAX_MESSAGE_BYTES });
      this.outboundSockets.add(ws);

      ws.on('open', () => {
        const handshake = buildHandshake(this.identity, {
          nodeId: this.nodeId,
          version: this.version,
          blockHeight: this.blockHeight,
          networkId: this.networkId,
          genesisHash: this.genesisHash,
          nonce: randomBytes(16).toString('hex'),
        });
        ws.send(createMessage('handshake', handshake, this.nodeId, this.identity));
      });

      ws.on('message', (data) => this.onRawMessage(ws, data, host, port));

      // Track whether the close that follows is from a peer that completed
      // the handshake (peer in this.peers) or from a connection that never
      // got that far. The latter is what we want to surface — it's the only
      // signal an operator gets when seed connections silently fail. close
      // codes 4000-4004 carry the validateHandshake reason; lower codes
      // (1006 abnormal closure) usually mean the dial itself failed.
      ws.on('close', (code, reasonBuf) => {
        let knownPeer = false;
        for (const [id, peer] of this.peers) {
          if (peer.info.host === host && peer.info.port === port) {
            peer.info.status = 'disconnected';
            this.emit('peer:disconnected', peer.info);
            this.peers.delete(id);
            knownPeer = true;
            logger.info('p2p', `peer disconnected ${id.slice(0, 10)}… (${host}:${port}); ${this.peers.size} peer(s) left`);
            break;
          }
        }
        if (!knownPeer) {
          const reason = reasonBuf?.toString() || '(no reason)';
          logger.warn('p2p', `outbound connect to ${host}:${port} closed before handshake (code=${code}, reason=${reason})`);
        }
      });

      ws.on('error', (err) => {
        // The follow-up close handler always fires too. Surface the actual
        // dial error here (ECONNREFUSED, ENOTFOUND, etc.) so operators
        // can tell "wrong port" from "handshake rejected."
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn('p2p', `outbound connect error to ${host}:${port}: ${msg}`);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('p2p', `outbound connect threw for ${host}:${port}: ${msg}`);
    }
  }

  handleIncomingConnection(ws: WebSocket, remoteAddress: string): void {
    // Reject if too many half-open connections are already pending (audit #19).
    // A socket that has not handshaken consumes memory and a signature-verify
    // slot; without a cap an attacker could open thousands and hold them.
    if (this.pendingHandshakes.size >= PeerManager.MAX_PENDING_HANDSHAKES) {
      try {
        ws.close(4006, 'too many pending connections');
      } catch {
        /* already closing */
      }
      return;
    }
    // Arm a deadline: if this socket has not become a peer (completed a
    // handshake) in time, close it. Cleared in addPeer on success and in the
    // close handler below.
    const deadline = setTimeout(() => {
      const stillPending = this.pendingHandshakes.has(ws);
      this.pendingHandshakes.delete(ws);
      if (stillPending) {
        try {
          ws.close(4007, 'handshake timeout');
        } catch {
          /* already closing */
        }
      }
    }, PeerManager.HANDSHAKE_DEADLINE_MS);
    this.pendingHandshakes.set(ws, deadline);
    // Port 0 is deliberate and means "we do not know this peer's listen port."
    // The socket's source port is an ephemeral client port, not something any
    // node can dial. isDialable() keeps such entries out of both the dial path
    // and the gossiped peer list; the connection itself works fine either way,
    // since it is already open and bidirectional.
    const host = normalizeHost(remoteAddress);
    ws.on('message', (data) => this.onRawMessage(ws, data, host, 0));
    // A frame the socket refuses (over MAX_MESSAGE_BYTES, or malformed) is
    // reported here, and the socket closes. With no listener the error was
    // thrown instead, and the CLI exits on an uncaught exception: one peer
    // sending one oversized message took the node down.
    ws.on('error', (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('p2p', `inbound socket error from ${host}: ${msg}`);
    });

    ws.on('close', () => {
      const pendingTimer = this.pendingHandshakes.get(ws);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.pendingHandshakes.delete(ws);
      }
      for (const [id, peer] of this.peers) {
        if (peer.ws === ws) {
          peer.info.status = 'disconnected';
          this.emit('peer:disconnected', peer.info);
          this.peers.delete(id);
          logger.info('p2p', `peer disconnected ${id.slice(0, 10)}…; ${this.peers.size} peer(s) left`);
          break;
        }
      }
    });
  }

  /**
   * Every frame from a socket lands here. A socket that has not completed a
   * handshake gets a few frames (PRE_HANDSHAKE_RATE) and is closed past that:
   * parsing a frame checks its signature and some replies are signed, and
   * nothing but a handshake is answered before one completes anyway.
   */
  private onRawMessage(ws: WebSocket, data: WebSocket.RawData, host: string, port: number): void {
    if (!this.isAuthenticatedSocket(ws)) {
      let b = this.preHandshakeBuckets.get(ws);
      const now = this.now();
      const rate = PeerManager.PRE_HANDSHAKE_RATE;
      if (!b) {
        b = { tokens: rate.burst, at: now };
        this.preHandshakeBuckets.set(ws, b);
      } else {
        b.tokens = Math.min(rate.burst, b.tokens + ((now - b.at) / 1000) * rate.perSec);
        b.at = now;
      }
      if (b.tokens < 1) {
        try {
          ws.close(4009, 'too many messages before handshake');
        } catch {
          /* already closing */
        }
        return;
      }
      b.tokens -= 1;
    }
    const text = data.toString();
    const msg = parseMessage(text);
    if (msg) this.handleMessage(msg, ws, host, port, Buffer.isBuffer(data) ? data.length : Buffer.byteLength(text, 'utf8'));
  }

  /** `rawBytes`: the message's size on the wire, when known (else measured where needed). */
  private handleMessage(msg: NetworkMessage, ws: WebSocket, host: string, port: number, rawBytes?: number): void {
    // Never let a malformed message take down the process (audit #8). Handlers
    // cast msg.data and index into it; a crafted null/number/string data field
    // was a synchronous TypeError, and ws Receiver does not wrap the message
    // emit, so it unwound to the process and killed the node - one packet per
    // node was a whole-network kill. Cases still shape-check below; this is the
    // backstop that turns any miss into a dropped message, not a dead node.
    try {
      this.handleMessageInner(msg, ws, host, port, rawBytes);
    } catch (err) {
      logger.warn(
        "p2p",
        `dropped malformed ${msg && msg.type ? msg.type : "message"}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private handleMessageInner(msg: NetworkMessage, ws: WebSocket, host: string, port: number, rawBytes?: number): void {
    // parseMessage already verified the embedded signature; reject banned senders here.
    if (this.isBanned(msg.publicKey)) {
      ws.close(4002, 'banned');
      return;
    }
    if (!this.withinRate(msg, ws)) return;

    switch (msg.type) {
      case 'handshake': {
        const hs = msg.data as Handshake;
        if (!this.validateHandshake(hs, msg.publicKey, ws)) return;

        this.addPeer(hs, host, port, ws);

        const ackHs = buildHandshake(this.identity, {
          nodeId: this.nodeId,
          version: this.version,
          blockHeight: this.blockHeight,
          networkId: this.networkId,
          genesisHash: this.genesisHash,
          nonce: randomBytes(16).toString('hex'),
        });
        ws.send(createMessage('handshake_ack', ackHs, this.nodeId, this.identity));
        this.emit('peer:connected', this.peers.get(hs.nodeId)?.info);
        break;
      }
      case 'handshake_ack': {
        const hs = msg.data as Handshake;
        if (!this.validateHandshake(hs, msg.publicKey, ws)) return;
        this.addPeer(hs, host, port, ws);
        this.emit('peer:connected', this.peers.get(hs.nodeId)?.info);
        break;
      }
      case 'get_peers': {
        // Only to a peer that completed a handshake: each answer is signed
        // (CPU), and the list is this node's topology.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        const peerList = this.getPeerList();
        ws.send(createMessage('peers', peerList, this.nodeId, this.identity));
        break;
      }
      case 'peers': {
        // Authenticate, shape-check, and bound (audit #8, #18). Previously this
        // trusted an unauthenticated message, cast it to an array, and emitted it
        // straight to discovery, which looped over it: a non-array crashed the
        // node, and a huge attacker array poisoned the address table and drove a
        // dial storm every reconnect. Require a handshaked sender, a real array,
        // a length cap, and well-shaped entries.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        if (!Array.isArray(msg.data)) return;
        const MAX_PEERS_PER_MSG = 64;
        const peerList = (msg.data as unknown[])
          .slice(0, MAX_PEERS_PER_MSG)
          .filter(
            (pp): pp is { host: string; port: number; nodeId: string } =>
              !!pp &&
              typeof pp === 'object' &&
              typeof (pp as { host?: unknown }).host === 'string' &&
              (pp as { host: string }).host.length <= 255 &&
              typeof (pp as { port?: unknown }).port === 'number' &&
              Number.isInteger((pp as { port: number }).port) &&
              (pp as { port: number }).port > 0 &&
              (pp as { port: number }).port <= 65535 &&
              typeof (pp as { nodeId?: unknown }).nodeId === 'string',
          );
        this.emit('peers:discovered', peerList);
        break;
      }
      case 'new_block': {
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        // No honest node sends a bigger candidate (core/block-size.ts), and an
        // honest relay passes on only a copy that fit, with the unread fields
        // stripped, so this counts against the sender.
        const bytes = rawBytes ?? Buffer.byteLength(JSON.stringify(msg), 'utf8');
        if (bytes > MAX_NEW_BLOCK_MESSAGE_BYTES) {
          this.recordInvalid(
            msg.publicKey,
            ws,
            'new_block',
            `candidate block message is ${bytes} bytes, more than ${MAX_NEW_BLOCK_MESSAGE_BYTES}`,
          );
          return;
        }
        // Digested, handed on and relayed without the fields nobody reads,
        // so they cannot make a padded copy of a real block.
        const data = withoutUnreadBlockFields(msg.data);
        // New unless this (hash, round, content) was already accepted: a junk
        // copy under a real block's hash and round does not shadow the real
        // copy, and a copy refused here is considered again when it comes
        // back (no refused set: the block producer's checks are cached, and
        // every delivering peer is recorded on the copy it holds).
        const variant = this.blockVariantOf(data);
        if (!variant || !this.blockVariantIsNew(variant)) return;
        // The third arg (publicKey) lets validators bind producer identity to
        // the cryptographic key, not just the spoofable senderId string. The
        // fourth relays the block onward: called only by a listener that
        // accepted it (BftBlockProducer, once a proposal names the block, or
        // for a block it holds a commit certificate for). Relaying everything
        // before anyone looked at it let one bad block cross the whole
        // network, every node passing it on. The fifth reports a copy that is
        // provably invalid (its contents are not what its hash commits to),
        // counted against the sender (recordInvalid).
        let relayed = false;
        const relay = () => {
          if (relayed) return;
          relayed = true;
          this.recordBlockVariant(variant);
          this.relayGossip('new_block', data, msg.senderId);
        };
        const reportInvalid = (reason: string) => this.recordInvalid(msg.publicKey, ws, 'new_block', reason);
        this.emit('block:received', data, msg.senderId, msg.publicKey, relay, reportInvalid);
        break;
      }
      case 'new_transaction': {
        // Gossiped payments, deduped on content (the id is derived from the
        // signature, so a junk body under a real id would otherwise block the
        // real one) and relayed once the node has recorded it as pending.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.gossipAfterAccept('new_transaction', 'transaction:received', msg, this.seenTx, 5000);
        break;
      }
      case 'new_account': {
        // Signed account registrations gossip to every node's QUEUE, same as
        // the operation lanes: the account comes to exist when a block
        // carrying it commits, never on receipt. Deduped on the whole
        // content: keyed on the signature string alone, a junk copy reusing a
        // real registration's signature blocked the real one. Relayed only
        // after the receiving handler checked the proof of work and the
        // signature and queued it (the relay callback).
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.gossipAfterAccept('new_account', 'account:received', msg, this.seenAccounts, 5000);
        break;
      }
      case 'new_miner_op': {
        // Same discipline as every operation lane: deduped on content,
        // relayed only once the handler verified and queued it.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.gossipAfterAccept('new_miner_op', 'miner_op:received', msg, this.seenMinerOps, 5000);
        break;
      }
      case 'new_court_op': {
        // Signed court operations go to every node's QUEUE and apply only at
        // block commit. Deduped on content and relayed only once the handler
        // checked the op in full (court/admission.ts) and queued it, so a peer
        // cannot use this node to spread operations that cannot apply.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.gossipAfterAccept('new_court_op', 'court_op:received', msg, this.seenCourtOps, 5000);
        break;
      }
      case 'new_panel_op': {
        // Signed panel operations (create / score) gossip to every node's QUEUE,
        // same as vouch/miner ops: they apply deterministically at block commit,
        // never on receipt. Authenticated, deduped on content, relayed once
        // the handler queued it.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.gossipAfterAccept('new_panel_op', 'panel_op:received', msg, this.seenPanelOps, 5000);
        break;
      }
      case 'new_tagging_op': {
        // Signed tagging operations (product/space register, supportive/ambient
        // tag submit) gossip to every node's QUEUE, same discipline: applied at
        // block commit, authenticated, deduped on content, relayed once the
        // handler queued it.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.gossipAfterAccept('new_tagging_op', 'tagging_op:received', msg, this.seenTaggingOps, 5000);
        break;
      }
      case 'new_param_change': {
        // An approved parameter change bundle. Deduped on content: keyed on
        // the proposal id alone, a junk bundle naming a real proposal's id
        // shadowed the real one, and it was relayed before anyone checked it.
        // The node checks the approvals before queueing it (node.ts), and
        // relays it only then.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        const change = msg.data as { proposalId?: unknown };
        if (typeof change?.proposalId !== 'string' || !change.proposalId) return;
        this.gossipAfterAccept('new_param_change', 'param_change:received', msg, this.seenParamChanges, 1000);
        break;
      }
      case 'new_evidence': {
        // Double-sign evidence. Deduped on content: keyed on the offense slot
        // alone, a forged pair for a validator's slot, relayed before anyone
        // checked it, shadowed the real evidence for that slot. The node
        // verifies both votes before queueing it (node.ts), and relays it
        // only then.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        const first = (msg.data as { first?: Record<string, unknown> })?.first;
        if (!first || typeof first !== 'object') return;
        this.gossipAfterAccept('new_evidence', 'evidence:received', msg, this.seenEvidence, 1000);
        break;
      }
      case 'new_vouch_op': {
        // Signed vouch operations gossip to every node's QUEUE (not applied on
        // receipt - they apply deterministically at block commit) so the next
        // proposer, whoever it is, includes them, instead of waiting for the
        // submitting node's own turn. Authenticated + deduped like the others.
        // Deduped on content, relayed once the handler verified and queued it.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.gossipAfterAccept('new_vouch_op', 'vouch_op:received', msg, this.seenVouchOps, 5000);
        break;
      }
      case 'get_blocks': {
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        // Request/response — never gossip-relayed.
        this.emit('blocks:requested', msg.data, ws);
        break;
      }
      case 'blocks': {
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        // Response to a get_blocks — point-to-point, never relayed.
        this.emit('blocks:received', msg.data, msg.senderId, msg.publicKey);
        break;
      }
      case 'proposal':
      case 'prevote':
      case 'precommit': {
        // Proposals and votes are checked by the consensus gate BEFORE they
        // are handed on or passed on (handleConsensusGossip). Deduped on the
        // whole normalized content, signature included: keyed on the slot
        // alone, a forged copy sent ahead of the real one made every node
        // drop the real one. A double-signer's two votes both get through
        // (they differ).
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        this.handleConsensusGossip(msg.type, msg, ws);
        break;
      }
      case 'ping': {
        // Answered only on a connection that completed a handshake (each pong
        // is signed); handshaken peers are rate limited per type.
        if (!this.isAuthenticatedSender(msg.publicKey, ws)) return;
        ws.send(createMessage('pong', null, this.nodeId, this.identity));
        break;
      }
      case 'pong': {
        const peer = this.peers.get(msg.senderId);
        if (peer && peer.info.publicKey === msg.publicKey) {
          peer.info.lastSeen = Math.floor(Date.now() / 1000);
        }
        break;
      }
    }
  }

  /**
   * Defense-in-depth checks for an incoming handshake:
   *   - signature verifies against embedded publicKey
   *   - timestamp is within the replay window
   *   - genesis hash matches ours
   *   - publicKey on the wrapping NetworkMessage matches the publicKey claimed in the Handshake
   *     (prevents a man-in-the-middle from rewrapping someone else's handshake)
   *   - publicKey is not banned
   *   - peer isn't us
   */
  private validateHandshake(hs: Handshake, envelopePublicKey: string, ws: WebSocket): boolean {
    if (!hs || typeof hs !== 'object') {
      ws.close(4000, 'malformed handshake');
      return false;
    }
    if (hs.publicKey !== envelopePublicKey) {
      ws.close(4001, 'handshake publicKey mismatch');
      return false;
    }
    if (hs.publicKey === this.identity.publicKey) {
      ws.close(4003, 'self-connection');
      return false;
    }
    if (this.isBanned(hs.publicKey)) {
      ws.close(4002, 'banned');
      return false;
    }
    if (!verifyHandshake(hs, { replayWindowSec: HANDSHAKE_REPLAY_WINDOW_SEC })) {
      ws.close(4001, 'invalid handshake signature or stale timestamp');
      return false;
    }
    // networkId mismatch check is checked BEFORE genesisHash because the
    // human-readable error message ("you're on testnet, I'm on mainnet") is
    // far more useful than "genesis hash 0xabc != 0xdef" when an operator
    // has misconfigured. Both must match — a mismatched networkId would
    // also produce a mismatched genesisHash, but the friendly error first.
    if (hs.networkId !== this.networkId) {
      ws.close(
        4001,
        `network mismatch: peer is on "${hs.networkId}", we are on "${this.networkId}"`,
      );
      return false;
    }
    if (hs.genesisHash !== this.genesisHash) {
      ws.close(4001, 'genesis hash mismatch');
      return false;
    }
    return true;
  }

  /**
   * For non-handshake messages, confirm the sender's publicKey matches a peer
   * we've already shaken hands with on this WebSocket. This prevents a peer
   * from impersonating someone else after the handshake.
   */
  private isAuthenticatedSender(publicKey: string, ws: WebSocket): boolean {
    for (const peer of this.peers.values()) {
      if (peer.ws === ws) {
        return peer.info.publicKey === publicKey;
      }
    }
    return false;
  }

  /** True once this socket belongs to a peer that completed a handshake. */
  private isAuthenticatedSocket(ws: WebSocket): boolean {
    for (const peer of this.peers.values()) {
      if (peer.ws === ws) return true;
    }
    return false;
  }

  private addPeer(hs: Handshake, host: string, port: number, ws: WebSocket): void {
    if (hs.publicKey === this.identity.publicKey) return; // don't add self

    // If a different connection already claims this nodeId with a different
    // publicKey, prefer the existing one (first-claim wins for a given nodeId
    // string within a session). The publicKey is the durable identity.
    const existing = this.peers.get(hs.nodeId);
    if (existing && existing.info.publicKey !== hs.publicKey) {
      ws.close(4004, 'nodeId already claimed by different key');
      return;
    }

    if (this.peers.size >= this.maxPeers && !this.peers.has(hs.nodeId)) return;

    // Close the socket we are about to replace.
    //
    // This map.set silently dropped the previous WebSocket: the entry was
    // overwritten but the old TCP connection stayed ESTABLISHED forever, so
    // every reconnect leaked one. Measured on a real two-machine network — 33
    // live connections between two nodes and still climbing — because discovery
    // redials a peer it cannot tell it is already connected to. An inbound peer
    // is recorded with its ephemeral source port (…:54073), which never matches
    // the configured seed address (…:9000), so maintainConnections' "already
    // connected" check misses every time.
    //
    // Fixing the redial itself needs the handshake to advertise a listen port,
    // which changes the signed bytes. Closing the replaced socket is the half
    // that stops the harm: it caps live connections at one per peer no matter
    // how often we redial.
    if (existing && existing.ws !== ws) {
      // Deterministic duplicate-connection tiebreak (audit #22).
      //
      // When two validators dial each other within one round trip, each ends up
      // with two sockets to the same peer: one it dialed, one it accepted. If
      // both sides just "keep the newer" they can close opposite sockets and
      // lose the peer entirely for a full reconnect interval. Instead both sides
      // agree to keep the connection DIALED BY THE LOWER PUBLIC KEY - a verdict
      // each computes identically from data it already has, so exactly one
      // socket survives on both ends.
      const iAmDialer = this.identity.publicKey < hs.publicKey;
      const newIsOutbound = this.outboundSockets.has(ws);
      const existingIsOutbound = this.outboundSockets.has(existing.ws);
      // The socket to KEEP is outbound-on-my-side iff I am the intended dialer.
      const keepOutbound = iAmDialer;
      let keepNew: boolean;
      if (newIsOutbound !== existingIsOutbound) {
        keepNew = newIsOutbound === keepOutbound;
      } else {
        // Same direction on both (unusual) - fall back to keeping the newer.
        keepNew = true;
      }
      if (keepNew) {
        try {
          existing.ws.close(4005, 'replaced by newer connection');
        } catch {
          /* already closing */
        }
      } else {
        // Keep the existing socket; drop the new one and do not re-register.
        try {
          ws.close(4005, 'duplicate connection; keeping existing');
        } catch {
          /* already closing */
        }
        return;
      }
    }

    // Handshake completed for this socket - clear its deadline (audit #19).
    const pendingTimer = this.pendingHandshakes.get(ws);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingHandshakes.delete(ws);
    }

    const isNew = !this.peers.has(hs.nodeId);
    this.peers.set(hs.nodeId, {
      info: {
        id: hs.nodeId,
        publicKey: hs.publicKey,
        host,
        port,
        lastSeen: Math.floor(Date.now() / 1000),
        status: 'connected',
        blockHeight: hs.blockHeight,
        version: hs.version,
      },
      ws,
    });
    // Log the mesh forming. Before this, whether two nodes had actually
    // connected was invisible, so a network that never peered looked identical
    // to one stuck in consensus.
    if (isNew) {
      logger.info(
        'p2p',
        `peer connected ${hs.nodeId.slice(0, 10)}… (${host}:${port}, height ${hs.blockHeight}); ${this.peers.size} peer(s) total`,
      );
    }
  }

  broadcast(type: NetworkMessage['type'], data: unknown, excludeId?: string): void {
    // Remember what we send, so a peer relaying it back is not news to us.
    this.markOwnGossip(type, data);
    const msg = createMessage(type, data, this.nodeId, this.identity);
    if (!this.fitsInMessage(msg, type)) return;
    for (const [id, peer] of this.peers) {
      if (id === excludeId) continue;
      if (peer.ws.readyState === WebSocket.OPEN) {
        peer.ws.send(msg);
      }
    }
  }

  /** Remember `key` in a bounded seen-set (oldest evicted at the cap). */
  private remember(set: Set<string>, key: string, cap: number): void {
    set.delete(key);
    set.add(key);
    if (set.size > cap) {
      const first = set.values().next().value;
      if (first !== undefined) set.delete(first);
    }
  }

  /** Content key for gossip de-duplication: a digest of the whole payload. */
  private contentKey(data: unknown): string | undefined {
    try {
      return contentDigest(data);
    } catch {
      return undefined; // unserializable: the handler will refuse it anyway
    }
  }

  /** Was `key` (type|peer|digest) refused recently? Expired entries are dropped. */
  private recentlyRefused(key: string): boolean {
    const until = this.refused.get(key);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.refused.delete(key);
    return false;
  }

  private noteRefused(key: string): void {
    this.refused.delete(key);
    this.refused.set(key, this.now() + PeerManager.REFUSED_TTL_MS);
    if (this.refused.size > PeerManager.MAX_REFUSED) {
      const oldest = this.refused.keys().next().value;
      if (oldest !== undefined) this.refused.delete(oldest);
    }
  }

  /**
   * Hand a gossiped item to its listener with a relay callback, and mark it
   * seen only when the listener accepts it (calls relay). An item nobody
   * accepted is remembered as refused for this peer only, briefly: a copy
   * from another peer, or from this one after REFUSED_TTL_MS, is considered
   * afresh. Marking items seen on arrival meant one passing local refusal (a
   * lagging node, a clock a little off) dropped every later copy for good, so
   * the item never reached this node's queue or anyone behind it.
   */
  private gossipAfterAccept(
    type: NetworkMessage['type'],
    event: string,
    msg: NetworkMessage,
    accepted: Set<string>,
    cap: number,
  ): void {
    const digest = this.contentKey(msg.data);
    const refusedKey = digest === undefined ? undefined : `${type}|${msg.publicKey}|${digest}`;
    if (digest !== undefined && accepted.has(digest)) return;
    if (refusedKey !== undefined && this.recentlyRefused(refusedKey)) return;
    let relayed = false;
    const relay: RelayFn = () => {
      if (relayed) return;
      relayed = true;
      if (digest !== undefined) this.remember(accepted, digest, cap);
      if (refusedKey !== undefined) this.refused.delete(refusedKey);
      this.relayGossip(type, msg.data, msg.senderId);
    };
    this.emit(event, msg.data, msg.senderId, msg.publicKey, relay);
    if (!relayed && refusedKey !== undefined) this.noteRefused(refusedKey);
  }

  /** The (hash, round tag, content digest) a gossiped candidate block is tracked under, or null if it has none. */
  private blockVariantOf(data: unknown): { hash: string; roundKey: string; digest: string } | null {
    const roundKey = blockDedupKey(data);
    if (roundKey === undefined) return null; // no hash: nothing anyone could stash or apply
    try {
      return { hash: (data as { hash: string }).hash, roundKey, digest: blockContentDigest(data) };
    } catch {
      return null;
    }
  }

  /**
   * True unless this candidate-block copy was already accepted, or accepting
   * it would pass the caps (MAX_ROUNDS_PER_BLOCK round tags per hash,
   * MAX_COPIES_PER_BLOCK_ROUND copies per round tag).
   */
  private blockVariantIsNew(v: { hash: string; roundKey: string; digest: string }): boolean {
    const rounds = this.blockVariants.get(v.hash);
    if (!rounds) return true;
    const copies = rounds.get(v.roundKey);
    if (!copies) return rounds.size < PeerManager.MAX_ROUNDS_PER_BLOCK;
    return !copies.has(v.digest) && copies.size < PeerManager.MAX_COPIES_PER_BLOCK_ROUND;
  }

  /** Record an accepted (or originated) candidate-block copy, within the caps. */
  private recordBlockVariant(v: { hash: string; roundKey: string; digest: string }): void {
    let rounds = this.blockVariants.get(v.hash);
    if (!rounds) {
      rounds = new Map();
      this.blockVariants.set(v.hash, rounds);
      if (this.blockVariants.size > PeerManager.MAX_BLOCK_HASHES_TRACKED) {
        const oldest = this.blockVariants.keys().next().value;
        if (oldest !== undefined) this.blockVariants.delete(oldest);
      }
    }
    let copies = rounds.get(v.roundKey);
    if (!copies) {
      if (rounds.size >= PeerManager.MAX_ROUNDS_PER_BLOCK) return;
      copies = new Set();
      rounds.set(v.roundKey, copies);
    }
    if (copies.size < PeerManager.MAX_COPIES_PER_BLOCK_ROUND) copies.add(v.digest);
  }

  /**
   * A proposal or vote from a handshaken peer. The relaying peer's token for
   * this type was taken in withinRate, before any work, so a peer cannot make
   * this node check junk without limit. Then:
   *
   *   - a copy already accepted: dropped, the token given back (honest peers
   *     each pass on every message once; duplicates are not their fault);
   *   - no gate installed: handed to listeners, never relayed;
   *   - refused by the gate: dropped, the token stays spent, and a provably
   *     invalid one counts toward disconnecting the peer (recordInvalid);
   *   - admitted: charged to the SIGNER's own budget instead (the token goes
   *     back to the relaying peer), marked seen, handed to listeners and
   *     passed on;
   *   - from a signer already over its budget here: dropped before any
   *     signature work, and the token goes back to the relaying peer too.
   *     Before, the relay kept paying, so a faulty validator signing many
   *     valid messages spent honest relays' own budgets (budgets on two
   *     nodes drift, so a relay passes on copies just past this node's), and
   *     their honest votes and proposals were then dropped at the rate check.
   *     Checked before the signature, so a refunded message costs this node
   *     nothing but the look-up; a message only claiming an over-budget
   *     signer's name is dropped the same way and costs that signer nothing.
   *
   * So an honest relay's budget is spent only on messages a node with
   * another view of the chain refused, never on junk (it does not pass junk
   * on) and never on a faulty validator's flood (that is the signer's budget).
   */
  private handleConsensusGossip(type: ConsensusMessageType, msg: NetworkMessage, ws: WebSocket): void {
    const event = `${type}:received`;
    const seen = type === 'proposal' ? this.seenProposals : this.seenVotes;
    const cap = type === 'proposal' ? 1000 : 5000;
    const rawKey = this.contentKey(msg.data);
    if (rawKey !== undefined && seen.has(rawKey)) {
      this.refundToken(msg.publicKey, type);
      return;
    }
    const gate = this.consensusAdmission;
    if (!gate) {
      this.emit(event, msg.data, msg.senderId, msg.publicKey);
      return;
    }
    const claimed = claimedConsensusSigner(type, msg.data);
    if (claimed !== null && this.signerOverBudget(`${claimed}|${type}`, this.signerRates[type])) {
      this.refundToken(msg.publicKey, type);
      return;
    }
    const verdict = gate.check(type, msg.data);
    if (!verdict.ok) {
      if (verdict.invalid) this.recordInvalid(msg.publicKey, ws, type, verdict.reason);
      return;
    }
    const key = this.contentKey(verdict.message);
    if (key !== undefined && key !== rawKey && seen.has(key)) {
      this.refundToken(msg.publicKey, type);
      return;
    }
    if (!this.takeToken(this.signerBuckets, `${verdict.signer}|${type}`, this.signerRates[type])) {
      this.refundToken(msg.publicKey, type);
      return;
    }
    this.refundToken(msg.publicKey, type);
    if (key !== undefined) this.remember(seen, key, cap);
    this.emit(event, verdict.message, msg.senderId, msg.publicKey);
    this.relayGossip(type, verdict.message, msg.senderId);
  }

  /**
   * Count a provably invalid message against the peer that sent it: a
   * malformed consensus message or one with a bad signature on a validator's
   * name, or a candidate block whose contents are not the ones its hash
   * commits to (reported by the block producer). Each is invalid on every
   * honest node's view, and no honest peer relays one (items are relayed only
   * once accepted), so past invalidMessageLimit in a minute the peer is
   * disconnected: no ban, it may reconnect, but it has to handshake again.
   * Never for anything that depends on this node's view (heights, validator
   * set, clock): those are refused without a strike.
   */
  private recordInvalid(publicKey: string, ws: WebSocket, type: string, reason: string): void {
    const now = this.now();
    let s = this.invalidStrikes.get(publicKey);
    if (!s || now - s.since > PeerManager.INVALID_WINDOW_MS) {
      s = { count: 0, since: now };
      this.invalidStrikes.delete(publicKey);
      this.invalidStrikes.set(publicKey, s);
      if (this.invalidStrikes.size > 10_000) {
        const oldest = this.invalidStrikes.keys().next().value;
        if (oldest !== undefined) this.invalidStrikes.delete(oldest);
      }
    }
    s.count++;
    if (s.count < this.invalidMessageLimit) return;
    this.invalidStrikes.delete(publicKey);
    logger.warn(
      'p2p',
      `disconnecting ${publicKey.slice(0, 10)}…: ${s.count} invalid messages in a minute (last: ${type}, ${reason})`,
    );
    for (const [id, peer] of this.peers) {
      if (peer.info.publicKey !== publicKey) continue;
      peer.info.status = 'disconnected';
      this.peers.delete(id);
      this.emit('peer:disconnected', peer.info);
      if (peer.ws !== ws) {
        try {
          peer.ws.close(4008, 'too many invalid messages');
        } catch {
          /* already closing */
        }
      }
    }
    try {
      ws.close(4008, 'too many invalid messages');
    } catch {
      /* already closing */
    }
    this.emit('peer:dropped', { publicKey, reason });
  }

  /** Mark gossip this node originates as seen (see broadcast). */
  private markOwnGossip(type: NetworkMessage['type'], data: unknown): void {
    const key = (): string | undefined => this.contentKey(data);
    const mark = (set: Set<string>, cap: number) => {
      const k = key();
      if (k !== undefined) this.remember(set, k, cap);
    };
    switch (type) {
      case 'new_block': {
        const v = this.blockVariantOf(data);
        if (v) this.recordBlockVariant(v);
        return;
      }
      case 'new_transaction':
        return mark(this.seenTx, 5000);
      case 'new_account':
        return mark(this.seenAccounts, 5000);
      case 'new_miner_op':
        return mark(this.seenMinerOps, 5000);
      case 'new_panel_op':
        return mark(this.seenPanelOps, 5000);
      case 'new_tagging_op':
        return mark(this.seenTaggingOps, 5000);
      case 'new_court_op':
        return mark(this.seenCourtOps, 5000);
      case 'new_vouch_op':
        return mark(this.seenVouchOps, 5000);
      case 'new_param_change':
        return mark(this.seenParamChanges, 1000);
      case 'new_evidence':
        return mark(this.seenEvidence, 1000);
      case 'proposal':
        return mark(this.seenProposals, 1000);
      case 'prevote':
      case 'precommit':
        return mark(this.seenVotes, 5000);
      default:
        return;
    }
  }

  /** Take one token from `map[key]` (a token bucket at `rate`); false when it is empty. */
  private takeToken(map: Map<string, { tokens: number; at: number }>, key: string, rate: GossipRate): boolean {
    const now = this.now();
    let b = map.get(key);
    if (!b) {
      if (map.size >= 10_000) map.clear();
      b = { tokens: rate.burst, at: now };
      map.set(key, b);
    } else {
      b.tokens = Math.min(rate.burst, b.tokens + ((now - b.at) / 1000) * rate.perSec);
      b.at = now;
    }
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /** Is this signer's bucket (`signer|type`) empty right now? A look only: nothing is taken or created. */
  private signerOverBudget(key: string, rate: GossipRate): boolean {
    const b = this.signerBuckets.get(key);
    if (!b) return false;
    const tokens = Math.min(rate.burst, b.tokens + ((this.now() - b.at) / 1000) * rate.perSec);
    return tokens < 1;
  }

  /** Give back the token withinRate took for this peer and type. */
  private refundToken(publicKey: string, type: NetworkMessage['type']): void {
    const rate = this.gossipRates[type];
    const b = this.buckets.get(`${publicKey}|${type}`);
    if (rate && b) b.tokens = Math.min(rate.burst, b.tokens + 1);
  }

  /**
   * Take one token from the sender's bucket for this message type. False (drop
   * the message) when the bucket is empty. Only handshaken senders on their
   * own socket get a bucket, so strangers cannot grow the table; their
   * messages are refused by the per-type authentication check anyway.
   */
  private withinRate(msg: NetworkMessage, ws: WebSocket): boolean {
    const rate = this.gossipRates[msg.type];
    if (!rate) return true;
    if (!this.isAuthenticatedSender(msg.publicKey, ws)) return true;
    if (this.takeToken(this.buckets, `${msg.publicKey}|${msg.type}`, rate)) return true;
    if (this.rateDropsLogged < 20) {
      this.rateDropsLogged++;
      logger.warn('p2p', `dropping ${msg.type} from ${msg.senderId.slice(0, 10)}…: over its rate limit`);
    }
    return false;
  }

  /**
   * Re-broadcast an incoming gossip payload to every peer EXCEPT the
   * one that just sent it. The new envelope is signed under our own
   * key (so the immediate hop is authenticated by US); the inner
   * payload (block hash, vote signature, etc.) keeps its original
   * sender's signature so verifiers downstream can still authenticate
   * the original signer.
   *
   * This is what lets messages traverse a star topology (each node
   * connected to a few seeds) instead of requiring full mesh.
   */
  private relayGossip(
    type: NetworkMessage['type'],
    data: unknown,
    senderId: string,
  ): void {
    this.broadcast(type, data, senderId);
  }

  sendTo(nodeId: string, type: NetworkMessage['type'], data: unknown): void {
    const peer = this.peers.get(nodeId);
    if (peer && peer.ws.readyState === WebSocket.OPEN) {
      const msg = createMessage(type, data, this.nodeId, this.identity);
      if (this.fitsInMessage(msg, type)) peer.ws.send(msg);
    }
  }

  sendToWs(ws: WebSocket, type: NetworkMessage['type'], data: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      const msg = createMessage(type, data, this.nodeId, this.identity);
      if (this.fitsInMessage(msg, type)) ws.send(msg);
    }
  }

  /**
   * False (and logged) for a message over MAX_MESSAGE_BYTES. Every peer
   * closes a socket that delivers one, so sending it would only cut this
   * node off from its peers.
   */
  private fitsInMessage(msg: string, type: NetworkMessage['type']): boolean {
    const bytes = Buffer.byteLength(msg, 'utf8');
    if (bytes <= MAX_MESSAGE_BYTES) return true;
    logger.warn('p2p', `not sending ${type}: ${bytes} bytes, over the ${MAX_MESSAGE_BYTES}-byte message limit`);
    return false;
  }

  /**
   * Peers we advertise to others during peer exchange.
   *
   * Filtered to dialable addresses. A peer that connected TO us is recorded
   * with port 0 (we know its source port, not its listen port), and gossiping
   * that would hand every other node an address it can only fail to dial —
   * one bad entry propagating across the whole mesh.
   */
  getPeerList(): Array<{ host: string; port: number; nodeId: string; publicKey: string }> {
    return Array.from(this.peers.values())
      .filter((p) => p.info.status === 'connected' && isDialable(p.info.host, p.info.port))
      .map((p) => ({
        host: p.info.host,
        port: p.info.port,
        nodeId: p.info.id,
        publicKey: p.info.publicKey,
      }));
  }

  getConnectedPeers(): PeerInfo[] {
    return Array.from(this.peers.values())
      .filter((p) => p.info.status === 'connected')
      .map((p) => p.info);
  }

  getPeerCount(): number {
    return this.getConnectedPeers().length;
  }

  requestPeers(): void {
    this.broadcast('get_peers', null);
  }

  getNodeId(): string {
    return this.nodeId;
  }

  getPublicKey(): string {
    return this.identity.publicKey;
  }

  disconnectAll(): void {
    for (const [, peer] of this.peers) {
      peer.ws.close();
    }
    this.peers.clear();
  }
}
