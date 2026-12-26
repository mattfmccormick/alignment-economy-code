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
import { Verify } from './pages/Verify';
import { More } from './pages/More';
import { History } from './pages/History';
import { Network } from './pages/Network';
import { BlockDetail } from './pages/BlockDetail';
import { Court } from './pages/Court';
import { CaseDetail } from './pages/CaseDetail';
import { TransactionDetail } from './pages/TransactionDetail';
import { Contacts } from './pages/Contacts';
import { Recurring } from './pages/Recurring';
import { Receive } from './pages/Receive';
import { ConfirmInPerson } from './pages/ConfirmInPerson';
import { ShareHistory } from './pages/ShareHistory';
import { BalanceHistory } from './pages/BalanceHistory';
import { Flags } from './pages/Flags';
import { FlagDetail } from './pages/FlagDetail';
import { FlagAccount } from './pages/FlagAccount';
import { ConfirmMeeting } from './pages/ConfirmMeeting';
import { CloseAccount } from './pages/CloseAccount';
import { MiningLayout } from './components/layout/MiningLayout';
import BecomeMiner from './pages/mining/BecomeMiner';
import MiningDashboard from './pages/mining/Dashboard';
import Reviews from './pages/mining/Reviews';
import Checks from './pages/mining/Checks';
import Accounts from './pages/mining/Accounts';
import AccountReport from './pages/mining/AccountReport';
import Compare from './pages/mining/Compare';
import Leads from './pages/mining/Leads';
import Income from './pages/mining/Income';
import MiningCourt from './pages/mining/Court';
import MiningCaseDetail from './pages/mining/CaseDetail';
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
          <Route path="/receive/in-person" element={<ConfirmInPerson />} />
          <Route path="/tag" element={<Tag />} />
          <Route path="/verify" element={<Verify />} />
          <Route path="/more" element={<More />} />
          <Route path="/history" element={<History />} />
          <Route path="/network" element={<Network />} />
          <Route path="/block/:number" element={<BlockDetail />} />
          <Route path="/court" element={<Court />} />
          <Route path="/court/:id" element={<CaseDetail />} />
          <Route path="/flags" element={<Flags />} />
          <Route path="/flags/new" element={<FlagAccount />} />
          <Route path="/flags/:id" element={<FlagDetail />} />
          <Route path="/meeting" element={<ConfirmMeeting />} />
          <Route path="/close-account" element={<CloseAccount />} />
          <Route path="/tx/:id" element={<TransactionDetail />} />
          <Route path="/contacts" element={<Contacts />} />
          <Route path="/recurring" element={<Recurring />} />
          {/* Mining: for miners only (MiningLayout sends anyone else to Become a miner). */}
          <Route path="/mining/join" element={<BecomeMiner />} />
          <Route element={<MiningLayout />}>
            <Route path="/mining" element={<MiningDashboard />} />
            <Route path="/mining/reviews" element={<Reviews />} />
            <Route path="/mining/checks" element={<Checks />} />
            <Route path="/mining/accounts" element={<Accounts />} />
            <Route path="/mining/accounts/:id/report" element={<AccountReport />} />
            <Route path="/mining/compare/:a" element={<Compare />} />
            <Route path="/mining/compare/:a/:b" element={<Compare />} />
            <Route path="/mining/leads" element={<Leads />} />
            <Route path="/mining/income" element={<Income />} />
            <Route path="/mining/court" element={<MiningCourt />} />
            <Route path="/mining/court/:id" element={<MiningCaseDetail />} />
            <Route path="/mining/*" element={<Navigate to="/mining" replace />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </HashRouter>
  );
}
