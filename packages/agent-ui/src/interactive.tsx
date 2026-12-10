import * as React from "react";
import {
  Badge,
  Button,
  Checkbox,
  TextArea,
  TextField,
  type ButtonVariant,
} from "@agentstore/ui";
import type {
  ApprovalDecision,
  CitationItemView,
  InlineFormValues,
} from "./types";
import { isSafeHref, isSafeHttpsUrl } from "./utils";

/**
 * Interactive S-UI components. Every control reports back to the host
 * via callback props; this package never performs network calls, so a
 * host that supplies no callback gets disabled (honestly
 * non-interactive) controls instead of dead buttons that fake success.
 */

const MAX_CITATIONS = 50;
const MAX_ACTIONS = 10;
const MAX_FORM_FIELDS = 20;
const MAX_SCOPES = 20;

/* ------------------------------------------------------------------ */
/* CitationList                                                       */
/* ------------------------------------------------------------------ */

export interface CitationListProps {
  items: readonly CitationItemView[];
  /** Resolve an artifact/memory/step ref to a host-approved href. */
  refHref?: ((ref: string) => string | undefined) | undefined;
  /** Called when a ref citation is activated and has no href. */
  onCitation?: ((ref: string, kind?: string | undefined) => void) | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

export function CitationList({ items, refHref, onCitation, id, className }: CitationListProps) {
  const visible = items.slice(0, MAX_CITATIONS);
  return (
    <div id={id} className={className ? `asui ${className}` : "asui"}>
      <ul className="asui-citations">
        {visible.map((item, index) => {
          const key = `citation-${index}`;
          if (item.url && isSafeHttpsUrl(item.url)) {
            return (
              <li key={key}>
                <a href={item.url} target="_blank" rel="noreferrer noopener">
                  {item.label}
                </a>
              </li>
            );
          }
          if (isSafeHref(item.href)) {
            const external = isSafeHttpsUrl(item.href);
            return (
              <li key={key}>
                <a
                  href={item.href}
                  {...(external ? { target: "_blank", rel: "noreferrer noopener" } : {})}
                >
                  {item.label}
                </a>
              </li>
            );
          }
          if (item.ref) {
            const resolved = refHref?.(item.ref);
            if (isSafeHref(resolved)) {
              const external = isSafeHttpsUrl(resolved);
              return (
                <li key={key}>
                  <a
                    href={resolved}
                    {...(external ? { target: "_blank", rel: "noreferrer noopener" } : {})}
                  >
                    {item.label}
                  </a>
                </li>
              );
            }
            if (onCitation) {
              return (
                <li key={key}>
                  <button
                    type="button"
                    className="asui-link-button"
                    onClick={() => onCitation(item.ref as string, item.kind)}
                  >
                    {item.label}
                  </button>
                </li>
              );
            }
            return (
              <li key={key}>
                <span>
                  {item.label} <span className="asui-citation-ref">({item.ref})</span>
                </span>
              </li>
            );
          }
          return (
            <li key={key}>
              <span>{item.label}</span>
            </li>
          );
        })}
      </ul>
      {items.length > MAX_CITATIONS ? (
        <p className="asui-truncated-note">
          Showing first {MAX_CITATIONS} of {items.length} citations.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* ActionRow                                                          */
/* ------------------------------------------------------------------ */

export interface ActionRowAction {
  id: string;
  label: string;
  style?: "primary" | "secondary" | "danger" | undefined;
}

export interface ActionRowProps {
  actions: readonly ActionRowAction[];
  onAction?: ((actionId: string) => void) | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

const ACTION_VARIANT: Record<NonNullable<ActionRowAction["style"]>, ButtonVariant> = {
  primary: "primary",
  secondary: "secondary",
  danger: "danger",
};

export function ActionRow({ actions, onAction, id, className }: ActionRowProps) {
  const visible = actions.slice(0, MAX_ACTIONS);
  return (
    <div id={id} className={`asui-actions${className ? ` ${className}` : ""}`}>
      {visible.map((action) => (
        <Button
          key={action.id}
          variant={ACTION_VARIANT[action.style ?? "secondary"]}
          size="large"
          disabled={!onAction}
          onClick={() => onAction?.(action.id)}
        >
          {action.label}
        </Button>
      ))}
      {actions.length > MAX_ACTIONS ? (
        <p className="asui-truncated-note">
          Showing first {MAX_ACTIONS} of {actions.length} actions.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* ApprovalCard                                                       */
/* ------------------------------------------------------------------ */

export type ApprovalRisk = "low" | "medium" | "high";

export interface ApprovalCardProps {
  approval_id: string;
  prompt: string;
  scopes?: readonly string[] | undefined;
  /** Host-enriched fields (wire schema carries only approval_id/prompt/scopes). */
  risk?: ApprovalRisk | undefined;
  preview?: string | undefined;
  expiresAt?: string | number | Date | undefined;
  /** Custom actions; unmapped ids are routed to onAction when supplied. */
  actions?: readonly ActionRowAction[] | undefined;
  onApproval?:
    | ((approvalId: string, decision: ApprovalDecision) => void)
    | undefined;
  onAction?: ((actionId: string) => void) | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

function decisionForActionId(actionId: string): ApprovalDecision | undefined {
  const normalized = actionId.toLowerCase();
  if (["approve", "approved", "accept", "allow"].includes(normalized)) return "approved";
  if (["deny", "denied", "reject", "rejected"].includes(normalized)) return "denied";
  return undefined;
}

function expiryMs(expiresAt: ApprovalCardProps["expiresAt"]): number | undefined {
  if (expiresAt === undefined) return undefined;
  if (expiresAt instanceof Date) return expiresAt.getTime();
  if (typeof expiresAt === "number") return expiresAt;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatCountdown(remainMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function ApprovalCard({
  approval_id,
  prompt,
  scopes,
  risk,
  preview,
  expiresAt,
  actions,
  onApproval,
  onAction,
  id,
  className,
}: ApprovalCardProps) {
  const expires = expiryMs(expiresAt);
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (expires === undefined) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expires]);

  const expired = expires !== undefined && now >= expires;
  const interactive = Boolean(onApproval || onAction) && !expired;
  const visibleActions = actions ? actions.slice(0, MAX_ACTIONS) : undefined;
  const riskTone = risk === "high" ? "danger" : risk === "medium" ? "warning" : "success";

  return (
    <section
      id={id}
      role="group"
      aria-label={`Approval needed: ${prompt}`}
      className={`asui-approval${className ? ` ${className}` : ""}`}
    >
      <div className="asui-approval-head">
        <h3 className="asui-approval-prompt">{prompt}</h3>
        {risk ? <Badge tone={riskTone}>Risk: {risk}</Badge> : null}
      </div>
      {preview ? (
        <blockquote className="asui-approval-preview">{preview}</blockquote>
      ) : null}
      {scopes && scopes.length > 0 ? (
        <div>
          <p className="asui-approval-scopes-label" id={id ? `${id}-scopes-label` : undefined}>
            Permissions requested
          </p>
          <ul
            className="asui-approval-scopes"
            aria-labelledby={id ? `${id}-scopes-label` : undefined}
          >
            {scopes.slice(0, MAX_SCOPES).map((scope, index) => (
              <li key={index}>{scope}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {expires !== undefined ? (
        expired ? (
          <p role="alert" className="asui-approval-expiry">
            This approval has expired. Nothing was allowed.
          </p>
        ) : (
          <p className="asui-approval-expiry" aria-live="off">
            Expires in {formatCountdown(expires - now)}
          </p>
        )
      ) : null}
      <div className="asui-actions">
        {visibleActions ? (
          visibleActions.map((action) => {
            const decision = decisionForActionId(action.id);
            const wired = interactive && (decision !== undefined ? Boolean(onApproval) : Boolean(onAction));
            return (
              <Button
                key={action.id}
                variant={ACTION_VARIANT[action.style ?? "secondary"]}
                size="large"
                disabled={!wired}
                onClick={() => {
                  if (decision !== undefined) onApproval?.(approval_id, decision);
                  else onAction?.(action.id);
                }}
              >
                {action.label}
              </Button>
            );
          })
        ) : (
          <>
            <Button
              variant="primary"
              size="large"
              disabled={!interactive || !onApproval}
              onClick={() => onApproval?.(approval_id, "approved")}
            >
              Approve
            </Button>
            <Button
              variant="danger"
              size="large"
              disabled={!interactive || !onApproval}
              onClick={() => onApproval?.(approval_id, "denied")}
            >
              Deny
            </Button>
          </>
        )}
      </div>
      {!onApproval && !onAction ? (
        <p className="asui-approval-note">
          Approval actions are not available in this view.
        </p>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* InlineForm                                                         */
/* ------------------------------------------------------------------ */

export interface InlineFormField {
  name: string;
  label: string;
  type: "text" | "number" | "boolean" | "textarea";
  required?: boolean | undefined;
}

export interface InlineFormProps {
  form_id: string;
  fields: readonly InlineFormField[];
  onSubmit?: ((values: InlineFormValues) => void) | undefined;
  submitLabel?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

export function InlineForm({
  form_id,
  fields,
  onSubmit,
  submitLabel,
  id,
  className,
}: InlineFormProps) {
  const visibleFields = fields.slice(0, MAX_FORM_FIELDS);
  const [values, setValues] = React.useState<Record<string, string | boolean>>(() => {
    const initial: Record<string, string | boolean> = {};
    for (const field of visibleFields) {
      initial[field.name] = field.type === "boolean" ? false : "";
    }
    return initial;
  });

  const setValue = (name: string, value: string | boolean) => {
    setValues((prev) => ({ ...prev, [name]: value }));
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const collected: InlineFormValues = {};
    for (const field of visibleFields) {
      const raw = values[field.name];
      if (field.type === "boolean") {
        collected[field.name] = Boolean(raw);
      } else if (field.type === "number") {
        const text = typeof raw === "string" ? raw.trim() : "";
        if (text === "") {
          collected[field.name] = "";
        } else {
          const parsed = Number(text);
          collected[field.name] = Number.isFinite(parsed) ? parsed : text;
        }
      } else {
        collected[field.name] = typeof raw === "string" ? raw : "";
      }
    }
    onSubmit?.(collected);
  };

  return (
    <form
      id={id}
      className={`asui-form${className ? ` ${className}` : ""}`}
      aria-label={`Form ${form_id}`}
      onSubmit={handleSubmit}
    >
      <fieldset className="asui-form-fields">
        <legend className="asui-visually-hidden">Form {form_id}</legend>
        {visibleFields.map((field) => {
          const fieldId = `${form_id}-${field.name}`;
          if (field.type === "textarea") {
            return (
              <TextArea
                key={field.name}
                id={fieldId}
                name={field.name}
                label={field.label}
                required={field.required}
                rows={4}
                value={typeof values[field.name] === "string" ? (values[field.name] as string) : ""}
                onChange={(event) => setValue(field.name, event.target.value)}
              />
            );
          }
          if (field.type === "boolean") {
            return (
              <Checkbox
                key={field.name}
                id={fieldId}
                name={field.name}
                label={field.label}
                required={field.required}
                checked={Boolean(values[field.name])}
                onChange={(event) => setValue(field.name, event.target.checked)}
              />
            );
          }
          return (
            <TextField
              key={field.name}
              id={fieldId}
              name={field.name}
              label={field.label}
              required={field.required}
              type={field.type === "number" ? "number" : "text"}
              inputMode={field.type === "number" ? "decimal" : undefined}
              step={field.type === "number" ? "any" : undefined}
              value={typeof values[field.name] === "string" ? (values[field.name] as string) : ""}
              onChange={(event) => setValue(field.name, event.target.value)}
            />
          );
        })}
      </fieldset>
      <div className="asui-actions">
        <Button type="submit" variant="primary" size="large" disabled={!onSubmit}>
          {submitLabel ?? "Submit"}
        </Button>
      </div>
      {fields.length > MAX_FORM_FIELDS ? (
        <p className="asui-truncated-note">
          Showing first {MAX_FORM_FIELDS} of {fields.length} fields.
        </p>
      ) : null}
    </form>
  );
}
