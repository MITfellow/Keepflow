// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentUiRenderer } from "./renderer";

describe("AgentUiRenderer", () => {
  it("renders a valid payload", () => {
    render(
      <AgentUiRenderer
        components={[
          { type: "MetricCard", label: "Latency", value: 42, unit: "ms" },
          { type: "CostSummary", amount_minor: 1250, currency: "USD" },
        ]}
      />,
    );
    expect(screen.getByText("Latency")).toBeTruthy();
    expect(screen.getByText(/42/)).toBeTruthy();
    expect(screen.getByText("$12.50")).toBeTruthy();
  });

  it("renders nothing from an invalid payload (no partial render) with an aria note", () => {
    render(
      <AgentUiRenderer
        components={[
          { type: "MetricCard", label: "ShouldNotAppear", value: 1 },
          { type: "Widget", text: "boom" },
        ]}
      />,
    );
    expect(screen.queryByText("ShouldNotAppear")).toBeNull();
    expect(screen.getByLabelText("Agent interface unavailable")).toBeTruthy();
    expect(screen.getByText(/did not match the expected format/)).toBeTruthy();
  });

  it("wires ApprovalCard buttons to onApproval(approval_id, decision)", () => {
    const onApproval = vi.fn();
    render(
      <AgentUiRenderer
        components={[{ type: "ApprovalCard", approval_id: "appr-9", prompt: "Send the email?" }]}
        onApproval={onApproval}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onApproval).toHaveBeenCalledWith("appr-9", "approved");
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onApproval).toHaveBeenCalledWith("appr-9", "denied");
  });

  it("wires ActionRow buttons to onAction(actionId, componentId)", () => {
    const onAction = vi.fn();
    render(
      <AgentUiRenderer
        components={{
          ui_schema_version: 1,
          components: [
            {
              type: "ActionRow",
              id: "row-1",
              actions: [{ id: "retry", label: "Retry now", style: "primary" }],
            },
          ],
        }}
        onAction={onAction}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    expect(onAction).toHaveBeenCalledWith("retry", "row-1");
  });

  it("wires InlineForm submit to onSubmit(formId, values)", () => {
    const onSubmit = vi.fn();
    render(
      <AgentUiRenderer
        components={[
          {
            type: "InlineForm",
            form_id: "address-form",
            fields: [
              { name: "city", label: "City", type: "text", required: true },
              { name: "count", label: "Count", type: "number" },
              { name: "ok", label: "Confirmed", type: "boolean" },
            ],
          },
        ]}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.change(document.getElementById("address-form-city") as HTMLInputElement, {
      target: { value: "Lisbon" },
    });
    fireEvent.change(document.getElementById("address-form-count") as HTMLInputElement, {
      target: { value: "3" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(onSubmit).toHaveBeenCalledWith("address-form", { city: "Lisbon", count: 3, ok: false });
  });
});
