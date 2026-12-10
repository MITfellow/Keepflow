/**
 * /preview/[token] (D2): server wrapper only — unwraps the route param and
 * mounts the client preview. No data is fetched at build/prerender time;
 * the preview loads in the browser via GET /dev/v1/preview/{token}.
 */
import { PreviewView } from "./PreviewView";

export default async function PreviewPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  return <PreviewView token={token} />;
}
