import { contextBridge } from 'electron';
import { bridgeFor } from './bridge.js';
import { rendererIpc } from './listen.js';
import { exposeLocale } from './locale.js';

contextBridge.exposeInMainWorld('studioPreview', bridgeFor('preview', rendererIpc, { diagnostics: false }));
exposeLocale();
