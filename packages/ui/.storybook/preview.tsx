import type { Preview } from "@storybook/react";
import * as React from "react";
import "../src/tokens.css";
import "../src/ui.css";
import { ToastProvider } from "../src/Toast";

const preview: Preview = {
  parameters: {
    layout: "centered",
  },
  decorators: [
    (Story) => (
      <ToastProvider>
        <Story />
      </ToastProvider>
    ),
  ],
};

export default preview;
