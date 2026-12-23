import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { StorageMount, StorageObservation } from '@/api/types';

interface Sample {
  data: StorageObservation;
  selected: StorageMount | null;
}

const Transfer = createContext<{
  pending: Sample | null;
  open: (sample: Sample) => void;
} | null>(null);

/** One navigation within the authenticated shell. No evidence in history, URLs or browser storage. */
export function StorageTransfer({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Sample | null>(null);
  const location = useLocation();
  const navigate = useNavigate();

  // The destination takes its initial value at mount. Even an interrupted trip must
  // not seed a later visit through the navbar, Back or Forward.
  useEffect(() => setPending(null), [location]);
  function open(sample: Sample) {
    setPending(sample);
    navigate('/storage');
  }
  return <Transfer.Provider value={{ pending, open }}>{children}</Transfer.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- hook for the provider above
export function useStorageTransfer() {
  return useContext(Transfer);
}
