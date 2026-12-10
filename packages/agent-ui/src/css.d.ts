/**
 * Allow side-effect CSS imports (Storybook preview) under tsc.
 * Components never import CSS; hosts import agent-ui.css once.
 */
declare module "*.css" {}
