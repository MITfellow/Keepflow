/**
 * Allow side-effect CSS imports (Storybook preview) under tsc.
 * Components never import CSS; consumers import tokens.css/ui.css once.
 */
declare module "*.css" {}
