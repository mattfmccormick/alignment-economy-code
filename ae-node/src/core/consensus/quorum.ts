// How many of the validators on duty must agree to a block.
//
//   tolerated faults   f(n) = floor((n - 1) / 3)
//   quorum             q(n) = floor((n + f(n)) / 2) + 1
//
//     on duty    1  2  3  4  5  6  7  8  9  10
//     needed     1  2  2  3  4  4  5  6  6   7
//     may be out 0  0  1  1  1  2  2  2  3   3
//
// Why this is safe. With at most f(n) validators cheating, any two groups of
// q(n) share at least one that is not (2q - n > f), so two different blocks can
// never both be agreed on at one height. And the n - f honest ones are enough
// on their own (q <= n - f), so cheaters cannot stop the chain by keeping
// quiet. Both are what Tendermint's proofs ask of a quorum.
//
// Until December 2026 this was "more than two thirds", floor(2n/3) + 1. That is
// the same number except where n divides by three, where it asks for one more
// than the proofs need: three of three, so that one computer out of three going
// off stopped the whole network. With three on duty f is 0 either way: three
// computers cannot prove a block against a cheat among them, whatever the
// quorum (the fourth one can). What changes is that one of them may now be off.

/** How many faulty validators a set of `n` tolerates. */
export function faultsTolerated(n: number): number {
  return n <= 0 ? 0 : Math.floor((n - 1) / 3);
}

/** How many of `n` validators must sign for a block to commit (0 for an empty set). */
export function quorumOf(n: number): number {
  return n <= 0 ? 0 : Math.floor((n + faultsTolerated(n)) / 2) + 1;
}
