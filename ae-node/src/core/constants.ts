// HARDCODED protocol constants. Cannot change without a hard fork.
// All point values stored as integer * PRECISION (8 decimal places, like BTC satoshis).

export const PRECISION = 100_000_000n; // 10^8 - one point = 100,000,000 base units

// Daily allocations (in base units)
export const DAILY_ACTIVE_POINTS = 144_000_000_000n;       // 1,440.00000000 points
export const DAILY_SUPPORTIVE_POINTS = 14_400_000_000n;     // 144.00000000 points
export const DAILY_AMBIENT_POINTS = 1_440_000_000n;          // 14.40000000 points

// Target earned balance per participant (for rebase)
// One year of daily allocations: 365 × 1,440 = 525,600
export const TARGET_EARNED_PER_PERSON = 52_560_000_000_000n;  // 525,600.00000000 points

// Transaction fee in basis points (50 = 0.50%)
export const TRANSACTION_FEE_RATE = 50n;
export const FEE_DENOMINATOR = 10_000n;

// Ambient points climb a space hierarchy (room, building, city, state, ...)
// and each level above the room takes its collection cut out of the level
// below it. This is how many levels ABOVE the tagged space can take a cut.
//
// Why 8: the deepest real-world chain we can name is room, floor, building,
// block or campus, neighbourhood, city, county or region, state or province,
// nation. That is 8 levels above the room. Anything deeper is either a mistake
// or someone stacking empty spaces to skim a cut at every level.
//
// Why a cap at all: the walk runs for every ambient tag on every node at the
// day boundary, so it must be bounded. Beyond the cap the walk stops climbing
// and higher levels get nothing from that tag. The cap also guarantees the walk
// ends even if the spaces table ever held a loop.
//
// Why a constant and not a governed parameter: changing it changes who gets
// paid, so every node must use the same value at every height. A constant
// moves with the code version. A parameter would need an activation height.
export const MAX_SPACE_HIERARCHY_ANCESTORS = 8;

// Protocol rules (boolean constants)
export const POINTS_EXPIRE_DAILY = true;
export const ONLY_INDIVIDUALS_RECEIVE_ALLOCATIONS = true;
export const EARNED_POINTS_SAVEABLE_WITHOUT_LIMIT = true;
