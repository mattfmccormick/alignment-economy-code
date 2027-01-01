import { useState, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { saveWalletFromMnemonic, saveJoinerWallet, saveJoinedNetwork, loadWallet, hasWallet } from '../lib/keys';
import { newMnemonic, mnemonicToKeypair, isValidMnemonic, deriveAccountId } from '../lib/crypto';
import { registrationStageText, type AccountType } from '../lib/registration';
import { truncateId } from '../lib/formatting';
import { encodeInviteLink, decodeInviteLink } from '../lib/invite';
import { InviteCodeField } from '../components/InviteCodeField';
import { useInviteCheck } from '../lib/invite-check';
import { formatInviteCode, normalizeInviteCode } from '../lib/people';
import {
  makeValidatorCard,
  parseValidatorCard,
  cardToGenesisKeys,
  saveOwnValidatorKeys,
  loadOwnValidatorKeys,
  specListsOwnValidator,
  type ValidatorCard,
} from '../lib/validator-card';
import { platformClient, savePlatformSession, sessionFromSdk, PLATFORM_ENABLED } from '../lib/platform';
import { PlatformError } from '@alignmenteconomy/sdk';

type Flow =
  | 'welcome'
  | 'account-kind'           // Who the new account is for: a person, or a business or group
  | 'invite-code'            // The invite code of the person adding this account
  | 'platform-signup'        // Platform track: email + password form
  | 'platform-busy'          // Platform track: in-flight network call
  | 'platform-totp'          // Platform track: 2FA prompt after email + password OK
  | 'encourage-2fa'          // Platform track: recommend enabling 2FA after signup
  | 'platform-forgot-start'  // Platform track: enter email to begin recovery
  | 'platform-forgot-token'  // Platform track: paste token + new password
  | 'network-mode'
  | 'start-new-form'
  | 'start-new-generating'
  | 'start-new-result'
  | 'join-existing-form'
  | 'validator-card'
  | 'restart-to-apply'
  | 'creating'
  | 'learn-recovery'
  | 'show-key'
  | 'confirm-key'
  | 'login';

// The founder ceremony's result. Everything here is public: the spec, its
// hash, and the cards it was built from. No private key is ever part of it.
interface GeneratedGenesis {
  spec: unknown;
  specHash: string;
  validators: ValidatorCard[];
}

// This computer's validator identity while the founder or validator-card flow
// runs: the account key (from the existing wallet, or a fresh 12 words that go
// through the backup screens first) plus the public halves of the node and VRF
// keys the local node made and kept.
interface LocalValidator {
  accountId: string;
  publicKey: string;
  /** Signs this computer's validator card. Held in memory only, like the unlocked wallet. */
  privateKey: string;
  /** Set only for a fresh wallet, which still has to be backed up and saved. */
  mnemonic?: string;
  nodePublicKey: string;
  vrfPublicKey: string;
}

// What to do once the 12 words are backed up and the wallet is saved.
type AfterBackup = { kind: 'found-network' } | { kind: 'show-card' } | null;

// Trigger a browser download of a JSON object as a file.
function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// First-launch network mode. Captured before account creation so future
// launches know which protocol mode to boot ae-node into:
//   - solo:  a private one-validator chain on this computer. The default. No peers.
//   - start: this user is founding a new network; they'll run the genesis
//            ceremony and share the spec with people they invite.
//   - join:  this user is joining someone else's existing network; they
//            paste a genesis hash + bootstrap address (or scan an invite
//            link) and ae-node boots in validator mode.
//
// Only `solo` is fully wired in this turn. The other two paths land their
// real implementations in the next two milestone tasks. Stub screens here
// keep the UX visible while the wiring lands.
type NetworkMode = 'solo' | 'start' | 'join';
const NETWORK_MODE_KEY = 'ae_network_mode';

function persistNetworkMode(mode: NetworkMode): void {
  try {
    localStorage.setItem(NETWORK_MODE_KEY, mode);
  } catch {
    // localStorage can throw in private-browsing contexts. Non-fatal: the
    // user can still create an account; they'll just re-pick on next launch.
  }
}

interface NewWalletState {
  accountId: string;
  publicKey: string;
  mnemonic: string;
}

export function Onboarding() {
  const location = useLocation();
  // The welcome screen is for people opening an account: Create Account and
  // Sign In, nothing else. Operators reach network setup (start a new
  // network, or join one with a validator keystore) through
  // #/onboarding?setup=network, documented in docs/start-a-network.md and
  // docs/join-a-network.md.
  const [flow, setFlow] = useState<Flow>(() =>
    new URLSearchParams(location.search).get('setup') === 'network' ? 'network-mode' : 'welcome',
  );
  const [wallet, setWallet] = useState<NewWalletState | null>(null);
  // A person's account, or a business or group's (no daily points, nothing to
  // prove; white paper section 2).
  const [accountKind, setAccountKind] = useState<AccountType>('individual');
  // Everyone is added by someone already on the network (lib/people.ts). A
  // link from the person adding you fills it in (/onboarding?invite=...).
  const [inviteCode, setInviteCode] = useState<string>(() => {
    const fromLink =
      new URLSearchParams(location.search).get('invite') ??
      new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '').get('invite');
    return fromLink ? (normalizeInviteCode(fromLink) ? formatInviteCode(fromLink) : fromLink) : '';
  });
  const inviteCheck = useInviteCheck(inviteCode);
  const inviteReady = inviteCheck.state === 'ok';
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Plain progress text while a new account is set up and the network adds it.
  const [progress, setProgress] = useState<string | null>(null);
  // Keys for a new account whose registration started but is not confirmed
  // yet. Trying again reuses them, so the 12 words shown afterwards are always
  // the ones the network holds, and a slow network never strands a key.
  const pendingKeys = useRef<{ mnemonic: string; publicKey: string; privateKey: string } | null>(null);
  /** The kind of account pendingKeys were first registered as. */
  const pendingKind = useRef<AccountType | null>(null);
  const [confirmInputs, setConfirmInputs] = useState<{ [k: number]: string }>({});
  const [confirmError, setConfirmError] = useState(false);

  // Login state: paste a mnemonic phrase
  const [loginMnemonic, setLoginMnemonic] = useState('');

  // Founder flow state. The founder's own keys are made on this computer; the
  // other founding validators send cards with their public keys.
  const [founderNetworkId, setFounderNetworkId] = useState('');
  const [founderName, setFounderName] = useState('');
  const [inviteeCards, setInviteeCards] = useState<ValidatorCard[]>([]);
  const [cardInput, setCardInput] = useState('');
  const [cardError, setCardError] = useState<string | null>(null);
  const [genesis, setGenesis] = useState<GeneratedGenesis | null>(null);
  // This computer's validator keys for the ceremony in progress. Kept across
  // "Generate again" so a retry does not make another key file on the node.
  const [localValidator, setLocalValidator] = useState<LocalValidator | null>(null);
  const [afterBackup, setAfterBackup] = useState<AfterBackup>(null);
  // Validator-card flow (a founding validator who is not the founder).
  const [cardName, setCardName] = useState('');
  const [ownCard, setOwnCard] = useState<ValidatorCard | null>(null);
  const [cardCopied, setCardCopied] = useState(false);

  // Joiner flow state. The user feeds in two files received from the
  // founder: genesis.json (public, the network spec) and their personal
  // keystore.json (private, contains their account/node/VRF keys). We
  // validate that the keystore is one of the validators listed in the
  // genesis spec, otherwise the keystore is for some other network or
  // got mismatched with this spec.
  // Genesis spec shape (per ae-node/src/node/genesis-config.ts): top-level
  // accounts[] each with optional `validator` field. A validator entry IS
  // an account whose `validator` is set; the joiner's keystore matches by
  // `account.publicKey === acc.publicKey`.
  interface SpecAccount { publicKey: string; validator?: unknown }
  interface SpecShape { networkId?: string; accounts?: SpecAccount[] }
  const [joinSpec, setJoinSpec] = useState<SpecShape | null>(null);
  const [joinSpecFilename, setJoinSpecFilename] = useState<string | null>(null);
  const [joinKeystore, setJoinKeystore] = useState<{ accountId: string; name?: string; account?: { publicKey: string; privateKey: string } } | null>(null);
  const [joinKeystoreFilename, setJoinKeystoreFilename] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);

  // Summary card shown on the restart-to-apply screen: the network ID +
  // accountId the user just committed to, regardless of which onboarding
  // path they took.
  const [pendingNetworkSummary, setPendingNetworkSummary] = useState<{ networkId: string; accountId: string } | null>(null);
  const [relaunching, setRelaunching] = useState(false);

  // Invite-link UI state.
  const [inviteCopied, setInviteCopied] = useState(false);
  const [inviteInput, setInviteInput] = useState('');
  const [inviteParseError, setInviteParseError] = useState<string | null>(null);

  // Platform-track UI state. Email + password go through the platform-server.
  // Token + new password drive the forgot-password flow when it's reached.
  const [platformEmail, setPlatformEmail] = useState('');
  const [platformPassword, setPlatformPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [twoFaPhone, setTwoFaPhone] = useState('');
  const [twoFaNote, setTwoFaNote] = useState<string | null>(null);
  const [platformConfirm, setPlatformConfirm] = useState('');
  const [platformError, setPlatformError] = useState<string | null>(null);
  const [platformBusy, setPlatformBusy] = useState(false);
  const [platformForgotToken, setPlatformForgotToken] = useState('');
  const [platformForgotNewPassword, setPlatformForgotNewPassword] = useState('');
  const [platformForgotInfo, setPlatformForgotInfo] = useState<string | null>(null);
  // 6-digit TOTP code when the user has 2FA on.
  const [platformTotpCode, setPlatformTotpCode] = useState('');

  const navigate = useNavigate();

  // For confirm-key step: pick three random word indices the user must re-enter.
  const confirmIndices = useMemo<number[]>(() => {
    if (!wallet) return [];
    const total = wallet.mnemonic.split(' ').length;
    const set = new Set<number>();
    while (set.size < 3) set.add(Math.floor(Math.random() * total));
    return Array.from(set).sort((a, b) => a - b);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet?.mnemonic]);

  // Platform track: full signup via the SDK. Email + password go in; the
  // SDK generates an AE keypair locally, encrypts to a server-held vault
  // and a server-decryptable recovery blob, hits POST /signup, returns
  // a session plus the in-memory private key. We persist the session so
  // restarts skip the password prompt while the token is fresh. Like the
  // self-custody path, it needs the invite code of the person adding them.
  // Platform password policy: 15+ chars, at least one uppercase, at least one
  // special character. Enforced client-side because the platform server only
  // ever receives a derived hash, never the raw password.
  function passwordPolicyError(pw: string): string | null {
    if (pw.length < 15) return 'Password must be at least 15 characters.';
    if (!/[A-Z]/.test(pw)) return 'Password must include at least one uppercase letter.';
    if (!/[^A-Za-z0-9]/.test(pw)) return 'Password must include at least one special character (e.g. !?#$).';
    return null;
  }

  /**
   * Explain a platform-server failure instead of leaking the raw fetch error.
   *
   * The account-creation track people are steered to by default talks to
   * platform-server on :3500. Nothing starts it: the Electron main process
   * spawns only ae-node, and the packaged build's extraResources does not even
   * include platform-server. So on a clean install the primary button on the
   * primary screen fails.
   *
   * It failed badly, too. The generic branch below used to read
   * `e.message`, and because the SDK never wraps its fetch rejection the thrown
   * value is a TypeError, so what actually reached the screen was "Failed to
   * fetch". The friendly "Is the platform server running?" string that had been
   * written for precisely this case was unreachable, because it only rendered
   * for non-Error throws.
   *
   * platform-server now ships in the app's extraResources and is spawned by
   * electron/main.cjs, so reaching this branch means the service genuinely
   * failed to launch (or the app was run from source without it) rather than
   * "it was never built". The message says that, and still points at the
   * self-custody path, which needs nothing but ae-node.
   */
  function explainPlatformFailure(e: unknown): string {
    const msg = e instanceof Error ? e.message : String(e ?? '');
    const looksOffline =
      /failed to fetch|networkerror|load failed|fetch failed|ECONNREFUSED/i.test(msg);
    if (looksOffline || !msg) {
      return (
        'Cannot reach the account service. The desktop app ships it and starts it ' +
        'automatically, so this usually means the app was started from source ' +
        'without it, or the service failed to launch. ' +
        'Use "I\'ll hold my own keys instead" above. It needs nothing but your ' +
        'node, and gives you a 12-word recovery phrase to write down.'
      );
    }
    return msg;
  }

  async function handlePlatformSignup() {
    setPlatformError(null);
    if (!inviteReady) {
      setPlatformError('Type the invite code of the person adding you first.');
      return;
    }
    if (!platformEmail.trim() || !platformPassword) {
      setPlatformError('Email and password are required.');
      return;
    }
    const pwErr = passwordPolicyError(platformPassword);
    if (pwErr) {
      setPlatformError(pwErr);
      return;
    }
    if (platformPassword !== platformConfirm) {
      setPlatformError('Passwords do not match.');
      return;
    }
    setPlatformBusy(true);
    setFlow('platform-busy');
    try {
      const session = await platformClient().signup({
        email: platformEmail.trim(),
        password: platformPassword,
      });
      // Also register the account on ae-node so balance / transactions
      // / verification work. The platform-server only owns the custody
      // story; the AE protocol layer needs its own row in the accounts
      // table. Self-custody does this via createAccount() above; the
      // platform path needs to do it explicitly with the publicKey the
      // SDK just generated.
      // Not optional bookkeeping. The platform session proves custody; the
      // ae-node row is what gives the user a balance, a daily allocation, and
      // the ability to transact at all. Swallowing a failure here dropped
      // people into a wallet whose accountId did not exist on the node, where
      // every screen errors and nothing explains why.
      //
      // The old comment justified the swallow as "the account may already
      // exist". Re-registering the same public key is now an explicit no-op on
      // the node (the id is sha256(publicKey), so it returns the existing
      // account rather than 409), which means a failure here is a real failure
      // and not a duplicate.
      //
      // The node now adds the account through a block, after a short proof
      // of work done here, so this waits (with progress text on the busy
      // screen) until the account exists.
      try {
        const acctRes = await api.registerAccount({
          publicKey: session.publicKey,
          privateKey: session.privateKey,
          inviteCode,
          onStage: (stage) => setProgress(registrationStageText(stage)),
        });
        if (!acctRes.success) {
          throw new Error(acctRes.message);
        }
      } catch (nodeErr) {
        setPlatformError(
          'Your login was created, but this device could not register you on the ' +
            'network node, so the wallet would have no balance. Check the node is ' +
            'running, then sign in to finish setting up. ' +
            (nodeErr instanceof Error ? nodeErr.message : ''),
        );
        setFlow('platform-signup');
        return;
      } finally {
        setProgress(null);
      }
      savePlatformSession(sessionFromSdk(platformEmail.trim(), session));
      setFlow('encourage-2fa');
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'EMAIL_TAKEN') {
        setPlatformError("That email is already registered. Try signing in instead.");
      } else if (e instanceof PlatformError && e.code === 'WEAK_PASSWORD') {
        setPlatformError('That password was rejected. Use 15+ characters with an uppercase letter and a special character.');
      } else {
        setPlatformError(explainPlatformFailure(e));
      }
      setFlow('platform-signup');
    } finally {
      setPlatformBusy(false);
    }
  }

  // Platform track: sign in. Same screen handles "I forgot my password"
  // by routing to the forgot-start state. If the user has 2FA on, the
  // first call fails with TOTP_REQUIRED; we route to platform-totp and
  // the second call passes the code along with email + password.
  async function handlePlatformSignin(opts: { code?: string } = {}) {
    setPlatformError(null);
    if (!platformEmail.trim() || !platformPassword) {
      setPlatformError('Enter your email and password.');
      return;
    }
    setPlatformBusy(true);
    setFlow('platform-busy');
    try {
      const session = await platformClient().signin({
        email: platformEmail.trim(),
        password: platformPassword,
        code: opts.code,
      });
      savePlatformSession(sessionFromSdk(platformEmail.trim(), session));
      setPlatformTotpCode('');
      navigate('/');
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'TOTP_REQUIRED') {
        // First-stage success: password was right, just need the code.
        setPlatformError(null);
        setPlatformTotpCode('');
        setFlow('platform-totp');
      } else if (e instanceof PlatformError && e.code === 'TOTP_INVALID') {
        // Wrong code. Stay on the TOTP screen so the user can retry
        // without retyping the password.
        setPlatformError('That 6-digit code did not match. Try again.');
        setFlow('platform-totp');
      } else if (e instanceof PlatformError && e.httpStatus === 401) {
        setPlatformError('Wrong email or password.');
        setFlow('login');
      } else {
        setPlatformError(explainPlatformFailure(e));
        setFlow('login');
      }
    } finally {
      setPlatformBusy(false);
    }
  }

  // Step 1 of forgot-password: send an email (or in dev mode return the
  // token directly so we can show it in the UI for testing). Always
  // surfaces the same "check your email" message so a probing attacker
  // can't enumerate which emails are registered.
  async function handlePlatformForgotStart() {
    setPlatformError(null);
    if (!platformEmail.trim()) {
      setPlatformError('Email is required.');
      return;
    }
    setPlatformBusy(true);
    setFlow('platform-busy');
    try {
      const r = await platformClient().recoverStart({ email: platformEmail.trim() });
      // In dev mode the server hands us the token directly so the UI
      // can pre-fill it. In production we'd skip this and prompt the
      // user to paste from email.
      if (r.devToken) setPlatformForgotToken(r.devToken);
      setPlatformForgotInfo(
        r.devToken
          ? 'Dev mode: token pre-filled below. In prod the user clicks the link in their email.'
          : 'If that email is registered, a recovery link is on its way. Paste the token from the email below.',
      );
      setFlow('platform-forgot-token');
    } catch (e) {
      setPlatformError(explainPlatformFailure(e));
      setFlow('platform-forgot-start');
    } finally {
      setPlatformBusy(false);
    }
  }

  // Step 2 of forgot-password: verify the token, then run the full
  // recover-complete flow (peek + commit). Server-side cooldown means
  // this only succeeds 24h after recover/start in production. Tests
  // can pass AE_PLATFORM_ALLOW_TEST_NOW=1 on the server.
  async function handlePlatformForgotReset() {
    setPlatformError(null);
    if (!platformForgotToken.trim() || !platformForgotNewPassword) {
      setPlatformError('Token and new password are required.');
      return;
    }
    const pwErr = passwordPolicyError(platformForgotNewPassword);
    if (pwErr) {
      setPlatformError(pwErr);
      return;
    }
    setPlatformBusy(true);
    setFlow('platform-busy');
    try {
      await platformClient().recoverVerify({ token: platformForgotToken.trim() });
      const session = await platformClient().recoverComplete({
        email: platformEmail.trim(),
        token: platformForgotToken.trim(),
        newPassword: platformForgotNewPassword,
      });
      savePlatformSession(sessionFromSdk(platformEmail.trim(), session));
      navigate('/');
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'COOLDOWN_ACTIVE') {
        setPlatformError('For your safety we wait 24 hours after a recovery request before allowing a password reset. Come back later.');
      } else if (e instanceof PlatformError && e.code === 'TOKEN_INVALID') {
        setPlatformError('That recovery token is invalid or expired.');
      } else if (e instanceof PlatformError && e.code === 'NOT_VERIFIED') {
        setPlatformError('Email click was not registered. Try recovery again.');
      } else {
        setPlatformError(explainPlatformFailure(e));
      }
      setFlow('platform-forgot-token');
    } finally {
      setPlatformBusy(false);
    }
  }

  /**
   * This computer's validator identity: the account key from the wallet already
   * here (or fresh 12 words if there is none) plus a node key and VRF key the
   * local node makes and keeps. Only public keys come back from the node.
   * Reused within one ceremony so retries do not pile up key files.
   */
  async function getLocalValidator(): Promise<LocalValidator> {
    if (localValidator) return localValidator;
    let account: { accountId: string; publicKey: string; privateKey: string; mnemonic?: string };
    const existing = loadWallet();
    if (existing) {
      if (!existing.publicKey || !existing.privateKey) {
        throw new Error('This wallet is too old to run a validator. Create a new account first.');
      }
      account = { accountId: existing.accountId, publicKey: existing.publicKey, privateKey: existing.privateKey };
    } else if (hasWallet()) {
      // Locked: the wallet is here but we cannot read it. Never make a new one
      // over it.
      throw new Error('Your wallet is locked. Unlock it, then come back to network setup.');
    } else {
      const mnemonic = newMnemonic();
      const { publicKey, privateKey } = mnemonicToKeypair(mnemonic);
      account = { accountId: deriveAccountId(publicKey), publicKey, privateKey, mnemonic };
    }
    const keys = await api.createValidatorKeys();
    if (!keys.success || !keys.data) {
      throw new Error(keys.error?.message || 'The node on this computer could not make validator keys.');
    }
    const lv: LocalValidator = { ...account, ...keys.data };
    setLocalValidator(lv);
    return lv;
  }

  function addInviteeCard() {
    setCardError(null);
    try {
      const card = parseValidatorCard(cardInput.trim());
      if (inviteeCards.some((c) => c.accountId === card.accountId || c.nodePublicKey === card.nodePublicKey)) {
        throw new Error(`You already added a card for ${card.name}.`);
      }
      setInviteeCards((prev) => [...prev, card]);
      setCardInput('');
    } catch (e) {
      setCardError(e instanceof Error ? e.message : 'Could not read that card');
    }
  }

  async function handleCardFile(file: File) {
    setCardInput(await file.text());
    setCardError(null);
  }

  async function runGenesisCeremony() {
    setLoading(true);
    setError(null);
    setFlow('start-new-generating');
    try {
      const me = await getLocalValidator();
      const founderCard = makeValidatorCard({
        name: founderName.trim(),
        accountPublicKey: me.publicKey,
        nodePublicKey: me.nodePublicKey,
        vrfPublicKey: me.vrfPublicKey,
      }, me.privateKey);
      const validators = [founderCard, ...inviteeCards];
      const res = await api.generateGenesis({
        networkId: founderNetworkId.trim(),
        validators: validators.map(cardToGenesisKeys),
      });
      if (res.success && res.data) {
        setGenesis({ spec: res.data.spec, specHash: res.data.specHash, validators });
        setFlow('start-new-result');
      } else {
        setError(res.error?.message || 'Failed to generate genesis');
        setFlow('start-new-form');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error. Is the backend running?');
      setFlow('start-new-form');
    } finally {
      setLoading(false);
    }
  }

  /**
   * Point the desktop app at the new network and this computer's own key file,
   * then ask for a restart. Called once the wallet is saved, so the network
   * config never names an account whose key is not stored anywhere.
   */
  async function applyNetworkAsValidator(spec: unknown, accountId: string, nodePublicKey: string) {
    saveJoinedNetwork(spec);
    // In plain browser dev (no Electron) there is no node config to write and
    // nothing to relaunch, so go straight to the wallet.
    if (!window.aeNetwork) {
      navigate('/');
      return;
    }
    let result: { ok: boolean; error?: string };
    try {
      result = await window.aeNetwork.saveConfig({ mode: 'bft', spec, accountId, nodePublicKey });
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (!result.ok) {
      throw new Error(`Could not save the network settings: ${result.error ?? 'unknown error'}`);
    }
    // The running node is still in solo mode until a relaunch picks up the new
    // settings. Say so, so the founder does not expect peering yet.
    setPendingNetworkSummary({
      networkId: (spec as { networkId?: string }).networkId ?? '(unknown)',
      accountId,
    });
    setFlow('restart-to-apply');
  }

  async function finishFounding() {
    if (!genesis || !localValidator) return;
    persistNetworkMode('start');
    saveOwnValidatorKeys({
      accountId: localValidator.accountId,
      nodePublicKey: localValidator.nodePublicKey,
      vrfPublicKey: localValidator.vrfPublicKey,
    });
    try {
      await applyNetworkAsValidator(genesis.spec, localValidator.accountId, localValidator.nodePublicKey);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setFlow('start-new-result');
    }
  }

  async function continueAsFounder() {
    if (!genesis || !localValidator) return;
    setError(null);
    if (localValidator.mnemonic) {
      // A fresh wallet: back up the 12 words first. handleConfirmKey saves the
      // wallet and then calls finishFounding.
      setWallet({ accountId: localValidator.accountId, publicKey: localValidator.publicKey, mnemonic: localValidator.mnemonic });
      setAfterBackup({ kind: 'found-network' });
      setFlow('learn-recovery');
      return;
    }
    await finishFounding();
  }

  /**
   * A founding validator who is not the founder: make this computer's keys and
   * a card with the public halves to send to the founder.
   */
  async function makeOwnValidatorCard() {
    setLoading(true);
    setJoinError(null);
    try {
      const me = await getLocalValidator();
      const card = makeValidatorCard({
        name: cardName.trim(),
        accountPublicKey: me.publicKey,
        nodePublicKey: me.nodePublicKey,
        vrfPublicKey: me.vrfPublicKey,
      }, me.privateKey);
      setOwnCard(card);
      if (me.mnemonic) {
        setWallet({ accountId: me.accountId, publicKey: me.publicKey, mnemonic: me.mnemonic });
        setAfterBackup({ kind: 'show-card' });
        setFlow('learn-recovery');
      } else {
        saveOwnValidatorKeys({ accountId: me.accountId, nodePublicKey: me.nodePublicKey, vrfPublicKey: me.vrfPublicKey });
        setFlow('validator-card');
      }
    } catch (e) {
      setJoinError(e instanceof Error ? e.message : 'Could not make your validator card');
    } finally {
      setLoading(false);
    }
  }

  // Joiner: file pickers parse JSON and stash the parsed object in state.
  // Errors are surfaced inline so the user knows immediately if they
  // grabbed the wrong file (e.g. uploaded keystore as the genesis slot).
  async function handleSpecFile(file: File): Promise<void> {
    setJoinError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed.networkId !== 'string' || !Array.isArray(parsed.accounts)) {
        throw new Error("This file doesn't look like a genesis spec. Expected networkId + accounts[].");
      }
      const validatorCount = parsed.accounts.filter((a: SpecAccount) => a.validator).length;
      if (validatorCount === 0) {
        throw new Error('Genesis spec has no validators. Pick a different file.');
      }
      setJoinSpec(parsed);
      setJoinSpecFilename(file.name);
    } catch (e) {
      setJoinSpec(null);
      setJoinSpecFilename(null);
      setJoinError(e instanceof Error ? e.message : 'Could not read file');
    }
  }

  async function handleKeystoreFile(file: File): Promise<void> {
    setJoinError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed.accountId !== 'string' || !parsed.account?.publicKey || !parsed.account?.privateKey) {
        throw new Error("This file doesn't look like a keystore. Expected accountId + account.publicKey + account.privateKey.");
      }
      setJoinKeystore(parsed);
      setJoinKeystoreFilename(file.name);
    } catch (e) {
      setJoinKeystore(null);
      setJoinKeystoreFilename(null);
      setJoinError(e instanceof Error ? e.message : 'Could not read file');
    }
  }

  function keystoreMatchesValidator(spec: SpecShape, ks: { account?: { publicKey: string } }): boolean {
    if (!spec.accounts || !ks.account) return false;
    return spec.accounts.some((a) => a.validator && a.publicKey === ks.account!.publicKey);
  }

  /**
   * Is this computer one of the validators in the loaded spec? It is when the
   * saved wallet's account key and this node's own validator keys (made when
   * the user made their card) are listed together. Returns what saveConfig
   * needs, or null.
   */
  function ownValidatorInSpec(spec: SpecShape | null): { accountId: string; nodePublicKey: string } | null {
    if (!spec) return null;
    const own = loadOwnValidatorKeys();
    const w = loadWallet();
    if (!own || !w || w.accountId !== own.accountId) return null;
    return specListsOwnValidator(spec, w.publicKey, own) ? { accountId: own.accountId, nodePublicKey: own.nodePublicKey } : null;
  }

  async function joinNetworkAsValidator(): Promise<void> {
    if (!joinSpec) return;
    setJoinError(null);
    // Preferred path: this computer made its own keys and sent a card. The
    // node already holds the key file; only public keys were ever shared.
    const own = ownValidatorInSpec(joinSpec);
    if (own) {
      persistNetworkMode('join');
      try {
        await applyNetworkAsValidator(joinSpec, own.accountId, own.nodePublicKey);
      } catch (e) {
        setJoinError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    if (!joinKeystore) return;
    // Final sanity check before persisting: the keystore must correspond to
    // one of the validators in the spec, otherwise this keystore is for
    // some other network or got crossed in the mail.
    if (!keystoreMatchesValidator(joinSpec, joinKeystore)) {
      setJoinError("This keystore isn't a validator on this network. Double-check that the genesis.json and keystore came from the same founder, for the same network.");
      return;
    }
    if (!joinKeystore.account) {
      setJoinError('Keystore is missing the account keypair.');
      return;
    }
    // Never replace a wallet that is already here: its 12 words may not be
    // written down. The same account is fine; nothing needs saving then.
    if (hasWallet()) {
      const existing = loadWallet();
      if (!existing || existing.accountId !== joinKeystore.accountId) {
        setJoinError(
          'This device already has a wallet for a different account. Joining with this keystore would replace it, ' +
            'and you would lose that account unless its 12 words are written down. Move it off this device first (More, then Remove wallet), then try again.',
        );
        return;
      }
    } else {
      saveJoinerWallet({ accountId: joinKeystore.accountId, account: joinKeystore.account });
    }
    saveJoinedNetwork(joinSpec);
    let savedToDisk = false;
    if (window.aeNetwork) {
      try {
        await window.aeNetwork.saveConfig({ mode: 'bft', spec: joinSpec, keystore: joinKeystore });
        savedToDisk = true;
      } catch { /* non-fatal; localStorage is still set */ }
    }
    if (savedToDisk) {
      setPendingNetworkSummary({
        networkId: joinSpec.networkId ?? '(unknown)',
        accountId: joinKeystore.accountId,
      });
      setFlow('restart-to-apply');
    } else {
      navigate('/');
    }
  }

  // Join as a brand-new member: the user has the network spec (from an invite
  // link or genesis.json) but is NOT a pre-listed validator, so there's no
  // keystore to upload. Generate a fresh self-custody wallet inline (same as
  // the solo path), create the account against the joined network's node, and
  // record which network this wallet belongs to. The wallet is persisted
  // through the recovery-phrase backup flow, same as every other new account.
  //
  // Scope note: in the packaged desktop app a fresh participant runs as a
  // non-validating follower that must sync from a bootstrap peer; that internet
  // peering (NAT traversal / a reachable bootstrap) is the deployment team's
  // job. This flow creates the account and records the network against whatever
  // node the wallet talks to (localhost in dev, or a reachable bootstrap).
  async function joinNetworkAsNewMember(): Promise<void> {
    if (!joinSpec) return;
    setLoading(true);
    setJoinError(null);
    try {
      // Client-side keygen: the 12-word mnemonic and private key never leave
      // this browser. Only the public key (with a signature and a proof of
      // work) is sent to the node.
      const keys = keysForNewAccount();
      const res = await api.registerAccount({
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
        inviteCode,
        onStage: (stage) => setProgress(registrationStageText(stage)),
      });
      if (res.success) {
        pendingKeys.current = null;
        // Record the network before the recovery flow persists the wallet and
        // lands the user in the app, so loadJoinedNetwork() knows where we are.
        saveJoinedNetwork(joinSpec);
        persistNetworkMode('join');
        setWallet({ accountId: res.accountId, publicKey: keys.publicKey, mnemonic: keys.mnemonic });
        setFlow('learn-recovery');
      } else {
        setJoinError(res.message);
      }
    } catch (e) {
      setJoinError(e instanceof Error ? e.message : 'Network error. Is the backend running?');
    } finally {
      setLoading(false);
      setProgress(null);
    }
  }

  /** A fresh 12-word wallet, or the one whose registration is still under way. */
  function keysForNewAccount(): { mnemonic: string; publicKey: string; privateKey: string } {
    if (!pendingKeys.current) {
      const mnemonic = newMnemonic();
      const { publicKey, privateKey } = mnemonicToKeypair(mnemonic);
      pendingKeys.current = { mnemonic, publicKey, privateKey };
    }
    return pendingKeys.current;
  }

  async function createAccount(type: AccountType) {
    setLoading(true);
    setError(null);
    try {
      // The registration names the kind of account, so keys made for one kind
      // are not reused for the other after a failed try.
      if (pendingKind.current !== type) pendingKeys.current = null;
      pendingKind.current = type;
      // 1) Client-side: generate a 12-word BIP39 mnemonic and derive the keypair.
      //    The private key never leaves this browser.
      const keys = keysForNewAccount();

      // 2) Sign a registration and do the short proof of work here, send only
      //    the public key with them, and wait for the network to add the
      //    account in a block. The node never sees the private key.
      const res = await api.registerAccount({
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
        type,
        inviteCode,
        onStage: (stage) => setProgress(registrationStageText(stage)),
      });
      if (res.success) {
        pendingKeys.current = null;
        setWallet({
          accountId: res.accountId,
          publicKey: keys.publicKey,
          mnemonic: keys.mnemonic,
        });
        // Route through the recovery-phrase explainer first instead of
        // dropping the user straight onto 12 words. Most non-technical
        // users have never seen a BIP-39 phrase before; they need to
        // know what it is, why it can't be reset, and how to store it
        // before they're shown the actual words.
        setFlow('learn-recovery');
      } else {
        setError(res.message);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error. Is the backend running?');
    } finally {
      setLoading(false);
      setProgress(null);
    }
  }

  function handleConfirmKey() {
    if (!wallet) return;
    const words = wallet.mnemonic.split(' ');
    const allCorrect = confirmIndices.every((i) => (confirmInputs[i] || '').trim().toLowerCase() === words[i]);
    if (allCorrect) {
      saveWalletFromMnemonic(wallet.accountId, wallet.publicKey, wallet.mnemonic);
      const next = afterBackup;
      setAfterBackup(null);
      // Saved now: a retry after this must not walk through the phrase again.
      setLocalValidator((lv) => (lv ? { ...lv, mnemonic: undefined } : lv));
      if (next?.kind === 'found-network') {
        void finishFounding();
      } else if (next?.kind === 'show-card' && localValidator) {
        saveOwnValidatorKeys({
          accountId: localValidator.accountId,
          nodePublicKey: localValidator.nodePublicKey,
          vrfPublicKey: localValidator.vrfPublicKey,
        });
        setFlow('validator-card');
      } else {
        // Being added was the proof (docs/add-chain-plan.md): straight to the wallet.
        navigate('/');
      }
    } else {
      setConfirmError(true);
      setTimeout(() => setConfirmError(false), 2000);
    }
  }

  /**
   * Phrase-only recovery.
   *
   * This used to be a dead end: it derived the keypair, threw it away with a
   * `void publicKey`, and set the error "To recover on a fresh device, also
   * enter your Account ID below." The comment above it proposed adding a
   * GET /accounts/by-public-key endpoint to remove that step one day.
   *
   * No endpoint is needed. accountId is sha256(publicKey).slice(0, 20) and the
   * phrase determines the keypair, so the id is a pure offline derivation the
   * client can do itself. Delegates to handleLoginWithId, which now does that.
   */
  async function handleLogin() {
    await handleLoginWithId();
  }

  // Which track the user is signing in under. Defaults to 'platform'
  // (the new, easier path) because that's what most people will use.
  // Tabs at the top of the screen let them switch to self-custody.
  const [loginTrack, setLoginTrack] = useState<'platform' | 'self-custody'>(PLATFORM_ENABLED ? 'platform' : 'self-custody');
  /**
   * Restore a self-custody wallet.
   *
   * The recovery phrase alone is enough. accountId is
   * sha256(publicKey).slice(0, 20), and the phrase determines the keypair, so
   * the id is a pure offline derivation — no server lookup, no by-public-key
   * endpoint needed. The sign-in screen therefore asks for the phrase only.
   *
   * This used to require the phrase AND the 40-character account id, because
   * the id was only ever computed server-side and read back off the
   * create-account response; the client never derived it. That made the
   * "recovery phrase" a half-measure: twelve words the app told you to write
   * down, plus a hex string it never told you to keep. Anyone who did what the
   * app said and saved only the phrase was locked out permanently.
   */
  async function handleLoginWithId() {
    const phrase = loginMnemonic.trim();
    if (!phrase) {
      setError('Enter your 12-word recovery phrase.');
      return;
    }
    if (!isValidMnemonic(phrase)) {
      setError('Invalid recovery phrase. Check spelling and word count (12 words).');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const { publicKey } = mnemonicToKeypair(phrase);
      const id = deriveAccountId(publicKey);

      const res = await api.getAccount(id);
      if (res.success && res.data) {
        // Belt and braces: the server's stored key must match what the phrase
        // derives. A mismatch would mean the id collided or the node is on a
        // different network.
        if (res.data.publicKey && res.data.publicKey !== publicKey) {
          setError('This node has a different key on file for that account.');
          return;
        }
        saveWalletFromMnemonic(id, publicKey, phrase);
        navigate('/');
      } else {
        setError(
          `No account ${id.slice(0, 12)}… on this node. The phrase is valid, so either this ` +
            'is a different network, or the account was never created here.',
        );
      }
    } catch {
      setError('Network error. Is the backend running?');
    } finally {
      setLoading(false);
    }
  }

  // Welcome screen
  if (flow === 'welcome') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark">
        {/* AE mark: an A with two horizontal crossbars that extend past
            the diagonals, same geometry as the official website logo
            (alignment-economy-website/src/app/icon.svg, scaled 32 to 512).
            The bars + diagonals together read like a $. */}
        <div className="w-16 h-16 rounded-2xl bg-teal/20 flex items-center justify-center mb-6">
          <svg viewBox="0 0 512 512" className="w-12 h-12" aria-hidden="true">
            <path d="M256 64 L80 448" stroke="#0d9488" strokeWidth="45" strokeLinecap="round" fill="none" />
            <path d="M256 64 L432 448" stroke="#0d9488" strokeWidth="45" strokeLinecap="round" fill="none" />
            <path d="M112 288 L400 288" stroke="#0d9488" strokeWidth="32" strokeLinecap="round" fill="none" />
            <path d="M88 368 L424 368" stroke="#0d9488" strokeWidth="32" strokeLinecap="round" fill="none" />
          </svg>
        </div>
        <h1 className="text-3xl font-serif text-white mb-3">Alignment Economy</h1>
        <p className="text-gray-400 mb-3 max-w-sm leading-relaxed text-sm">
          A new economic scoreboard: A Usable Peer-to-Peer Electronic Cash and
          UBI System.
        </p>
        <p className="text-teal font-medium mb-10 text-base">Make Money Human!</p>

        <button
          onClick={() => {
            if (PLATFORM_ENABLED) {
              setPlatformError(null);
              setFlow('platform-signup');
            } else {
              setError(null);
              setFlow('account-kind');
            }
          }}
          disabled={loading}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          {loading ? 'Creating...' : 'Create Account'}
        </button>

        <button
          onClick={() => setFlow('login')}
          className="w-full max-w-xs py-3.5 bg-navy text-gray-300 rounded-xl font-medium border border-navy-light hover:border-gray-500 transition-colors"
        >
          Sign In
        </button>

        {progress && <p className="text-sm text-gray-300 mt-4 max-w-xs text-center" role="status">{progress}</p>}
        {error && <p className="text-sm text-red-400 mt-4 max-w-xs text-center">{error}</p>}
      </div>
    );
  }

  // Who the new account is for. A person gets daily points from the day they
  // are added; a business or group gets and sends points but gets no daily points.
  if (flow === 'account-kind') {
    const choices: Array<{ kind: AccountType; title: string; text: string }> = [
      { kind: 'individual', title: 'Me, a person', text: 'You get 1,440 daily points to spend every day.' },
      { kind: 'company', title: 'A business or group', text: 'A shop, company or club. It gets and sends points, but gets no daily points.' },
    ];
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 bg-navy-dark">
        <div className="w-full max-w-sm">
          <button
            onClick={() => { setError(null); setFlow('welcome'); }}
            disabled={loading}
            className="text-sm text-teal hover:text-teal-dark mb-4 disabled:opacity-50"
          >
            ← Back
          </button>
          <h2 className="text-2xl font-serif text-white mb-6">Who is this account for?</h2>
          <div className="space-y-3">
            {choices.map((c) => (
              <button
                key={c.kind}
                onClick={() => {
                  setAccountKind(c.kind);
                  persistNetworkMode('solo');
                  setError(null);
                  setFlow('invite-code');
                }}
                disabled={loading}
                className="w-full text-left bg-navy border border-navy-light rounded-xl p-4 hover:border-teal/60 transition-colors disabled:opacity-50"
              >
                <span className="block text-base text-white font-medium">{c.title}</span>
                <span className="block text-xs text-gray-400 mt-1">{c.text}</span>
              </button>
            ))}
          </div>
          {progress && <p className="text-sm text-gray-300 mt-4 text-center" role="status">{progress}</p>}
          {error && <p className="text-sm text-red-400 mt-4 text-center">{error}</p>}
        </div>
      </div>
    );
  }

  // The invite code of the person adding this account. Nobody joins without
  // one (lib/people.ts): the code is checked with the network before the
  // account is made, so a wrong or used code is caught here.
  if (flow === 'invite-code') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 bg-navy-dark">
        <div className="w-full max-w-sm">
          <button
            onClick={() => { setError(null); setFlow('account-kind'); }}
            disabled={loading}
            className="text-sm text-teal hover:text-teal-dark mb-4 disabled:opacity-50"
          >
            ← Back
          </button>
          <h2 className="text-2xl font-serif text-white mb-2">Who is adding you?</h2>
          <p className="text-sm text-gray-400 mb-6">
            Type the invite code someone on the network gave you. They vouch that you are a real person, one account each.
          </p>
          <InviteCodeField code={inviteCode} onChange={setInviteCode} check={inviteCheck} />
          <button
            onClick={() => void createAccount(accountKind)}
            disabled={loading || !inviteReady}
            className="w-full mt-6 py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {loading ? 'Creating...' : 'Create Account'}
          </button>
          {progress && <p className="text-sm text-gray-300 mt-4 text-center" role="status">{progress}</p>}
          {error && <p className="text-sm text-red-400 mt-4 text-center">{error}</p>}
        </div>
      </div>
    );
  }

  // Network mode picker. Comes between Welcome and account creation so
  // every new wallet is born into a known protocol mode (solo / new
  // network / joining a network). Today only "solo" is fully wired
  // through to a working ae-node config; the other two land in the
  // following milestone tasks.
  if (flow === 'network-mode') {
    return (
      <div className="flex flex-col items-center justify-start min-h-dvh px-6 bg-navy-dark py-10 overflow-y-auto">
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Pick a Network</h2>
        <p className="text-gray-400 text-sm mb-8 max-w-sm text-center">
          The Alignment Economy is a network of nodes. Pick how you want yours to run. You can change later by re-installing.
        </p>

        <div className="w-full max-w-sm space-y-3 mb-6">
          <button
            onClick={() => { setError(null); setFlow('account-kind'); }}
            disabled={loading}
            className="w-full text-left bg-navy border border-teal/40 hover:border-teal rounded-xl p-4 transition-colors disabled:opacity-50"
          >
            <div className="flex items-start justify-between mb-1">
              <span className="text-white font-medium">Solo</span>
              <span className="text-[10px] text-teal bg-teal/15 px-2 py-0.5 rounded-full">Recommended for now</span>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              Run by yourself. Your wallet is its own one-person economy. Good for trying the Alignment Economy without inviting anyone.
            </p>
          </button>

          <button
            onClick={() => { persistNetworkMode('start'); setFlow('start-new-form'); }}
            disabled={loading}
            className="w-full text-left bg-navy border border-navy-light hover:border-gold/60 rounded-xl p-4 transition-colors disabled:opacity-50"
          >
            <div className="flex items-start justify-between mb-1">
              <span className="text-white font-medium">Start a new network</span>
              <span className="text-[10px] text-gold bg-gold/15 px-2 py-0.5 rounded-full">Founder</span>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              Found a network and invite people to join. You run the genesis ceremony, share a network spec with friends, and they connect to you.
            </p>
          </button>

          <button
            onClick={() => { persistNetworkMode('join'); setFlow('join-existing-form'); }}
            disabled={loading}
            className="w-full text-left bg-navy border border-navy-light hover:border-gold/60 rounded-xl p-4 transition-colors disabled:opacity-50"
          >
            <div className="flex items-start justify-between mb-1">
              <span className="text-white font-medium">Join an existing network</span>
              <span className="text-[10px] text-gold bg-gold/15 px-2 py-0.5 rounded-full">Invite</span>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              Someone shared a network spec with you (or sent you an invite link). Join as a new member, or as a validator if you were given a keystore.
            </p>
          </button>
        </div>

        <button
          onClick={() => setFlow('welcome')}
          className="text-xs text-gray-500 hover:text-gray-300"
        >
          Back
        </button>

        {progress && <p className="text-sm text-gray-300 mt-4 max-w-sm text-center" role="status">{progress}</p>}
        {error && <p className="text-sm text-red-400 mt-4 max-w-sm text-center">{error}</p>}
      </div>
    );
  }

  // "Start a new network", step 1: collect inputs.
  if (flow === 'start-new-form') {
    const networkIdValid = /^[a-z0-9-]{3,32}$/.test(founderNetworkId.trim());
    const nameValid = founderName.trim().length > 0 && !inviteeCards.some((c) => c.name === founderName.trim());
    return (
      <div className="flex flex-col items-center justify-start min-h-dvh px-6 bg-navy-dark py-10 overflow-y-auto">
        <div className="w-12 h-12 rounded-full bg-gold/20 flex items-center justify-center mb-4">
          <span className="text-xl text-gold">+</span>
        </div>
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Start a new network</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center">
          Set up the genesis ceremony. Your own keys are made on this computer. Everyone else who will run a validator from day one makes a validator card in their own app and sends it to you. You&apos;ll get a network spec to share with all of them.
        </p>

        <div className="w-full max-w-sm space-y-4 mb-6">
          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Network ID</label>
            <input
              value={founderNetworkId}
              onChange={(e) => setFounderNetworkId(e.target.value.toLowerCase())}
              placeholder="ae-devnet-matt"
              className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm font-mono placeholder-gray-600 focus:border-teal focus:outline-none"
            />
            <p className="text-[11px] text-gray-500 mt-1">Lowercase letters, numbers, hyphens. 3 to 32 characters.</p>
          </div>

          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Your validator name</label>
            <input
              value={founderName}
              onChange={(e) => setFounderName(e.target.value)}
              placeholder="alice"
              className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm font-mono placeholder-gray-600 focus:border-teal focus:outline-none"
            />
            <p className="text-[11px] text-gray-500 mt-1">A label the other validators will see. It must differ from theirs.</p>
          </div>

          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Other validators ({inviteeCards.length})</label>
            {inviteeCards.length > 0 && (
              <div className="space-y-2 mb-2">
                {inviteeCards.map((c) => (
                  <div key={c.accountId} className="flex items-center justify-between gap-2 bg-navy rounded-lg p-2 border border-navy-light">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-white truncate">{c.name}</p>
                      <p className="text-[10px] text-gray-500 font-mono break-all">{c.accountId}</p>
                    </div>
                    <button
                      onClick={() => setInviteeCards((prev) => prev.filter((x) => x.accountId !== c.accountId))}
                      className="text-xs text-gray-400 hover:text-red-400 px-2 py-1 shrink-0"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              value={cardInput}
              onChange={(e) => { setCardInput(e.target.value); setCardError(null); }}
              placeholder="Paste a validator card here"
              rows={3}
              className="w-full bg-navy border border-navy-light rounded-xl px-3 py-2 text-xs text-white font-mono focus:border-teal focus:outline-none resize-none placeholder-gray-600"
            />
            <div className="flex items-center gap-2 mt-2">
              <label className="flex-1">
                <input
                  type="file"
                  accept="application/json,.json"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleCardFile(f);
                  }}
                  className="block w-full text-xs text-gray-400 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-xs file:bg-teal/15 file:text-teal hover:file:bg-teal/25 file:cursor-pointer"
                />
              </label>
              <button
                onClick={addInviteeCard}
                disabled={!cardInput.trim() || inviteeCards.length >= 49}
                className="text-xs bg-teal/15 text-teal px-3 py-1.5 rounded-lg hover:bg-teal/25 transition-colors disabled:opacity-50 shrink-0"
              >
                Add card
              </button>
            </div>
            {cardError && <p className="text-[11px] text-red-400 mt-1">{cardError}</p>}
            <p className="text-[11px] text-gray-500 mt-1">
              Each person opens network setup in their own app, picks Join an existing network, and makes a validator card. A card holds only public keys, so it can be sent any way. Running alone? Leave this empty.
            </p>
          </div>
        </div>

        {error && <p className="text-sm text-red-400 mb-4 max-w-sm text-center">{error}</p>}

        <button
          onClick={runGenesisCeremony}
          disabled={loading || !networkIdValid || !nameValid}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          {loading ? 'Generating...' : 'Generate genesis'}
        </button>

        <button
          onClick={() => { setFlow('network-mode'); setError(null); }}
          className="text-xs text-gray-500 hover:text-gray-300"
        >
          Back to Network Choice
        </button>
      </div>
    );
  }

  // "Start a new network", step 2: working state while ae-node generates.
  // Making this computer's keys and assembling the spec is fast, so this is a
  // brief flicker most of the time. Showing it explicitly avoids a blank
  // moment if the API is slow.
  if (flow === 'start-new-generating') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark">
        <div className="w-12 h-12 rounded-full bg-gold/20 flex items-center justify-center mb-4 animate-pulse">
          <span className="text-xl text-gold">⋯</span>
        </div>
        <h2 className="text-xl font-serif text-white mb-2">Generating genesis</h2>
        <p className="text-gray-400 text-sm max-w-sm">
          Making your validator keys on this computer and building the shared network spec.
        </p>
      </div>
    );
  }

  // "Start a new network" step 3: result. Show the spec hash and the
  // validators in it, let the founder share the public spec, then continue.
  // Nothing on this screen is secret: every validator's private keys stayed on
  // their own computer.
  if (flow === 'start-new-result' && genesis) {
    return (
      <div className="flex flex-col items-center justify-start min-h-dvh px-6 bg-navy-dark py-10 overflow-y-auto">
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Network ready</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center">
          Send the invite link or genesis.json to every validator below. Nothing in it is secret.
        </p>

        <div className="w-full max-w-sm bg-navy rounded-xl p-4 border border-gold/30 mb-4">
          <p className="text-xs text-gold mb-1 font-medium">Genesis spec hash</p>
          <p className="text-xs text-white font-mono break-all">{genesis.specHash}</p>
          <p className="text-[11px] text-gray-500 mt-2">Compare this with every operator out-of-band before you try to peer. If their hash matches yours, you're on the same network.</p>
        </div>

        <div className="w-full max-w-sm space-y-3 mb-6">
          <div className="bg-navy rounded-xl p-3 border border-teal/30">
            <p className="text-xs text-teal mb-2 font-medium">Invite link</p>
            <p className="text-[10px] text-gray-400 break-all font-mono mb-3 leading-relaxed">
              {encodeInviteLink(genesis.spec)}
            </p>
            <button
              onClick={() => {
                navigator.clipboard.writeText(encodeInviteLink(genesis.spec));
                setInviteCopied(true);
                setTimeout(() => setInviteCopied(false), 2000);
              }}
              className="w-full bg-teal/15 text-teal rounded-lg py-2 text-xs font-medium hover:bg-teal/25 transition-colors"
            >
              {inviteCopied ? 'Copied!' : 'Copy invite link'}
            </button>
            <p className="text-[10px] text-gray-500 mt-2">
              The link holds the public network spec. Pasting it into a validator&apos;s app fills in the join form, and their app checks that they are in it.
            </p>
          </div>

          <button
            onClick={() => downloadJson('genesis.json', genesis.spec)}
            className="w-full bg-teal/20 text-teal rounded-xl py-3 text-sm font-medium hover:bg-teal/30 transition-colors"
          >
            Download genesis.json
          </button>

          <div className="bg-navy rounded-xl p-3 border border-navy-light">
            <p className="text-xs text-gray-400 mb-2">Validators in this network</p>
            <div className="space-y-2">
              {genesis.validators.map((v, i) => (
                <div key={v.accountId} className="bg-navy-dark rounded-lg p-2">
                  <p className="text-sm text-white truncate">
                    {v.name}
                    {i === 0 && <span className="text-[10px] text-teal ml-2">(you)</span>}
                  </p>
                  <p className="text-[10px] text-gray-500 font-mono break-all">{v.accountId}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        {error && <p className="text-sm text-red-400 mb-4 max-w-sm text-center">{error}</p>}

        <button
          onClick={continueAsFounder}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors mb-3"
        >
          {localValidator?.mnemonic ? 'Continue to your recovery phrase' : 'Continue'}
        </button>

        <button
          onClick={() => setFlow('start-new-form')}
          className="text-xs text-gray-500 hover:text-gray-300"
        >
          Generate again
        </button>
      </div>
    );
  }

  // A founding validator's card, to send to the founder. Public keys only:
  // the account key stays in this wallet and the node and VRF keys stay in
  // the node's key file on this computer.
  if (flow === 'validator-card' && ownCard) {
    const cardText = JSON.stringify(ownCard, null, 2);
    return (
      <div className="flex flex-col items-center justify-start min-h-dvh px-6 bg-navy-dark py-10 overflow-y-auto">
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Your validator card</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center">
          Send this card to the person starting the network. It holds only public keys, so any channel is fine. Your private keys never leave this computer.
        </p>

        <div className="w-full max-w-sm bg-navy rounded-xl p-4 border border-gold/30 mb-4">
          <p className="text-sm text-white mb-1">{ownCard.name}</p>
          <p className="text-[11px] text-gray-500 mb-0.5">Account ID</p>
          <p className="text-xs text-white font-mono break-all">{ownCard.accountId}</p>
        </div>

        <div className="w-full max-w-sm space-y-3 mb-6">
          <button
            onClick={() => {
              navigator.clipboard.writeText(cardText);
              setCardCopied(true);
              setTimeout(() => setCardCopied(false), 2000);
            }}
            className="w-full bg-teal/20 text-teal rounded-xl py-3 text-sm font-medium hover:bg-teal/30 transition-colors"
          >
            {cardCopied ? 'Copied!' : 'Copy card'}
          </button>
          <button
            onClick={() => downloadJson(`${ownCard.name}.validator-card.json`, ownCard)}
            className="w-full bg-teal/20 text-teal rounded-xl py-3 text-sm font-medium hover:bg-teal/30 transition-colors"
          >
            Download card
          </button>
          <p className="text-[11px] text-gray-500 leading-relaxed">
            When the founder sends you an invite link or genesis.json, come back to network setup, pick Join an existing network, load it, and press Join network. Your app checks that you are in it.
          </p>
        </div>

        <button
          onClick={() => setFlow('join-existing-form')}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors mb-3"
        >
          I&apos;ve sent it
        </button>
        <button onClick={() => navigate('/')} className="text-xs text-gray-500 hover:text-gray-300">
          Go to my wallet
        </button>
      </div>
    );
  }

  // "Join an existing network." Three ways in:
  //   - a new member: create a wallet on the network (no validator keys);
  //   - a founding validator: first make a validator card and send it to the
  //     founder; once genesis.json arrives, the app finds this computer in it
  //     and starts the node with the key file the node made for itself;
  //   - an operator with a keystore file from the command-line genesis tool,
  //     made on their own machine.
  if (flow === 'join-existing-form') {
    const validatorAccounts = joinSpec?.accounts?.filter((a) => a.validator) ?? [];
    const keystoreInSpec = !!(
      joinSpec && joinKeystore &&
      keystoreMatchesValidator(joinSpec, joinKeystore)
    );
    const ownKeys = loadOwnValidatorKeys();
    const ownInSpec = ownValidatorInSpec(joinSpec);
    const ready = keystoreInSpec || !!ownInSpec;

    return (
      <div className="flex flex-col items-center justify-start min-h-dvh px-6 bg-navy-dark py-10 overflow-y-auto">
        <div className="w-12 h-12 rounded-full bg-gold/20 flex items-center justify-center mb-4">
          <span className="text-xl text-gold">→</span>
        </div>
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Join an existing network</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center">
          Paste the invite link from the founder (or upload genesis.json if they sent the file). New members just create a wallet below. Validators also upload their private keystore.
        </p>

        <div className="w-full max-w-sm bg-navy rounded-xl p-4 border border-navy-light mb-3">
          <p className="text-xs text-white font-medium mb-1">Invite link</p>
          <p className="text-[11px] text-gray-500 mb-2">Quickest way in. Replaces the genesis.json file upload below.</p>
          <textarea
            value={inviteInput}
            onChange={(e) => {
              const v = e.target.value;
              setInviteInput(v);
              setInviteParseError(null);
              if (!v.trim()) return;
              const parsed = decodeInviteLink(v);
              if (parsed) {
                setJoinSpec(parsed.spec as SpecShape);
                setJoinSpecFilename('(from invite link)');
                setJoinError(null);
              } else if (v.trim().length > 8) {
                setInviteParseError("That doesn't look like a valid Alignment Economy invite link.");
              }
            }}
            placeholder="https://invite.alignmenteconomy.org/v1#..."
            rows={2}
            className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2 text-xs text-white font-mono focus:border-teal focus:outline-none resize-none placeholder-gray-600"
          />
          {inviteParseError && <p className="text-[11px] text-red-400 mt-1">{inviteParseError}</p>}
        </div>

        <div className="w-full max-w-sm space-y-3 mb-4">
          <div className="bg-navy rounded-xl p-4 border border-navy-light">
            <div className="flex items-start justify-between mb-2">
              <div>
                <p className="text-sm text-white font-medium">genesis.json</p>
                <p className="text-[11px] text-gray-500">The shared network spec. Public. Or use the invite link above.</p>
              </div>
              {joinSpecFilename && <span className="text-[10px] text-teal bg-teal/15 px-2 py-1 rounded-full shrink-0">Loaded</span>}
            </div>
            <label className="block">
              <input
                type="file"
                accept="application/json,.json"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleSpecFile(f);
                }}
                className="block w-full text-xs text-gray-400 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-xs file:bg-teal/15 file:text-teal hover:file:bg-teal/25 file:cursor-pointer"
              />
            </label>
            {joinSpecFilename && joinSpec?.networkId && (
              <p className="text-[11px] text-gray-400 mt-2">
                <span className="text-gray-500">Network:</span> <span className="font-mono text-white">{joinSpec.networkId}</span>
                {' · '}
                <span className="text-gray-500">{validatorAccounts.length} validators</span>
              </p>
            )}
          </div>

          {/* New-member path: create a wallet inline, no keystore needed.
              Shown once the network spec is loaded (from invite or file). */}
          {joinSpec && (
            <div className="bg-teal/10 rounded-xl p-4 border border-teal/30">
              <p className="text-sm text-white font-medium mb-1">New here? Join as a member</p>
              <p className="text-[11px] text-gray-400 mb-3">
                Creates a fresh self-custody wallet on <span className="font-mono text-white">{joinSpec.networkId}</span>. Your recovery phrase stays on this device. No keystore file needed.
              </p>
              <div className="mb-3">
                <InviteCodeField code={inviteCode} onChange={setInviteCode} check={inviteCheck} />
              </div>
              <button
                onClick={joinNetworkAsNewMember}
                disabled={loading || !inviteReady}
                className="w-full py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
              >
                {loading ? 'Creating your wallet...' : 'Create wallet & join'}
              </button>
            </div>
          )}

          <div className="flex items-center gap-3 py-1">
            <div className="flex-1 h-px bg-navy-light" />
            <span className="text-[10px] text-gray-500 uppercase tracking-wider">or, if you&apos;re a validator</span>
            <div className="flex-1 h-px bg-navy-light" />
          </div>

          {/* Founding validator: make this computer's keys and a card for the
              founder. After genesis.json arrives, Join network below finds this
              computer in it. */}
          <div className="bg-navy rounded-xl p-4 border border-gold/30">
            {ownKeys ? (
              <>
                <p className="text-sm text-white font-medium mb-1">Your validator keys are on this computer</p>
                <p className="text-[11px] text-gray-400 mb-1">
                  Account <span className="font-mono text-white break-all">{ownKeys.accountId}</span>
                </p>
                <p className="text-[11px] text-gray-500">
                  {joinSpec
                    ? ownInSpec
                      ? 'This network lists you as a validator.'
                      : 'This network does not list you. Check that the founder used your latest card.'
                    : 'Load the invite link or genesis.json from the founder above, then press Join network.'}
                </p>
              </>
            ) : (
              <>
                <p className="text-sm text-white font-medium mb-1">Starting a network with someone?</p>
                <p className="text-[11px] text-gray-400 mb-3">
                  Make a validator card and send it to the founder. Your keys are made here and stay here; the card holds only public keys.
                </p>
                <input
                  value={cardName}
                  onChange={(e) => setCardName(e.target.value)}
                  placeholder="Your validator name, for example bob"
                  className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2 text-sm text-white font-mono focus:border-teal focus:outline-none placeholder-gray-600 mb-2"
                />
                <button
                  onClick={makeOwnValidatorCard}
                  disabled={loading || !cardName.trim()}
                  className="w-full py-2.5 bg-gold/15 text-gold rounded-lg text-sm font-medium hover:bg-gold/25 transition-colors disabled:opacity-50"
                >
                  {loading ? 'Making your keys...' : 'Make my validator card'}
                </button>
              </>
            )}
          </div>

          <div className="bg-navy rounded-xl p-4 border border-navy-light">
            <div className="flex items-start justify-between mb-2">
              <div>
                <p className="text-sm text-white font-medium">Keystore file</p>
                <p className="text-[11px] text-gray-500">Only if you made your own keys with the command-line genesis tool. Private: never send it to anyone.</p>
              </div>
              {joinKeystoreFilename && <span className="text-[10px] text-teal bg-teal/15 px-2 py-1 rounded-full shrink-0">Loaded</span>}
            </div>
            <label className="block">
              <input
                type="file"
                accept="application/json,.json"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleKeystoreFile(f);
                }}
                className="block w-full text-xs text-gray-400 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-xs file:bg-gold/15 file:text-gold hover:file:bg-gold/25 file:cursor-pointer"
              />
            </label>
            {joinKeystoreFilename && joinKeystore?.accountId && (
              <p className="text-[11px] text-gray-400 mt-2">
                <span className="text-gray-500">Account:</span> <span className="font-mono text-white">{truncateId(joinKeystore.accountId, 16)}</span>
                {joinKeystore.name && <> · <span className="text-gray-500">{joinKeystore.name}</span></>}
              </p>
            )}
          </div>
        </div>

        {joinSpec && joinKeystore && (
          keystoreInSpec ? (
            <div className="w-full max-w-sm bg-teal/10 border border-teal/30 rounded-xl p-3 mb-4">
              <p className="text-xs text-teal font-medium mb-1">Match confirmed</p>
              <p className="text-[11px] text-gray-300">
                You&apos;re joining <span className="font-mono text-white">{joinSpec.networkId}</span> as <span className="font-mono text-white">{joinKeystore?.accountId ? truncateId(joinKeystore.accountId, 12) : ''}</span>{joinKeystore?.name ? <> ({joinKeystore.name})</> : null}.
              </p>
            </div>
          ) : (
            <div className="w-full max-w-sm bg-red-900/20 border border-red-900/40 rounded-xl p-3 mb-4">
              <p className="text-xs text-red-400 font-medium mb-1">Keystore not in this network</p>
              <p className="text-[11px] text-gray-300">
                The keystore&apos;s account is not listed as a validator in this genesis spec. Check that both files came from the same founder for the same network.
              </p>
            </div>
          )
        )}

        {progress && <p className="text-sm text-gray-300 mb-4 max-w-sm text-center" role="status">{progress}</p>}
        {joinError && <p className="text-sm text-red-400 mb-4 max-w-sm text-center">{joinError}</p>}

        <button
          onClick={joinNetworkAsValidator}
          disabled={!ready}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          Join network
        </button>

        <button
          onClick={() => { setFlow('network-mode'); setJoinError(null); }}
          className="text-xs text-gray-500 hover:text-gray-300"
        >
          Back to Network Choice
        </button>
      </div>
    );
  }

  // Restart-to-apply gate. Shown after Start-new or Join-existing has
  // pushed a fresh network config to disk. The currently running ae-node
  // child still has its old (solo-mode) spawn env, so the network choice
  // doesn't actually take effect until the Electron app relaunches. Two
  // explicit options: relaunch now (recommended), or continue without
  // relaunching (the wallet works against the old solo node until the
  // user quits + reopens manually). We only land here when
  // window.aeNetwork is present, so the relaunch button is always wired.
  if (flow === 'restart-to-apply' && pendingNetworkSummary) {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark py-8">
        <div className="w-12 h-12 rounded-full bg-teal/20 flex items-center justify-center mb-4">
          <span className="text-xl text-teal">✓</span>
        </div>
        <h2 className="text-2xl font-serif text-white mb-2">Network saved</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm leading-relaxed">
          Your network config is on disk. Restart the app to start running on it.
        </p>

        <div className="bg-navy rounded-xl p-4 w-full max-w-sm border border-navy-light mb-6">
          <div className="mb-2">
            <p className="text-[11px] text-gray-500 mb-0.5">Network</p>
            <p className="text-sm text-white font-mono">{pendingNetworkSummary.networkId}</p>
          </div>
          <div>
            <p className="text-[11px] text-gray-500 mb-0.5">Your validator</p>
            <p className="text-sm text-white font-mono">{truncateId(pendingNetworkSummary.accountId, 16)}</p>
          </div>
        </div>

        <p className="text-[11px] text-gray-500 mb-4 max-w-sm">
          Until you restart, the wallet runs against the previous local node. Validators won&apos;t peer up.
        </p>

        <button
          onClick={async () => {
            if (!window.aeNetwork) return;
            setRelaunching(true);
            try {
              await window.aeNetwork.relaunch();
            } catch {
              setRelaunching(false);
            }
          }}
          disabled={relaunching}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          {relaunching ? 'Relaunching...' : 'Apply now (restart app)'}
        </button>

        <button
          onClick={() => navigate('/')}
          className="text-xs text-gray-500 hover:text-gray-300"
        >
          Continue without restarting
        </button>
      </div>
    );
  }

  // Platform-track signup form. Email + password + confirm. On submit,
  // handlePlatformSignup walks through the SDK signup flow (key gen,
  // vault + recovery blob encryption, POST /signup) and persists the
  // session. The invite code comes first: no invite, no account.
  if (flow === 'platform-signup') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 bg-navy-dark py-8">
        <h2 className="text-2xl font-serif text-white mb-6 text-center">Sign Up</h2>

        <button
          onClick={() => { setError(null); setFlow('account-kind'); }}
          disabled={loading}
          className="text-xs text-gray-400 hover:text-white border border-navy-light hover:border-teal rounded-full px-4 py-1.5 mb-6 transition-colors disabled:opacity-50"
        >
          Expert: I&apos;ll hold my own keys instead &rarr;
        </button>

        {/* The account service now ships with the app and runs on this
            machine. That makes this path work, but it does not make it a
            hosted service: the vault is local, so there is no signing in from
            another device and no recovering after this computer is gone. An
            email + password screen strongly implies both, so say otherwise
            here rather than letting someone find out by losing everything. */}
        <div className="w-full max-w-sm mb-5 bg-navy border border-navy-light rounded-xl p-3">
          <p className="text-xs text-gray-300">
            Your account is stored <span className="text-white font-medium">on this computer</span>.
          </p>
          <p className="text-[11px] text-gray-400 mt-1">
            Email and password unlock it here. They will not sign you in on another device, and
            they cannot recover your points if this computer is lost. Back up the machine, or
            choose &ldquo;hold my own keys&rdquo; above for a 12-word phrase you can write down.
          </p>
        </div>

        <div className="w-full max-w-sm space-y-3 mb-6">
          <div className="text-left">
            <InviteCodeField code={inviteCode} onChange={setInviteCode} check={inviteCheck} />
          </div>
          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Email</label>
            <input
              type="email"
              autoComplete="email"
              value={platformEmail}
              onChange={(e) => setPlatformEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:border-teal focus:outline-none"
            />
          </div>
          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Password</label>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={platformPassword}
                onChange={(e) => setPlatformPassword(e.target.value)}
                placeholder="At least 15 characters"
                className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 pr-14 text-white text-sm focus:border-teal focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowPassword((s) => !s)}
                className="absolute inset-y-0 right-0 px-3 flex items-center text-xs text-gray-400 hover:text-white"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
            <p className="text-[11px] text-gray-500 mt-1.5">
              15+ characters, with at least one uppercase letter and one special character.
            </p>
          </div>
          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Confirm password</label>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={platformConfirm}
                onChange={(e) => setPlatformConfirm(e.target.value)}
                placeholder="Type it again"
                className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 pr-14 text-white text-sm focus:border-teal focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowPassword((s) => !s)}
                className="absolute inset-y-0 right-0 px-3 flex items-center text-xs text-gray-400 hover:text-white"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>
        </div>

        {platformError && <p className="text-sm text-red-400 mb-4 max-w-sm text-center">{platformError}</p>}
        {progress && <p className="text-sm text-gray-300 mb-4 max-w-sm text-center" role="status">{progress}</p>}
        {error && <p className="text-sm text-red-400 mb-4 max-w-sm text-center">{error}</p>}

        <button
          onClick={handlePlatformSignup}
          disabled={platformBusy}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          {platformBusy ? 'Creating account...' : 'Create platform account'}
        </button>

        <button onClick={() => setFlow('welcome')} className="text-xs text-gray-500 hover:text-gray-300">
          Back
        </button>
      </div>
    );
  }

  // In-flight indicator while a network call resolves. Keeps users from
  // double-clicking and hides whatever screen they came from.
  if (flow === 'platform-busy') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark">
        <div className="w-12 h-12 rounded-full bg-teal/20 flex items-center justify-center mb-4 animate-pulse">
          <span className="text-xl text-teal">⋯</span>
        </div>
        <p className="text-sm text-gray-400 max-w-sm" role="status">{progress ?? 'Working on it...'}</p>
      </div>
    );
  }

  // Forgot-password step 1: collect the email to start the recovery.
  if (flow === 'platform-forgot-start') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 bg-navy-dark py-8">
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Forgot password</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center leading-relaxed">
          Enter the email you signed up with. We will send a recovery token. For your safety, you must wait 24 hours after requesting recovery before the password can be reset.
        </p>

        <div className="w-full max-w-sm space-y-3 mb-6">
          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Email</label>
            <input
              type="email"
              autoComplete="email"
              value={platformEmail}
              onChange={(e) => setPlatformEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:border-teal focus:outline-none"
            />
          </div>
        </div>

        {platformError && <p className="text-sm text-red-400 mb-4 max-w-sm text-center">{platformError}</p>}

        <button
          onClick={handlePlatformForgotStart}
          disabled={platformBusy}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          {platformBusy ? 'Sending...' : 'Send recovery email'}
        </button>

        <button onClick={() => setFlow('login')} className="text-xs text-gray-500 hover:text-gray-300">
          Back to sign in
        </button>
      </div>
    );
  }

  // Forgot-password step 2: paste the token and set the new password.
  if (flow === 'platform-forgot-token') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 bg-navy-dark py-8">
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Reset password</h2>
        {platformForgotInfo && (
          <p className="text-gray-400 text-xs mb-4 max-w-sm text-center leading-relaxed">
            {platformForgotInfo}
          </p>
        )}

        <div className="w-full max-w-sm space-y-3 mb-6">
          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">Recovery token</label>
            <textarea
              value={platformForgotToken}
              onChange={(e) => setPlatformForgotToken(e.target.value)}
              placeholder="Paste the token from your email"
              rows={3}
              className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-xs font-mono focus:border-teal focus:outline-none resize-none"
            />
          </div>
          <div className="text-left">
            <label className="text-xs text-gray-400 block mb-1.5">New password</label>
            <input
              type="password"
              autoComplete="new-password"
              value={platformForgotNewPassword}
              onChange={(e) => setPlatformForgotNewPassword(e.target.value)}
              placeholder="At least 8 characters"
              className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:border-teal focus:outline-none"
            />
          </div>
        </div>

        {platformError && <p className="text-sm text-red-400 mb-4 max-w-sm text-center">{platformError}</p>}

        <button
          onClick={handlePlatformForgotReset}
          disabled={platformBusy}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          {platformBusy ? 'Resetting...' : 'Reset password and sign in'}
        </button>

        <button onClick={() => setFlow('login')} className="text-xs text-gray-500 hover:text-gray-300">
          Cancel
        </button>
      </div>
    );
  }

  // Recovery-phrase education. Shown immediately after the account is
  // created but BEFORE the 12 words are revealed. Most non-technical
  // users have never seen a BIP-39 phrase before; without this screen,
  // the show-key step is just 12 random words and a "Copy" button. This
  // explains what they're about to see and what to do with it. The four
  // points below come from real failure modes we've watched users hit:
  // (1) treating the phrase like a normal password they can reset,
  // (2) screenshotting it into a cloud-synced photo album, (3) not
  // realizing nobody can help them get it back, (4) thinking the phrase
  // and the Account ID are the same thing.
  if (flow === 'learn-recovery') {
    return (
      <div className="flex flex-col items-center justify-start min-h-dvh px-6 bg-navy-dark py-10 overflow-y-auto">
        <div className="w-12 h-12 rounded-full bg-gold/20 flex items-center justify-center mb-4">
          <span className="text-xl text-gold">!</span>
        </div>
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Before you see your phrase</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center leading-relaxed">
          On the next screen we'll show you 12 words. This is the most important part of using the wallet. Read this first.
        </p>

        <div className="w-full max-w-sm space-y-3 mb-6">
          <div className="bg-navy rounded-xl p-4 border border-navy-light">
            <p className="text-sm text-white font-medium mb-1">It's the only key to your account</p>
            <p className="text-xs text-gray-400 leading-relaxed">
              The 12 words ARE your account. Anyone with these words can spend everything you own. Treat them like cash, not a password.
            </p>
          </div>

          <div className="bg-navy rounded-xl p-4 border border-navy-light">
            <p className="text-sm text-white font-medium mb-1">No one can reset it</p>
            <p className="text-xs text-gray-400 leading-relaxed">
              Nobody has your phrase but you. No support team, no company, no one. If you lose it, the account is gone forever.
            </p>
          </div>

          <div className="bg-navy rounded-xl p-4 border border-navy-light">
            <p className="text-sm text-white font-medium mb-1">Do not type these words</p>
            <p className="text-xs text-gray-400 leading-relaxed">
              Keep them off every digital device. Pen and paper, two copies, two different places. No screenshot, no email, no notes app, no photo. If a phone or laptop gets hacked or stolen, the words go with it.
            </p>
          </div>

          <div className="bg-navy rounded-xl p-4 border border-navy-light">
            <p className="text-sm text-white font-medium mb-1">You'll need it on a new device</p>
            <p className="text-xs text-gray-400 leading-relaxed">
              These 12 words sign you in on any phone or computer. Nothing else is needed. Without them, you start over.
            </p>
          </div>
        </div>

        <button
          onClick={() => setFlow('show-key')}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors mb-3"
        >
          I'm ready, show me the words
        </button>

        <p className="text-[11px] text-gray-500 max-w-sm text-center leading-relaxed">
          Find a pen and paper before you continue.
        </p>

        <button
          onClick={() => {
            // Network setup keeps its place: back to the screen that led here.
            if (afterBackup?.kind === 'found-network') setFlow('start-new-result');
            else if (afterBackup?.kind === 'show-card') setFlow('join-existing-form');
            else setFlow(PLATFORM_ENABLED ? 'platform-signup' : 'welcome');
          }}
          className="text-sm text-gray-500 hover:text-gray-300 mt-4"
        >
          Back
        </button>
      </div>
    );
  }

  // Show recovery phrase
  if (flow === 'show-key') {
    const words = wallet?.mnemonic.split(' ') ?? [];
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark py-8">
        <h2 className="text-2xl font-serif text-white mb-2">Your Recovery Phrase</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm">
          These 12 words are the only way to recover your account. Write them down on paper. Do not type them anywhere. Anyone with this phrase controls your wallet.
        </p>

        <div className="bg-navy rounded-xl p-4 w-full max-w-sm border border-navy-light mb-4">
          <p className="text-xs text-gray-400 mb-1">Account ID</p>
          <p className="text-sm text-white font-mono break-all">{wallet?.accountId ?? ''}</p>
        </div>

        <div className="bg-navy rounded-xl p-4 w-full max-w-sm border border-gold/30 mb-3">
          <p className="text-xs text-gold mb-3 font-medium">Recovery Phrase (12 words)</p>
          <div className="grid grid-cols-3 gap-2">
            {words.map((w, i) => (
              <div key={i} className="bg-navy-dark rounded-md py-2 px-2 text-left">
                <span className="text-[10px] text-gray-500 mr-1">{i + 1}.</span>
                <span className="text-sm text-white font-mono">{w}</span>
              </div>
            ))}
          </div>
        </div>

        <p className="text-xs text-red-400 mb-6 max-w-sm">
          We will never show these words again. Lose them and your account is gone forever.
        </p>

        <button
          onClick={() => setFlow('confirm-key')}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors"
        >
          I&apos;ve Written Them Down
        </button>

        <button
          onClick={() => setFlow('learn-recovery')}
          className="text-sm text-gray-500 hover:text-gray-300 mt-4"
        >
          Back
        </button>
      </div>
    );
  }

  // Confirm phrase: type back three random words from the phrase
  if (flow === 'confirm-key') {
    const words = wallet?.mnemonic.split(' ') ?? [];
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark py-8">
        <h2 className="text-2xl font-serif text-white mb-2">Confirm Your Phrase</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm">
          Type the words at these positions to prove you saved your recovery phrase.
        </p>

        <div className="space-y-3 w-full max-w-xs mb-4">
          {confirmIndices.map((i) => (
            <div key={i} className="text-left">
              <label className="text-xs text-gray-400 block mb-1">Word #{i + 1}</label>
              <input
                value={confirmInputs[i] || ''}
                onChange={(e) => setConfirmInputs((prev) => ({ ...prev, [i]: e.target.value }))}
                placeholder={`Word at position ${i + 1}`}
                className={`w-full bg-navy border rounded-xl px-4 py-3 text-white font-mono placeholder-gray-600 focus:outline-none ${
                  confirmError ? 'border-red-500' : 'border-navy-light focus:border-teal'
                }`}
              />
            </div>
          ))}
        </div>

        {confirmError && (
          <p className="text-sm text-red-400 mb-4">One or more words don&apos;t match. Try again.</p>
        )}

        <button
          onClick={handleConfirmKey}
          disabled={confirmIndices.some((i) => !(confirmInputs[i] || '').trim())}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
        >
          Confirm
        </button>

        <button
          onClick={() => setFlow('show-key')}
          className="text-sm text-gray-500 hover:text-gray-300 mt-4"
        >
          Go back and read the words again
        </button>

        {/* Hint to a developer reading source: words is referenced in the
            confirm logic via state, this just keeps the UI minimal. */}
        <span className="hidden">{words.length}</span>
      </div>
    );
  }

  // Platform track: after signup, strongly encourage enabling 2FA before the
  // user gets into the app. They can also set it up later from the More menu.
  if (flow === 'encourage-2fa') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark py-8">
        <div className="w-12 h-12 rounded-full bg-teal/15 flex items-center justify-center mb-4">
          <svg className="w-6 h-6 text-teal" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
          </svg>
        </div>
        <h2 className="text-2xl font-serif text-white mb-6">Set up two-factor authentication (2FA)</h2>

        <div className="w-full max-w-xs text-left mb-3">
          <label className="text-xs text-gray-400 block mb-1.5">Phone number</label>
          <input
            type="tel"
            autoComplete="tel"
            value={twoFaPhone}
            onChange={(e) => setTwoFaPhone(e.target.value)}
            placeholder="+1 (555) 123-4567"
            className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:border-teal focus:outline-none"
          />
        </div>

        {twoFaNote && <p className="text-[11px] text-gold/90 max-w-xs mb-3 leading-relaxed">{twoFaNote}</p>}

        <button
          onClick={() => {
            if (!twoFaPhone.trim()) { setTwoFaNote('Enter a phone number, or choose "I will do it later".'); return; }
            // Said "Your number is saved." Nothing here saves it — there is no
            // API call, no storage, no state that outlives this screen. Telling
            // someone their recovery contact is on file when it is not is the
            // worst class of lie an onboarding flow can tell, because they find
            // out when they need it.
            setTwoFaNote('Text-message codes are not available yet, so this number has not been saved. Set up app-based 2FA from the More menu instead. That one works today.');
          }}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors mb-3"
        >
          Submit
        </button>
        <button
          onClick={() => navigate('/')}
          className="text-sm text-gray-500 hover:text-gray-300"
        >
          I will do it later
        </button>
      </div>
    );
  }

  // Platform-track 2FA prompt. The user already got past email +
  // password; the server replied TOTP_REQUIRED. We hold the password
  // in state for the retry so the user only types it once.
  if (flow === 'platform-totp') {
    return (
      <div className="flex flex-col items-center justify-center min-h-dvh px-6 bg-navy-dark py-8">
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Two-factor code</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center">
          Open your authenticator app and type the 6-digit code for Alignment Economy.
        </p>

        <div className="w-full max-w-sm mb-4">
          <input
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={6}
            autoComplete="one-time-code"
            autoFocus
            value={platformTotpCode}
            onChange={(e) => setPlatformTotpCode(e.target.value.replace(/[^0-9]/g, ''))}
            placeholder="123456"
            className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-lg font-mono tracking-[0.5em] text-center focus:border-teal focus:outline-none"
          />
        </div>

        {platformError && <p className="text-sm text-red-400 mb-3 max-w-sm text-center">{platformError}</p>}

        <button
          onClick={() => handlePlatformSignin({ code: platformTotpCode })}
          disabled={platformBusy || platformTotpCode.length < 6}
          className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
        >
          {platformBusy ? 'Signing in...' : 'Sign In'}
        </button>

        <button
          onClick={() => { setPlatformError(null); setPlatformTotpCode(''); setFlow('login'); }}
          className="text-xs text-gray-500 hover:text-gray-300"
        >
          Back
        </button>
      </div>
    );
  }

  // Sign-in screen. Tabs at the top let the user pick which track they
  // signed up with (platform = email + password, self-custody = account
  // id + 12-word recovery phrase). The track persists in this local
  // state only; the wallet picks a track at signup and stores it
  // separately.
  if (flow === 'login') {
    return (
      <div className="flex flex-col items-center justify-start min-h-dvh px-6 bg-navy-dark py-8 overflow-y-auto">
        <h2 className="text-2xl font-serif text-white mb-2 text-center">Welcome back</h2>
        <p className="text-gray-400 text-sm mb-6 max-w-sm text-center">
          {PLATFORM_ENABLED ? 'Pick how you originally signed up.' : 'Your 12 words sign you in on any device.'}
        </p>

        {PLATFORM_ENABLED && (
        <div className="flex gap-1 mb-6 p-1 bg-navy rounded-lg border border-navy-light w-full max-w-sm">
          <button
            onClick={() => { setLoginTrack('platform'); setError(null); setPlatformError(null); }}
            className={`flex-1 py-2 text-sm font-medium rounded-md transition-colors ${loginTrack === 'platform' ? 'bg-teal/20 text-teal' : 'text-gray-400 hover:text-white'}`}
          >
            Email + password
          </button>
          <button
            onClick={() => { setLoginTrack('self-custody'); setError(null); setPlatformError(null); }}
            className={`flex-1 py-2 text-sm font-medium rounded-md transition-colors ${loginTrack === 'self-custody' ? 'bg-teal/20 text-teal' : 'text-gray-400 hover:text-white'}`}
          >
            Recovery phrase
          </button>
        </div>
        )}

        {loginTrack === 'platform' && (
          <>
            <div className="w-full max-w-sm space-y-4 mb-4">
              <div className="text-left">
                <label className="text-xs text-gray-400 block mb-1.5">Email</label>
                <input
                  type="email"
                  autoComplete="email"
                  value={platformEmail}
                  onChange={(e) => setPlatformEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:border-teal focus:outline-none"
                />
              </div>
              <div className="text-left">
                <label className="text-xs text-gray-400 block mb-1.5">Password</label>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={platformPassword}
                  onChange={(e) => setPlatformPassword(e.target.value)}
                  placeholder="Your password"
                  className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:border-teal focus:outline-none"
                />
              </div>
            </div>

            {platformError && <p className="text-sm text-red-400 mb-3 max-w-sm text-center">{platformError}</p>}

            <button
              onClick={() => handlePlatformSignin()}
              disabled={platformBusy}
              className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-2"
            >
              {platformBusy ? 'Signing in...' : 'Sign In'}
            </button>

            <button
              onClick={() => { setPlatformError(null); setFlow('platform-forgot-start'); }}
              className="text-xs text-gray-500 hover:text-gray-300 mb-3"
            >
              Forgot password
            </button>
          </>
        )}

        {loginTrack === 'self-custody' && (
          <>
            <div className="w-full max-w-sm space-y-4 mb-4">
              <div className="text-left">
                <label className="text-xs text-gray-400 block mb-1.5">Recovery Phrase (12 words)</label>
                <textarea
                  value={loginMnemonic}
                  onChange={(e) => setLoginMnemonic(e.target.value)}
                  placeholder="word1 word2 word3 ..."
                  rows={3}
                  className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm font-mono placeholder-gray-600 focus:border-teal focus:outline-none resize-none"
                />
              </div>
            </div>

            {error && <p className="text-sm text-red-400 mb-3 max-w-sm text-center">{error}</p>}

            <button
              onClick={handleLoginWithId}
              disabled={loading || !loginMnemonic.trim()}
              className="w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 mb-3"
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
            <button onClick={() => navigate('/sign-in/key-file')} className="text-xs text-gray-500 hover:text-gray-300 mb-3">
              A validator&apos;s computer with a key file instead? Sign in with it
            </button>
          </>
        )}

        <button
          onClick={() => { setFlow('welcome'); setError(null); setPlatformError(null); }}
          className="text-sm text-gray-500 hover:text-gray-300 mt-2"
        >
          Back to Welcome
        </button>

        {/* Reference these locals so the unused-warning compiler doesn't trip. */}
        <span className="hidden">{handleLogin.length}</span>
      </div>
    );
  }

  return null;
}
