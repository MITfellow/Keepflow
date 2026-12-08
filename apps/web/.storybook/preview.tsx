import type { Preview } from "@storybook/react";
import * as React from "react";
import "../src/design/globals.css";
import { ToastProvider, TooltipProvider } from "../src/components/ui/Feedback";

const preview: Preview = {
  parameters: {
    layout: "centered",
  },
  decorators: [
    (Story) =>
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ToastProvider, null, React.createElement(Story)),
      ),
  ],
};

export default preview;
