// HashRouter (not BrowserRouter) is critical here. In a packaged Electron
// build the app loads from file:///.../app.asar/dist/index.html. BrowserRouter
// reads window.location.pathname, which would be the absolute file path, not
// any of our configured routes — so React Router falls through to the *
// catch-all and the page renders blank. HashRouter uses #/path fragments,
// which are protocol-agnostic and work the same in dev (vite at localhost)
// and production (Electron file://).
import { useState } from 'react';
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { hasWallet, isWalletEncrypted, isWalletUnlocked } from './lib/keys';
import { AppShell } from './components/layout/AppShell';
import { UnlockGate } from './components/UnlockGate';
import { Onboarding } from './pages/Onboarding';
import { Wallet } from './pages/Wallet';
import { Send } from './pages/Send';
import { Tag } from './pages/Tag';
import { More } from './pages/More';
import { History } from './pages/History';
import { Network } from './pages/Network';
import { BlockDetail } from './pages/BlockDetail';
import { TransactionDetail } from './pages/TransactionDetail';
import { Contacts } from './pages/Contacts';
import { Recurring } from './pages/Recurring';
import { Receive } from './pages/Receive';
import { ShareHistory } from './pages/ShareHistory';
import { BalanceHistory } from './pages/BalanceHistory';
import { FlagAccount } from './pages/FlagAccount';
import { People } from './pages/People';
import { PeopleCase } from './pages/PeopleCase';
import { MiningLayout } from './components/layout/MiningLayout';
import BecomeMiner from './pages/mining/BecomeMiner';
import MiningDashboard from './pages/mining/Dashboard';
import Accounts from './pages/mining/Accounts';
import AccountReport from './pages/mining/AccountReport';
import Leads from './pages/mining/Leads';
import Income from './pages/mining/Income';
import { KeyFileSignIn } from './pages/KeyFileSignIn';

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  // Bump on unlock so this re-renders and re-reads the (module-level) session.
  const [, force] = useState(0);
  if (!hasWallet()) return <Navigate to="/onboarding" replace />;
  if (isWalletEncrypted() && !isWalletUnlocked()) {
    return <UnlockGate onUnlocked={() => force((n) => n + 1)} />;
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/onboarding" element={<Onboarding />} />
        <Route path="/sign-in/key-file" element={<KeyFileSignIn />} />
        <Route
          element={
            <ProtectedRoute>
              <AppShell />
            </ProtectedRoute>
          }
        >
          <Route path="/" element={<Wallet />} />
          <Route path="/share" element={<ShareHistory />} />
          <Route path="/balance" element={<BalanceHistory />} />
          <Route path="/send" element={<Send />} />
          <Route path="/receive" element={<Receive />} />
          <Route path="/tag" element={<Tag />} />
          <Route path="/people" element={<People />} />
          <Route path="/people/cases/:id" element={<PeopleCase />} />
          {/* Proving human, the court and flag pages gave way to People (the add chain). */}
          <Route path="/verify" element={<Navigate to="/people" replace />} />
          <Route path="/more" element={<More />} />
          <Route path="/history" element={<History />} />
          <Route path="/network" element={<Network />} />
          <Route path="/block/:number" element={<BlockDetail />} />
          <Route path="/flags/new" element={<FlagAccount />} />
          <Route path="/flags/*" element={<Navigate to="/people" replace />} />
          <Route path="/flags" element={<Navigate to="/people" replace />} />
          <Route path="/court/*" element={<Navigate to="/people" replace />} />
          <Route path="/meeting" element={<Navigate to="/people" replace />} />
          <Route path="/close-account" element={<Navigate to="/people" replace />} />
          <Route path="/tx/:id" element={<TransactionDetail />} />
          <Route path="/contacts" element={<Contacts />} />
          <Route path="/recurring" element={<Recurring />} />
          {/* Mining: for miners only (MiningLayout sends anyone else to Become a miner). */}
          <Route path="/mining/join" element={<BecomeMiner />} />
          <Route element={<MiningLayout />}>
            <Route path="/mining" element={<MiningDashboard />} />
            <Route path="/mining/accounts" element={<Accounts />} />
            <Route path="/mining/accounts/:id/report" element={<AccountReport />} />
            <Route path="/mining/leads" element={<Leads />} />
            <Route path="/mining/income" element={<Income />} />
            <Route path="/mining/*" element={<Navigate to="/mining" replace />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </HashRouter>
  );
}
