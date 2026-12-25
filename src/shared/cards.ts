import * as tui from '@earendil-works/pi-tui';
import * as display from './activity.ts';

const cards: typeof import('./cards.cjs') = display.fresh('./cards.cjs');
export const { processCard, renderMail } = cards(tui, display);
