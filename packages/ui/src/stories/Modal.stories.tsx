import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { Button } from "../Button";
import { ConfirmDialog, Modal } from "../Modal";
import { useToast } from "../Toast";

const meta: Meta = { title: "UI/Modal" };
export default meta;
type Story = StoryObj;

function ModalDemo() {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <Button variant="tonal" onClick={() => setOpen(true)}>
        Open dialog
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Review what Atlas can do"
        description="Permissions are checked before every run."
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => setOpen(false)}>
              Continue
            </Button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          Can read your calendar. Cannot send email. Can spend up to the monthly cap you set.
          Press Esc to close — focus returns to the button that opened this dialog.
        </p>
      </Modal>
    </>
  );
}

function ConfirmDangerDemo() {
  const [open, setOpen] = React.useState(false);
  const { toast } = useToast();
  return (
    <>
      <Button variant="danger" size="large" onClick={() => setOpen(true)}>
        Remove listing
      </Button>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Remove this listing?"
        variant="danger"
        confirmLabel="Remove listing"
        onConfirm={() => {
          setOpen(false);
          toast("Listing removed. Saved history is retained.");
        }}
      >
        <p style={{ margin: 0 }}>
          Remove this listing — it leaves the storefront; saved history is retained. Existing
          installs keep running the version they pinned until they update.
        </p>
      </ConfirmDialog>
    </>
  );
}

function ConfirmPrimaryDemo() {
  const [open, setOpen] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Roll back version
      </Button>
      <ConfirmDialog
        open={open}
        loading={loading}
        onClose={() => setOpen(false)}
        title="Roll back to v1.3.0?"
        variant="primary"
        confirmLabel="Roll back version"
        onConfirm={() => {
          setLoading(true);
          setTimeout(() => {
            setLoading(false);
            setOpen(false);
          }, 1200);
        }}
      >
        <p style={{ margin: 0 }}>
          Roll back to v1.3.0 — new installs get v1.3.0; existing installs on v1.4.0 keep running
          it until they update.
        </p>
      </ConfirmDialog>
    </>
  );
}

function DarkModalDemo() {
  const [open, setOpen] = React.useState(true);
  return (
    <div
      className="dark"
      style={{ background: "var(--bg)", color: "var(--text)", padding: 24, borderRadius: 16, minHeight: 320 }}
    >
      <Button variant="tonal" onClick={() => setOpen(true)}>
        Reopen dialog
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Remove this listing?"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => setOpen(false)}>
              Remove listing
            </Button>
          </>
        }
      >
        <p style={{ margin: 0 }}>It leaves the storefront; saved history is retained.</p>
      </Modal>
    </div>
  );
}

export const ModalDialog: Story = {
  render: () => <ModalDemo />,
};

export const ConfirmDanger: Story = {
  render: () => <ConfirmDangerDemo />,
};

export const ConfirmPrimaryLoading: Story = {
  render: () => <ConfirmPrimaryDemo />,
};

export const Dark: Story = {
  render: () => <DarkModalDemo />,
};
