// The places in the app, for the sidebar (computer screens), the bottom tabs
// (phones) and the Mining menu. One list, so they never disagree.

export interface NavItem {
  to: string;
  label: string;
  /** Only this exact address lights the item (not the pages under it). */
  end?: boolean;
}

/**
 * The wallet's places. Tag and Prove Human are for a person's account: a
 * company, government or AI account gets no daily, supportive or ambient points
 * and has nothing to prove. `personal` is null while the account is loading;
 * they show then, as before.
 */
export function walletItems(personal: boolean | null): NavItem[] {
  const all: NavItem[] = [
    { to: '/', label: 'Wallet', end: true },
    { to: '/send', label: 'Send' },
    { to: '/receive', label: 'Receive' },
    { to: '/tag', label: 'Tag' },
    { to: '/verify', label: 'Prove Human' },
    { to: '/more', label: 'More' },
  ];
  return personal === false ? all.filter((i) => i.to !== '/tag' && i.to !== '/verify') : all;
}

/**
 * The Mining pages. Before the network switches to the proof-of-human rules,
 * miners review people and sit on court juries; after it, My checks and Flags
 * take the court's place, and the court stays readable as Old court cases.
 */
export function miningItems(humanRules: boolean): NavItem[] {
  const dashboard: NavItem = { to: '/mining', label: 'Dashboard', end: true };
  const reviews: NavItem = { to: '/mining/reviews', label: 'Reviews' };
  const rest: NavItem[] = [
    { to: '/mining/accounts', label: 'All accounts' },
    { to: '/mining/leads', label: 'Leads' },
    { to: '/mining/income', label: 'Income' },
  ];
  if (!humanRules) return [dashboard, reviews, { to: '/mining/court', label: 'Court' }, ...rest];
  return [
    dashboard,
    { to: '/mining/checks', label: 'My checks' },
    reviews,
    { to: '/flags', label: 'Flags' },
    ...rest,
    { to: '/mining/court', label: 'Old court cases' },
  ];
}

/** Where Become a miner lives. */
export const JOIN_PATH = '/mining/join';
