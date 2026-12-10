"use client";

import {
  Browsers,
  Code,
  CurrencyCircleDollar,
  Envelope,
  Eye,
  Funnel,
  PencilSimple,
  type IconProps,
} from "phosphor-react";
import type { PermissionScope } from "@/lib/api/contract";
import { Switch, Slider } from "@/components/ui/Controls";
import { cn } from "@/lib/cn";

/**
 * PermissionRow + RiskIndicator (brief §7.10): grouped under plain
 * headings, plain-language sentences, mono resource chips, a 6px
 * semantic dot + Caption label. Semantic color = dot and label only.
 */

export type PermissionGroup =
  | "Can read"
  | "Can change"
  | "Can send"
  | "Can spend"
  | "Can run code"
  | "Can browse"
  | "Your data";

const GROUP_ORDER: readonly PermissionGroup[] = [
  "Can read",
  "Can change",
  "Can send",
  "Can spend",
  "Can run code",
  "Can browse",
  "Your data",
];

function groupOf(scope: string): PermissionGroup {
  const s = scope.toLowerCase();
  if (s.startsWith("money") || s.includes("spend") || s.includes("payment")) return "Can spend";
  if (s.includes("send") || s.startsWith("mail:send") || s.includes("message")) return "Can send";
  if (s.includes("code") || s.includes("repo:write") || s.includes("execute")) return "Can run code";
  if (s.includes("web") || s.includes("browse")) return "Can browse";
  if (s.includes(":write") || s.includes("write") || s.includes("change") || s.includes("update")) return "Can change";
  return "Can read";
}

const GROUP_ICONS: Record<PermissionGroup, React.ComponentType<IconProps>> = {
  "Can read": Eye,
  "Can change": PencilSimple,
  "Can send": Envelope,
  "Can spend": CurrencyCircleDollar,
  "Can run code": Code,
  "Can browse": Browsers,
  "Your data": Funnel,
};

export function RiskIndicator({ risk }: { risk: PermissionScope["risk"] }) {
  const label = risk === "low" ? "Low risk" : risk === "medium" ? "Medium risk" : "High risk";
  const color =
    risk === "low" ? "bg-success text-success" : risk === "medium" ? "bg-warning text-warning" : "bg-danger text-danger";
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <span aria-hidden className={cn("block h-1.5 w-1.5 rounded-full", color.split(" ")[0])} />
      <span className={cn("type-caption font-medium", color.split(" ")[1])}>{label}</span>
    </span>
  );
}

export interface PermissionRowProps {
  permission: PermissionScope;
  /** Editable rows show a switch for optional scopes (Add flow, Configure). */
  editable?: boolean;
  enabled?: boolean;
  onEnabledChange?: (v: boolean) => void;
  /** Show the spending slider variant (money:spend rows in editable mode). */
  spendCapMinor?: number;
  onSpendCapChange?: (v: number) => void;
  formatMoney?: (minor: number) => string;
}

export function PermissionRow({
  permission,
  editable,
  enabled,
  onEnabledChange,
  spendCapMinor,
  onSpendCapChange,
  formatMoney,
}: PermissionRowProps) {
  const Icon = GROUP_ICONS[groupOf(permission.scope)];
  const isSpend = permission.scope.toLowerCase().includes("money") || permission.scope.toLowerCase().includes("spend");
  return (
    <div className="flex items-start gap-3 py-3">
      <Icon size={20} aria-hidden className="mt-0.5 shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <p className="type-headline break-words">
          {permission.scope}
          {permission.alwaysRequiresApproval ? (
            <span className="type-footnote ml-2 font-normal text-ink-2">Always asks you first</span>
          ) : null}
        </p>
        <p className="type-subhead text-ink-2">{permission.justification}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <code className="type-mono max-w-full rounded-md bg-surface-2 px-1.5 py-0.5 break-all">{permission.resourcePattern}</code>
        </div>
        {editable && isSpend && spendCapMinor !== undefined && onSpendCapChange && formatMoney ? (
          <div className="mt-2 max-w-sm">
            <Slider
              label="Spending cap per run"
              value={spendCapMinor}
              onValueChange={onSpendCapChange}
              min={0}
              max={1000}
              step={10}
              formatValue={formatMoney}
            />
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-2">
        <RiskIndicator risk={permission.risk} />
        {editable && permission.optional ? (
          <Switch
            label={`Allow ${permission.scope}`}
            checked={enabled ?? true}
            onCheckedChange={onEnabledChange ?? (() => {})}
          />
        ) : null}
      </div>
    </div>
  );
}

/** Grouped permission list with plain headings (brief §7.10). */
export function PermissionGroups({
  permissions,
  editable,
  enabledByScope,
  onEnabledChange,
  spendCapMinor,
  onSpendCapChange,
  formatMoney,
  dataRows,
}: {
  permissions: PermissionScope[];
  editable?: boolean;
  enabledByScope?: Record<string, boolean>;
  onEnabledChange?: (scope: string, v: boolean) => void;
  spendCapMinor?: number;
  onSpendCapChange?: (v: number) => void;
  formatMoney?: (minor: number) => string;
  dataRows?: React.ReactNode;
}) {
  const grouped = new Map<PermissionGroup, PermissionScope[]>();
  for (const p of permissions) {
    const g = groupOf(p.scope);
    grouped.set(g, [...(grouped.get(g) ?? []), p]);
  }
  return (
    <div className="flex flex-col">
      {GROUP_ORDER.filter((g) => grouped.has(g)).map((g) => (
        <section key={g} aria-label={g} className="mt-2">
          <h3 className="type-subhead font-semibold text-ink-2">{g}</h3>
          <div className="divide-y divide-line">
            {(grouped.get(g) ?? []).map((p) => (
              <PermissionRow
                key={`${p.scope}:${p.resourcePattern}`}
                permission={p}
                editable={editable}
                enabled={enabledByScope?.[p.scope]}
                onEnabledChange={(v) => onEnabledChange?.(p.scope, v)}
                spendCapMinor={spendCapMinor}
                onSpendCapChange={onSpendCapChange}
                formatMoney={formatMoney}
              />
            ))}
          </div>
        </section>
      ))}
      {dataRows ? (
        <section aria-label="Your data" className="mt-2">
          <h3 className="type-subhead font-semibold text-ink-2">Your data</h3>
          <div className="divide-y divide-line">{dataRows}</div>
        </section>
      ) : null}
    </div>
  );
}
