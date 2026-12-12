"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Bell,
  Coin,
  CreditCard,
  Gear,
  Globe,
  Heart,
  Laptop,
  ListChecks,
  Lock,
  Play,
  Robot,
  Shield,
  SignOut,
  Ticket,
  UsersThree,
  Wrench,
} from "phosphor-react";
import { useApprovals, useInstallations, useMe, useUpdates } from "@/lib/api/hooks";
import { GroupedList, GroupedRows, ListRow } from "@/components/patterns/GroupedList";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { api } from "@/lib/api/client";
import { useToast } from "@/components/ui/Feedback";
import { formatMoney } from "@/lib/format";

/**
 * Workspace hub (brief §9.16): profile header with credits, updates
 * module, grouped navigation lists. Used by the /workspace page and
 * the mobile full-height sheet from the profile avatar.
 */
export function WorkspaceHub({ onNavigate }: { onNavigate?: () => void }) {
  const router = useRouter();
  const { toast } = useToast();
  const th = useTranslations("hub");
  const tn = useTranslations("nav");
  const me = useMe();
  const updates = useUpdates();
  const approvals = useApprovals();
  const installations = useInstallations();

  const [redeemOpen, setRedeemOpen] = React.useState(false);
  const [signOutOpen, setSignOutOpen] = React.useState(false);
  const [stopAllOpen, setStopAllOpen] = React.useState(false);
  const [reviewTargetId, setReviewTargetId] = React.useState<string | null>(null);
  const [expandedUpdate, setExpandedUpdate] = React.useState<string | null>(null);

  const pendingCount = approvals.data?.length ?? 0;
  const updateList = updates.data ?? [];

  const nav = (href: string) => () => {
    onNavigate?.();
    router.push(href);
  };

  const stopAll = async () => {
    for (const inst of installations.data ?? []) {
      await api.patchInstallation(inst.id, { state: "paused" }).catch(() => undefined);
    }
    setStopAllOpen(false);
    toast("All agents stopped. They will not run until you resume them.");
  };

  const user = me.data;
  const planLabel = user?.plan === "plus" ? "Plus" : user?.plan === "pro" ? "Pro" : user?.plan === "team" ? "Team" : th("freePlan");

  return (
    <div className="flex flex-col gap-8">
      {/* Header */}
      <header className="flex flex-wrap items-center gap-4">
        <span
          aria-hidden
          className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-surface-3 type-title-3"
        >
          {user?.name.split(" ").map((w) => w[0]).slice(0, 2).join("") ?? "AK"}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="type-title-2 truncate">{user?.name ?? "…"}</h2>
          <p className="type-subhead truncate text-ink-2">{user?.email}</p>
          <p className="mt-1">
            <span className="rounded-pill bg-ink px-2 py-0.5 type-caption font-semibold text-bg">
              {planLabel}
            </span>
          </p>
        </div>
        <div className="ml-auto shrink-0 text-right">
          <p className="type-title-1 tabular-nums">
            {user ? formatMoney(user.creditsMinor, user.countryRegion === "IN" ? "INR" : "USD") : "…"}
          </p>
          <p className="type-footnote text-ink-2">{th("credits")}</p>
          <Button
            variant="tonal"
            size="small"
            className="mt-1"
            onClick={async () => {
              try {
                const res = await api.topup();
                if (res.status === "not_configured") toast("Payments are not configured yet.", { kind: "error" });
                else toast("Checkout started in a secure window.");
              } catch {
                toast("Payments are not configured yet.", { kind: "error" });
              }
            }}
          >
            {th("addCredits")}
          </Button>
        </div>
      </header>

      {/* Updates module (only when updates exist) */}
      {updateList.length > 0 ? (
        <section aria-label="Updates available" className="rounded-xl border border-line p-4">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <h3 className="type-title-3">
              {th("updatesAvailable", { count: updateList.length })}
            </h3>
            <Button
              variant="primary"
              size="small"
              onClick={async () => {
                await api.applyUpdates().catch(() => undefined);
                toast("Updated. New permissions need review first where they widened.");
              }}
            >
              {th("updateAll")}
            </Button>
          </div>
          <ul className="mt-3 flex flex-col divide-y divide-line">
            {updateList.map((u) => (
              <li key={u.id} className="py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setExpandedUpdate(expandedUpdate === u.id ? null : u.id)}
                    aria-expanded={expandedUpdate === u.id}
                    className="type-subhead inline-flex min-h-11 min-w-0 flex-1 items-center truncate text-left font-medium focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    {u.agentName} → {u.version}
                  </button>
                  {(u.newScopes ?? []).length > 0 ? (
                    <Button variant="tonal" size="small" onClick={() => setReviewTargetId(u.id)}>
                      {th("reviewNewPermissions")}
                    </Button>
                  ) : null}
                </div>
                {expandedUpdate === u.id ? (
                  <p className="type-footnote mt-1.5 text-ink-2">
                    Fixes and clearer summaries. {(u.newScopes ?? []).length > 0
                      ? `Adds ${u.newScopes?.join(", ")} — review before updating this one.`
                      : "No new permissions."}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <GroupedList label={th("agentsGroup")}>
        <GroupedRows>
          <ListRow icon={<Robot size={17} aria-hidden />} title={tn("myAgents")} onClick={nav("/workspace/agents")} />
          <ListRow icon={<Play size={17} aria-hidden />} title={tn("runs")} onClick={nav("/workspace/runs")} />
          <ListRow icon={<ListChecks size={17} aria-hidden />} title={tn("approvals")} onClick={nav("/workspace/approvals")} badge={pendingCount} />
          <ListRow icon={<Wrench size={17} aria-hidden />} title={th("connectedTools")} onClick={nav("/tools")} />
          <ListRow icon={<Heart size={17} aria-hidden />} title={tn("wishlist")} onClick={nav("/workspace/wishlist")} />
          <ListRow
            icon={<Shield size={17} aria-hidden />}
            title={th("stopAllAgents")}
            destructive
            onClick={() => setStopAllOpen(true)}
            trailing={null}
          />
        </GroupedRows>
      </GroupedList>

      <GroupedList label={th("billingGroup")}>
        <GroupedRows>
          <ListRow icon={<Coin size={17} aria-hidden />} title={th("usageBilling")} onClick={nav("/workspace/billing")} />
          <ListRow icon={<CreditCard size={17} aria-hidden />} title={th("subscriptions")} onClick={nav("/workspace/billing/subscriptions")} />
          <ListRow icon={<CreditCard size={17} aria-hidden />} title={th("paymentMethods")} onClick={nav("/workspace/billing/payment-methods")} />
          <ListRow icon={<Ticket size={17} aria-hidden />} title={th("redeemCode")} onClick={() => setRedeemOpen(true)} />
        </GroupedRows>
      </GroupedList>

      <GroupedList label={tn("workspace")}>
        <GroupedRows>
          <ListRow icon={<UsersThree size={17} aria-hidden />} title={th("teamMembers")} onClick={nav("/workspace/team")} />
          <ListRow icon={<Laptop size={17} aria-hidden />} title="Devices" onClick={nav("/workspace/devices")} />
          <ListRow icon={<ListChecks size={17} aria-hidden />} title={th("auditLog")} onClick={nav("/workspace/audit")} />
          <ListRow icon={<Lock size={17} aria-hidden />} title={th("privacyData")} onClick={nav("/workspace/privacy")} />
        </GroupedRows>
      </GroupedList>

      <GroupedList label={th("appGroup")}>
        <GroupedRows>
          <ListRow icon={<Bell size={17} aria-hidden />} title={th("notifications")} onClick={nav("/workspace/notifications")} />
          <ListRow icon={<Gear size={17} aria-hidden />} title={th("settings")} onClick={nav("/workspace/settings")} />
          <ListRow icon={<Globe size={17} aria-hidden />} title={th("countryRegion")} value={user?.countryRegion ?? "—"} onClick={nav("/workspace/settings")} />
        </GroupedRows>
      </GroupedList>

      <button
        type="button"
        onClick={() => setSignOutOpen(true)}
        className="type-subhead inline-flex min-h-11 items-center gap-2 self-start px-2 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
      >
        <SignOut size={17} aria-hidden /> {th("signOut")}
      </button>

      <RedeemSheet open={redeemOpen} onClose={() => setRedeemOpen(false)} />
      <Sheet
        open={signOutOpen}
        onOpenChange={setSignOutOpen}
        title="Sign out?"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setSignOutOpen(false)}>Stay</Button>
            <Button
              variant="primary"
              onClick={async () => {
                await api.logout().catch(() => undefined);
                setSignOutOpen(false);
                toast("Signed out. See you soon.");
                router.push("/");
              }}
            >
              Sign out
            </Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">You can sign back in any time. Your agents stay paused while you are out.</p>
      </Sheet>
      <Sheet
        open={stopAllOpen}
        onOpenChange={setStopAllOpen}
        title="Stop all agents?"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setStopAllOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void stopAll()}>Stop all</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          Every added agent pauses immediately and will not run scheduled work until you resume it. Nothing is deleted.
        </p>
      </Sheet>
      <Sheet
        open={Boolean(reviewTargetId)}
        onOpenChange={(o) => !o && setReviewTargetId(null)}
        title="New permissions"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setReviewTargetId(null)}>Later</Button>
            <Button variant="primary" onClick={() => setReviewTargetId(null)}>Understood</Button>
          </div>
        }
      >
        {(() => {
          const target = updateList.find((u) => u.id === reviewTargetId);
          return (
            <p className="type-body text-ink-2">
              {target ? `The ${target.agentName} update asks for ` : "This update asks for "}
              <span className="font-medium text-ink">
                {(target?.newScopes ?? []).join(", ") || "new scopes"}
              </span>
              . Widened permissions stay frozen until you review and approve them in the agent’s Configure page.
            </p>
          );
        })()}
      </Sheet>
    </div>
  );
}

export function RedeemSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const [code, setCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const submit = async () => {
    const trimmed = code.replace(/[^A-Za-z0-9]/g, "");
    if (trimmed.length < 8) {
      setError("That code looks too short. Codes are 8 characters.");
      return;
    }
    setBusy(true);
    try {
      const res = await api.redeem(trimmed);
      toast(`Code redeemed. ${formatMoney(res.creditedMinor)} added.`);
      setCode("");
      setError(null);
      onClose();
    } catch {
      setError("That code is not valid. Check it and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Redeem a code"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="plain" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void submit()}>Redeem</Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2">
        <label htmlFor="redeem-code" className="type-subhead font-medium">Code</label>
        <input
          id="redeem-code"
          value={code}
          onChange={(e) => { setCode(e.target.value); setError(null); }}
          placeholder="XXXX-XXXX"
          autoComplete="off"
          className="type-mono h-12 rounded-md bg-surface-2 px-3 tracking-widest uppercase focus:outline-none focus:ring-2 focus:ring-accent"
        />
        {error ? (
          <p role="alert" className="type-footnote text-danger">{error}</p>
        ) : (
          <p className="type-footnote text-ink-2">Codes add credits instantly and can be used once.</p>
        )}
      </div>
    </Sheet>
  );
}
