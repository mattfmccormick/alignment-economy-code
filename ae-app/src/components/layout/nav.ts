// The places in the app, for the sidebar (computer screens), the bottom tabs
// (phones) and the Mining menu. One list, so they never disagree.

export interface NavItem {
  to: string;
  label: string;
  /** Only this exact address lights the item (not the pages under it). */
  end?: boolean;
}

/**
 * The wallet's places. Tag is for a person's account: a company, government
 * or AI account gets no daily, supportive or ambient points. People (who you
 * added, how you joined, flags) is for everyone: a business can see how it
 * joined even though it adds nobody. `personal` is null while the account is
 * loading; Tag shows then, as before.
 */
export function walletItems(personal: boolean | null): NavItem[] {
  const all: NavItem[] = [
    { to: '/', label: 'Wallet', end: true },
    { to: '/send', label: 'Send' },
    { to: '/receive', label: 'Receive' },
    { to: '/tag', label: 'Tag' },
    { to: '/people', label: 'People' },
    { to: '/more', label: 'More' },
  ];
  return personal === false ? all.filter((i) => i.to !== '/tag') : all;
}

/** The Mining pages. */
export function miningItems(): NavItem[] {
  return [
    { to: '/mining', label: 'Dashboard', end: true },
    { to: '/mining/accounts', label: 'All accounts' },
    { to: '/mining/leads', label: 'Leads' },
    { to: '/mining/income', label: 'Income' },
  ];
}

/** Where Become a miner lives. */
export const JOIN_PATH = '/mining/join';
