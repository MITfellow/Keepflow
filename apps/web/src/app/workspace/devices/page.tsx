"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowClockwise, Check, Copy, Laptop, Warning } from "phosphor-react";
import { useDevices } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { Sheet } from "@/components/ui/Sheet";
import {
  ApiError,
  api,
  applyDeviceRevoke,
  deviceStatusLabel,
  isDeviceUnauthorized,
  shortFingerprint,
  type Device,
  type DeviceList,
} from "@/lib/api/client";
import { formatExactDate, formatRelative } from "@/lib/format";
import { cn } from "@/lib/cn";

const PAIR_COMMAND = "agentstore local pair";
const REVOKE_CONSEQUENCE =
  "This device will be refused new work at its next policy check. You can re-register it by pairing again.";

/** Devices (C-2 registry): paired machines that may run your agents locally. */
export default function DevicesPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const devices = useDevices();
  const [revokeTarget, setRevokeTarget] = React.useState<Device | null>(null);
  const [revoking, setRevoking] = React.useState(false);
  const [revokeError, setRevokeError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);

  const items = devices.data?.devices ?? [];
  const total = devices.data?.total ?? items.length;
  const unauthorized = isDeviceUnauthorized(devices.error);
  const errorMessage =
    devices.error instanceof ApiError
      ? devices.error.message
      : "Check your connection and try again.";

  const copyPairCommand = async () => {
    try {
      await navigator.clipboard.writeText(PAIR_COMMAND);
      setCopied(true);
      toast("Pairing command copied.");
    } catch {
      toast("Copy failed — select the command to copy it.", { kind: "error" });
    }
  };

  const closeRevoke = () => {
    if (revoking) return;
    setRevokeTarget(null);
    setRevokeError(null);
  };

  const confirmRevoke = async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    setRevokeError(null);
    try {
      // No optimistic update: await the server, then apply its result
      // to the cache and refresh from the source of truth.
      const result = await api.revokeDevice(revokeTarget.deviceId);
      queryClient.setQueryData<DeviceList>(["devices"], (cur) =>
        cur ? applyDeviceRevoke(cur, result) : cur,
      );
      const name = revokeTarget.name;
      setRevokeTarget(null);
      void queryClient.invalidateQueries({ queryKey: ["devices"] });
      toast(`${name} revoked.`);
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : "Could not revoke this device. Please try again.";
      setRevokeError(message);
      toast(message, { kind: "error" });
    } finally {
      setRevoking(false);
    }
  };

  return (
    <>
      <PageHeader title="Devices" />

      {devices.isLoading ? (
        <>
          <div aria-hidden className="flex flex-col gap-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-24 w-full rounded-xl" />
            ))}
          </div>
          <span role="status" className="sr-only">
            Loading devices…
          </span>
        </>
      ) : unauthorized ? (
        <StateBlock
          icon={<Laptop size={64} weight="light" aria-hidden />}
          title="Sign in to see your devices"
          body="Devices are paired to your workspace. Sign in, then refresh this page."
          action={
            <Button asChild variant="tonal">
              <Link href="/sign-in">Sign in</Link>
            </Button>
          }
        />
      ) : devices.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Devices could not load"
          body={errorMessage}
          action={
            <Button variant="tonal" onClick={() => void devices.refetch()}>
              Retry
            </Button>
          }
        />
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
          <span aria-hidden className="text-ink-3">
            <Laptop size={64} weight="light" />
          </span>
          <h2 className="type-title-3">No devices yet</h2>
          <p className="type-subhead max-w-md text-ink-2">
            No devices yet — pair a machine with <span className="type-mono">{PAIR_COMMAND}</span>{" "}
            from the Desktop app or CLI.
          </p>
          <div className="mt-2 inline-flex items-center gap-1 rounded-pill bg-surface-2 py-1 pr-1 pl-3">
            <code className="type-mono">{PAIR_COMMAND}</code>
            <Button
              variant="tonal"
              size="small"
              aria-label={`Copy pairing command: ${PAIR_COMMAND}`}
              onClick={() => void copyPairCommand()}
            >
              {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="type-subhead text-ink-2">
              {total} {total === 1 ? "paired device" : "paired devices"}
            </p>
            <Button
              variant="tonal"
              size="small"
              loading={devices.isFetching}
              onClick={() => void devices.refetch()}
            >
              <ArrowClockwise size={14} aria-hidden /> Refresh
            </Button>
          </div>

          <ul aria-label="Paired devices" className="mt-4 divide-y divide-line rounded-xl border border-line">
            {items.map((d) => (
              <li key={d.deviceId} className="flex flex-wrap items-start gap-3 px-4 py-4">
                <span
                  aria-hidden
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-surface-2 text-ink-2"
                >
                  <Laptop size={20} aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="type-headline min-w-0 truncate" title={d.name}>
                      {d.name}
                    </p>
                    <span className="inline-flex items-center gap-1.5 rounded-pill border border-line px-2 py-0.5 type-caption font-medium">
                      <span
                        aria-hidden
                        className={cn(
                          "block h-1.5 w-1.5 rounded-full",
                          d.status === "revoked" ? "bg-ink-3" : "bg-success",
                        )}
                      />
                      {deviceStatusLabel(d.status)}
                    </span>
                  </div>
                  <p className="type-footnote mt-1 text-ink-2">
                    {d.os} · {d.arch}
                    {d.coreVersion ? ` · Core ${d.coreVersion}` : " · Core version unknown"}
                  </p>
                  <p className="type-footnote text-ink-2">
                    Fingerprint{" "}
                    <span className="type-mono" title={d.publicKeyFingerprint}>
                      {shortFingerprint(d.publicKeyFingerprint)}
                    </span>
                  </p>
                  <p className="type-footnote text-ink-2">
                    {d.lastSeenAt ? (
                      <>
                        Last seen{" "}
                        <time dateTime={d.lastSeenAt} title={formatExactDate(d.lastSeenAt)}>
                          {formatRelative(d.lastSeenAt)}
                        </time>
                      </>
                    ) : (
                      "Not seen yet"
                    )}{" "}
                    · Paired{" "}
                    <time dateTime={d.createdAt} title={formatExactDate(d.createdAt)}>
                      {formatExactDate(d.createdAt)}
                    </time>
                  </p>
                </div>
                {d.status === "active" ? (
                  <Button
                    variant="destructive-plain"
                    size="small"
                    aria-label={`Revoke ${d.name}`}
                    onClick={() => {
                      setRevokeError(null);
                      setRevokeTarget(d);
                    }}
                  >
                    Revoke
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}

      <Sheet
        open={Boolean(revokeTarget)}
        onOpenChange={(o) => {
          if (!o) closeRevoke();
        }}
        title={revokeTarget ? `Revoke ${revokeTarget.name}?` : "Revoke device"}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="plain" disabled={revoking} onClick={closeRevoke}>
              Cancel
            </Button>
            <Button variant="destructive-plain" loading={revoking} onClick={() => void confirmRevoke()}>
              Revoke device
            </Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">{REVOKE_CONSEQUENCE}</p>
        {revokeError ? (
          <p role="alert" className="type-footnote mt-3 text-danger">
            {revokeError}
          </p>
        ) : null}
      </Sheet>
    </>
  );
}
