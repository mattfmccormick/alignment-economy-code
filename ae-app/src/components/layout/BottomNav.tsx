import { NavLink } from 'react-router-dom';
import { walletItems } from './nav';

const ICONS: Record<string, string> = {
  '/': '◉',
  '/send': '↗',
  '/receive': '↙',
  '/tag': '⬡',
  '/people': '⚇',
  '/more': '⋯',
};

/** The tabs along the bottom of a phone. A computer screen has the sidebar instead. */
export function BottomNav({ personal = null }: { personal?: boolean | null }) {
  return (
    <nav className="fixed bottom-0 left-0 right-0 bg-navy border-t border-navy-light lg:hidden" aria-label="Tabs">
      <div className="max-w-lg mx-auto flex justify-around">
        {walletItems(personal).map((tab) => (
          <NavLink
            key={tab.to}
            to={tab.to}
            end={tab.end}
            className={({ isActive }) =>
              `flex flex-col items-center py-2 px-2 text-xs whitespace-nowrap transition-colors ${
                isActive ? 'text-teal' : 'text-gray-400 hover:text-gray-200'
              }`
            }
          >
            <span className="text-lg mb-0.5">{ICONS[tab.to]}</span>
            <span>{tab.label}</span>
          </NavLink>
        ))}
      </div>
    </nav>
  );
}
