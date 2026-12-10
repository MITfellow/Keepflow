import type { Preview } from "@storybook/react";
import * as React from "react";
import "@agentstore/ui/tokens.css";
import "@agentstore/ui/ui.css";
import "../src/agent-ui.css";
import { ToastProvider } from "@agentstore/ui";

const preview: Preview = {
  parameters: {
    layout: "padded",
  },
  decorators: [
    (Story) => (
      <ToastProvider>
        <div style={{ maxWidth: 640 }}>
          <Story />
        </div>
      </ToastProvider>
    ),
  ],
};

export default preview;
