// Read a code made on another device: with the camera (its QR parts, in any
// order) or pasted as text.

import { useRef, useState } from 'react';
import { QrScanner } from '../QrScanner';
import { CodePartCollector } from '../../lib/human-ops';

export function CodeInput({
  prefix,
  what,
  scanLabel,
  checking,
  onCode,
}: {
  /** The code's first word, e.g. AEMEET1. */
  prefix: string;
  /** "meeting code" */
  what: string;
  scanLabel: string;
  checking: boolean;
  onCode: (code: string) => void;
}) {
  const [text, setText] = useState('');
  const [camera, setCamera] = useState(false);
  const [progress, setProgress] = useState<{ have: number; of: number } | null>(null);
  const [problem, setProblem] = useState('');
  const collector = useRef(new CodePartCollector([prefix]));

  function onScan(scanned: string) {
    const step = collector.current.add(scanned);
    if (step.kind === 'code') {
      setCamera(false);
      setProgress(null);
      setText(step.code);
      collector.current = new CodePartCollector([prefix]);
      onCode(step.code);
    } else if (step.kind === 'part') {
      setProblem('');
      setProgress({ have: step.have, of: step.of });
    } else if (/^[0-9a-fA-F]{40}$/.test(step.text)) {
      setProblem(`That's an account number, not a ${what}.`);
    } else {
      setProblem(`That QR code isn't an Alignment Economy ${what}.`);
    }
  }

  return (
    <div className="space-y-3">
      {camera ? (
        <QrScanner label={scanLabel} onText={onScan} onClose={() => setCamera(false)} />
      ) : (
        <button
          onClick={() => { setCamera(true); setProblem(''); }}
          className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors"
        >
          Scan the code with the camera
        </button>
      )}
      {progress && progress.have > 0 && (
        <p role="status" className="text-xs text-teal">
          Got {progress.have} of {progress.of} parts. Keep the camera on the other screen.
        </p>
      )}
      <div className="space-y-2">
        <label htmlFor={`${prefix}-text`} className="text-xs text-gray-400 block">Or paste the code</label>
        <textarea
          id={`${prefix}-text`}
          value={text}
          onChange={(e) => { setText(e.target.value); setProblem(''); }}
          placeholder={`${prefix}...`}
          spellCheck={false}
          className="w-full h-28 bg-navy border border-navy-light rounded-xl p-3 text-xs text-white font-mono break-all placeholder-gray-600 focus:border-teal focus:outline-none"
        />
        <button
          onClick={() => onCode(text)}
          disabled={!text.trim() || checking}
          className="w-full py-3 rounded-xl border border-teal text-sm text-teal font-medium hover:bg-teal/10 transition-colors disabled:opacity-50"
        >
          {checking ? 'Checking...' : 'Check the code'}
        </button>
      </div>
      {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}
    </div>
  );
}
