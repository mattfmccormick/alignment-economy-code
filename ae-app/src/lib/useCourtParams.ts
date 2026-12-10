// The court's numbers from the node, loaded once per session (lib/courtParams.ts).

import { useEffect, useState } from 'react';
import { api } from './api';
import { courtParamsFrom, DEFAULT_COURT_PARAMS, type CourtParams } from './courtParams';

let cached: CourtParams | null = null;
let inflight: Promise<CourtParams> | null = null;

export function loadCourtParams(): Promise<CourtParams> {
  if (cached) return Promise.resolve(cached);
  inflight ??= Promise.resolve()
    .then(() => api.getParams())
    .then((r) => {
      if (r.success && r.data) {
        cached = courtParamsFrom(r.data.params);
        return cached;
      }
      return DEFAULT_COURT_PARAMS;
    })
    .catch(() => DEFAULT_COURT_PARAMS)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** The court's numbers: the network defaults at first, the node's own once loaded. */
export function useCourtParams(): CourtParams {
  const [p, setP] = useState<CourtParams>(cached ?? DEFAULT_COURT_PARAMS);
  useEffect(() => {
    let live = true;
    void loadCourtParams().then((v) => {
      if (live) setP(v);
    });
    return () => {
      live = false;
    };
  }, []);
  return p;
}
