/**
 * Connection lifecycle (adapted from aztec-private-voting): a reducer keyed by
 * network + a module-level cache of in-flight connections so StrictMode's
 * double-mounted effect can't create two wallets.
 */
import { useCallback, useEffect, useReducer, type Dispatch } from "react";

import { VoiceClient, type SetupPhase } from "./aztec/voice_client.ts";
import type { Deployment } from "./aztec/deployment.ts";

type ConnectingPhase = Exclude<SetupPhase, "done" | "error">;

export type ConnState =
  | { phase: ConnectingPhase }
  | { phase: "done"; client: VoiceClient }
  | { phase: "error"; message: string };

export type ConnMap = Record<string, ConnState>;

type ConnAction =
  | { type: "phase"; network: string; phase: ConnectingPhase }
  | { type: "ready"; network: string; client: VoiceClient }
  | { type: "failed"; network: string; message: string }
  | { type: "reset"; network: string };

function connReducer(state: ConnMap, action: ConnAction): ConnMap {
  switch (action.type) {
    case "phase":
      return { ...state, [action.network]: { phase: action.phase } };
    case "ready":
      return { ...state, [action.network]: { phase: "done", client: action.client } };
    case "failed":
      return { ...state, [action.network]: { phase: "error", message: action.message } };
    case "reset": {
      const { [action.network]: _removed, ...rest } = state;
      return rest;
    }
  }
}

const connections = new Map<string, Promise<VoiceClient>>();

function openConnection(deployment: Deployment, dispatch: Dispatch<ConnAction>): () => void {
  const network = deployment.network;
  let cancelled = false;

  let pending = connections.get(network);
  if (!pending) {
    pending = VoiceClient.connect(deployment, (phase) => {
      if (phase !== "done" && phase !== "error") {
        dispatch({ type: "phase", network, phase });
      }
    });
    connections.set(network, pending);
  }

  void (async () => {
    try {
      const client = await pending;
      if (!cancelled) dispatch({ type: "ready", network, client });
    } catch (err) {
      if (cancelled) return;
      connections.delete(network);
      dispatch({
        type: "failed",
        network,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  return () => {
    cancelled = true;
  };
}

export function useConnections(deployment: Deployment | null) {
  const [conns, dispatch] = useReducer(connReducer, {});

  useEffect(() => {
    if (deployment) return openConnection(deployment, dispatch);
  }, [deployment]);

  const reset = useCallback((network: string) => {
    connections.delete(network);
    dispatch({ type: "reset", network });
  }, []);

  return { conns, reset };
}
