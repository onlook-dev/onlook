import electron from 'electron';
import type { GuestList } from './sharing.js';

/** Every page Studio might be sharing a renderer with. One constant, because `GuestList` is keyed by identity. */
export const everyWebContents: GuestList = () => electron.webContents.getAllWebContents();
