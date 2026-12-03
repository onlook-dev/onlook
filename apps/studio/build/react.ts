import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import reactCompiler from 'babel-plugin-react-compiler';

/** Compiled components import it, and the dependency scan reads source before Babel runs, so nothing discovers it (ONL-3452). */
const prebundleCompilerRuntime: Plugin = {
  name: 'studio-react-compiler-runtime',
  config: () => ({ optimizeDeps: { include: ['react/compiler-runtime'] } }),
};

/**
 * React for the renderer and the design lab, which share it so a component is rewritten the same way in both.
 * The compiler goes in by value: Babel resolves a named plugin from the build's root, which cannot reach it.
 */
export function studioReact(): Plugin[] {
  return [
    ...react({ babel: { plugins: [[reactCompiler, { target: '19' }]] } }),
    prebundleCompilerRuntime,
  ];
}
