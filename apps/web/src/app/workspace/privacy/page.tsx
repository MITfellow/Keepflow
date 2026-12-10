"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { DownloadSimple, Trash, Warning } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { useToast } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { cn } from "@/lib/cn";

/** Privacy and data (brief §9.16): export, delete history, delete account. */
export default function PrivacyPage() {
  const { toast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [exporting, setExporting] = React.useState(false);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [confirmWord, setConfirmWord] = React.useState("");

  const exportData = async () => {
    setExporting(true);
    try {
      await api.exportData();
      toast("Export requested. We will email you a download link when it is ready.");
    } catch {
      toast("Export could not start. Please try again.", { kind: "error" });
    } finally {
      setExporting(false);
    }
  };

  const deleteHistory = async () => {
    try {
      await api.deleteRunHistory();
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      setHistoryOpen(false);
      toast("Run history deleted. Billing and audit records are kept as required.");
    } catch {
      toast("Could not delete history. Please try again.", { kind: "error" });
    }
  };

  const deleteAccount = async () => {
    try {
      await api.deleteAccount();
      setDeleteOpen(false);
      toast("Account deleted. You have been signed out.");
      router.push("/");
    } catch {
      toast("Could not delete the account. Please try again.", { kind: "error" });
    }
  };

  return (
    <>
      <PageHeader title="Privacy and data" />
      <p className="type-subhead max-w-xl text-ink-2">
        Your data stays in your workspace. Export it any time, delete run history when you are
        done, and delete your account permanently from below.
      </p>

      <div className="mt-8 flex max-w-xl flex-col divide-y divide-line rounded-xl border border-line">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-4">
          <span className="min-w-0 flex-1">
            <span className="type-headline block">Export my data</span>
            <span className="type-footnote block text-ink-2">
              Agents, runs, reviews, billing, and settings as one archive.
            </span>
          </span>
          <Button variant="tonal" size="small" loading={exporting} onClick={() => void exportData()}>
            <DownloadSimple size={15} aria-hidden /> Export
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-4">
          <span className="min-w-0 flex-1">
            <span className="type-headline block">Delete run history</span>
            <span className="type-footnote block text-ink-2">
              Removes run transcripts. Billing and audit records stay, anonymized where required.
            </span>
          </span>
          <Button variant="secondary" size="small" onClick={() => setHistoryOpen(true)}>
            Delete
          </Button>
        </div>
      </div>

      <section aria-label="Danger zone" className="mt-10 max-w-xl border-t border-line pt-6">
        <h2 className="type-title-3 text-danger">Delete account</h2>
        <p className="type-subhead mt-1 text-ink-2">
          This permanently deletes your workspace, agents, and saved data. Financial records are
          kept anonymized for legal obligations. There is no undo.
        </p>
        <Button variant="destructive-plain" className="mt-3" onClick={() => setDeleteOpen(true)}>
          <Trash size={16} aria-hidden /> Delete my account
        </Button>
      </section>

      <Sheet
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        title="Delete run history?"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setHistoryOpen(false)}>Cancel</Button>
            <Button variant="destructive-plain" onClick={() => void deleteHistory()}>Delete history</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          All run transcripts in this workspace will be removed. Billing entries and audit events
          remain, with personal details anonymized.
        </p>
      </Sheet>

      <Sheet
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete your account?"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button
              variant="destructive-plain"
              disabled={confirmWord.trim().toUpperCase() !== "DELETE"}
              onClick={() => void deleteAccount()}
            >
              Delete account
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="type-body text-ink-2">
            Type <span className="type-mono font-semibold text-ink">DELETE</span> to confirm. This is
            permanent — your workspace, agents, and saved data will be removed.
          </p>
          <input
            value={confirmWord}
            onChange={(e) => setConfirmWord(e.target.value)}
            placeholder="Type DELETE"
            aria-label="Type DELETE to confirm"
            className={cn(
              "type-mono h-12 rounded-md bg-surface-2 px-3 tracking-widest uppercase focus:outline-none focus:ring-2 focus:ring-accent",
            )}
          />
          <p className="type-footnote flex items-start gap-2 text-ink-2">
            <Warning size={14} aria-hidden className="mt-0.5 shrink-0 text-warning" />
            Active subscriptions are cancelled. Agents stop running immediately.
          </p>
        </div>
      </Sheet>
    </>
  );
}
