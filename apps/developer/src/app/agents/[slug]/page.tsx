/**
 * /agents/[slug] (D2): server wrapper only — unwraps the route param and
 * mounts the client editor. No data is fetched at build/prerender time;
 * the editor loads everything in the browser.
 */
import { AgentEditor } from "./AgentEditor";

export default async function AgentPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <AgentEditor slug={slug} />;
}
