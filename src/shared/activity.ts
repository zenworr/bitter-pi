import type { Theme } from '@earendil-works/pi-coding-agent';

export type Section = {
  name: 'agent' | 'job'; count: number; timed: boolean;
  overflow?(shown: number): string;
  render(width: number, limit: number, now: number, theme: Theme): string[];
};

export * from './display.ts';
export { activity } from './panel.ts';
