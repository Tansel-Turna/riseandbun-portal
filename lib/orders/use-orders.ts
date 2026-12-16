"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { initialState, startOrderSync } from "./client-sync";

export function useOrders() {
  const [state, setState] = useState(initialState);
  const feed = useRef<ReturnType<typeof startOrderSync> | null>(null);

  useEffect(() => {
    const sync = startOrderSync(setState);
    feed.current = sync;
    return () => {
      feed.current = null;
      sync.stop();
    };
  }, []);

  const refresh = useCallback(async () => {
    await feed.current?.refresh();
  }, []);

  return { ...state, refresh };
}
