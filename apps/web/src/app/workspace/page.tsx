import { PageHeader } from "@/components/shell/AppShell";
import { WorkspaceHub } from "@/components/domain/WorkspaceHub";

export default function WorkspacePage() {
  return (
    <>
      <PageHeader title="Workspace" />
      <div className="mx-auto max-w-2xl">
        <WorkspaceHub />
      </div>
    </>
  );
}
