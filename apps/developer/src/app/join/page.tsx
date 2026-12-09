import { JoinFlow } from "./JoinFlow";

/**
 * /join (D1 UI): real multi-step onboarding. The flow itself is a client
 * component (JoinFlow.tsx); this server page only mounts it. All server
 * failures surface as honest "not connected yet" states inside the flow.
 */
export default function JoinPage() {
  return <JoinFlow />;
}
