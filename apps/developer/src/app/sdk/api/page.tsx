import { readOpenApi } from "@/lib/openapi";
import { ApiExplorer } from "./ApiExplorer";
import { SdkNav } from "../SdkNav";

/**
 * API Explorer (SDK M7): a server-rendered reference list of every
 * /dev/v1 operation in docs/portal/openapi-dev-v1.yaml, grouped by tag.
 * `force-static` makes the YAML read happen at build time; the search
 * filter is the only client behaviour. Nothing here executes a request.
 */
export const dynamic = "force-static";

export default function SdkApiPage() {
  const document = readOpenApi();

  return (
    <>
      <SdkNav current="/sdk/api" />
      <h1>API Explorer</h1>

      <div className="notice" role="note">
        <p>
          <strong>Reference only.</strong> This page lists the Developer
          Portal API from its OpenAPI document; it does not execute requests.
          Use the CLI or an SDK to call these endpoints. Where the spec
          declares <code>x-required-scopes</code>, the required token scope is
          shown; operations without that declaration need a session or a
          scope this reference does not state — check the spec before
          calling.
        </p>
      </div>

      {document.error ? (
        <section className="panel" aria-labelledby="sdk-api-unavailable-title">
          <h2 id="sdk-api-unavailable-title">Reference not available</h2>
          <p>{document.error}</p>
          <p>
            The endpoint list could not be read, so nothing is shown here
            rather than a partial or invented list. Read{" "}
            <code>docs/portal/openapi-dev-v1.yaml</code> in the repository for
            the current reference.
          </p>
        </section>
      ) : (
        <ApiExplorer
          operations={document.operations}
          pathCount={document.pathCount}
          operationlessPaths={document.operationlessPaths}
        />
      )}
    </>
  );
}
