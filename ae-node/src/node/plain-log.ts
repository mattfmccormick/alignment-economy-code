// The node's window in plain English, for people who run it at home
// (AE_LOG_STYLE=plain, set by scripts/home-network.ps1).
//
// The log is written for whoever looks for a fault: one JSON object per line,
// with rounds and locks. Somebody who only wants to know whether their computer
// is doing its part cannot tell that from it. This says the same things in
// everyday words, one line per block, and leaves the inner workings out.
//
// Nothing that went wrong is left out: a warning or an error there are no
// words for here is shown as it is. The same one is shown once a minute.

type Level = 'debug' | 'info' | 'warn' | 'error';

const REPEAT_MS = 60_000;
/** While catching up, a line at most this often: there can be thousands of blocks. */
const CATCH_UP_MS = 2_000;

const count = (n: string | number, one: string, many = `${one}s`): string => `${n} ${Number(n) === 1 ? one : many}`;
const connected = (n: string): string => (Number(n) === 0 ? 'Not connected to any other computer' : `Connected to ${count(n, 'other computer')}`);

/** What the window shows for a message of this kind. Null: nothing. */
type Rule = [tag: string, pattern: RegExp, say: (m: RegExpExecArray) => string | null];

const RULES: Rule[] = [
  ['blocks', /^BFT committed block (\d+) \((\d+) txs\)/, (m) => `Block ${m[1]} added (${count(m[2], 'payment')})`],
  ['p2p', /^peer connected .*; (\d+) peer\(s\) total/, (m) => connected(m[1])],
  ['p2p', /^peer disconnected .*; (\d+) peer\(s\) left/, (m) => `A computer left. ${connected(m[1])}`],
  // The dial that failed says so twice: why, and that it is over.
  ['p2p', /^outbound connect (?:error to|threw for) (.+):\d+: /, (m) => `Cannot reach the computer at ${m[1]} yet. Still trying`],
  ['p2p', /^outbound connect to .* closed before handshake \(code=1006/, () => null],
  ['bft', /^round FAILED h=(\d+) /, (m) => `Block ${m[1]} is taking longer than usual. Trying again`],
  ['bft', /^PAUSED at h=\d+ r=\d+: (\d+) of (\d+) validators are taking part and (\d+) are needed/, (m) =>
    `The network is paused: ${m[1]} of the ${count(m[2], 'computer')} that sign blocks ${m[1] === '1' ? 'is' : 'are'} here, and it takes ${m[3]}. It goes on by itself when more are back`],
  ['bft', /enough validators are here now; going on/, () => 'Enough computers are back. Going on'],
  ['bft', /^Block \d+: .* (\d+) voting\.$/, (m) => `${count(m[1], 'computer')} ${m[1] === '1' ? 'signs' : 'sign'} blocks now`],
  ['duty', /^This computer keeps the record now/, () => 'This computer signs blocks now'],
  ['duty', /^This computer stands by/, () => 'This computer stands by: it checks every block, and takes over when the one signing is shut down'],
  ['duty', /^This computer fetches the blocks it missed/, () => 'Catching up on the blocks this computer missed'],
  ['duty', /^This computer is ready and asks to go on duty/, () => 'Ready to sign blocks. Waiting for the others to let this computer in'],
  ['accounts', /^(\d+) account registration\(s\) committed/, (m) => `${count(m[1], 'new account')} added`],
  ['node', /^=+$|^Node ID: /, () => null],
  ['node', /^Node fully started/, () => 'The node is running. Keep this window open'],
  ['node', /^Shutdown complete/, () => 'Stopped. You can close this window'],
  ['db', /^Database initialized at block (\d+)/, (m) => `Going on from block ${m[1]}`],
];

/** Info lines without a rule are shown only from here: they are written for people already. */
const SHOWN = new Set(['node', 'duty']);

export class PlainLog {
  /** The newest block, for the window's title. */
  block: number | null = null;
  private readonly lastShown = new Map<string, number>();
  private caughtUpShownAt = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The line to show for this message, or null for none. `detail`: the error that came with it. */
  line(level: Level, tag: string, msg: string, detail?: string): string | null {
    const synced = tag === 'blocks' ? /^Synced historical block (\d+) /.exec(msg) : null;
    if (synced) {
      this.block = Number(synced[1]);
      if (this.now() - this.caughtUpShownAt < CATCH_UP_MS) return null;
      this.caughtUpShownAt = this.now();
      return this.stamp(`Catching up: at block ${synced[1]}`);
    }
    for (const [ruleTag, pattern, say] of RULES) {
      const m = ruleTag === tag ? pattern.exec(msg) : null;
      if (!m) continue;
      const text = say(m);
      if (text === null) return null;
      if (tag === 'blocks') this.block = Number(m[1]);
      return level === 'warn' && this.repeated(text) ? null : this.stamp(text);
    }
    if (level === 'warn' || level === 'error') {
      const text = `${level === 'error' ? 'PROBLEM' : 'Note'}: ${msg}${detail ? `: ${detail}` : ''}`;
      return this.repeated(text) ? null : this.stamp(text);
    }
    return SHOWN.has(tag) ? this.stamp(msg) : null;
  }

  get title(): string {
    return `Node${this.block === null ? '' : ` - block ${this.block}`} - press Ctrl+C here before you turn this computer off`;
  }

  private stamp(text: string): string {
    return `${new Date(this.now()).toLocaleTimeString('en-US').padStart(11)}  ${text}`;
  }

  private repeated(text: string): boolean {
    const now = this.now();
    // (An entry from the future: the clock was put back since.)
    for (const [key, at] of this.lastShown) if (now - at >= REPEAT_MS || at > now) this.lastShown.delete(key);
    if (this.lastShown.has(text)) return true;
    this.lastShown.set(text, now);
    return false;
  }
}
