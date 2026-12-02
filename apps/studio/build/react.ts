import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import reactCompiler from 'babel-plugin-react-compiler';

/** The renderer and the design lab share it, so the compiler rewrites a component the same way in both. Its default exclude keeps `node_modules` uncompiled (ONL-3452). */
export function studioReact(): Plugin[] {
  return react({ babel: { plugins: [[reactCompiler, { target: '19' }]] } });
}
