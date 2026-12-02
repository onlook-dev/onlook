import electron from 'electron';
import type { GuestList } from './sharing.js';

/** One identity for the whole-app guest list, so a sweep or a poll pass reads it once for every Frame and Tab shell judged against it (ONL-3455). */
export const everyWebContents: GuestList = () => electron.webContents.getAllWebContents();
