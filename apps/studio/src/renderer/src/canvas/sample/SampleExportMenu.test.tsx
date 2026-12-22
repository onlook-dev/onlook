import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SampleList as ArtifactList } from './SampleList.js';
import { SampleExportStatus as ArtifactExportStatus } from './SampleExportMenu.js';
it('puts named icon actions beside, never inside, the thumbnail button and keeps whole-artifact actions unique', () => {
  const markup = renderToStaticMarkup(<ArtifactList records={[{id:'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',title:'Shop',updatedAt:'one',pagePath:'pages/index.html',readOnly:false,pages:[{path:'pages/index.html',name:'Home'}]}]} onPlace={() => {}} />);
  expect(markup.match(/data-testid="artifact-page-actions"/g)).toHaveLength(1);
  expect(markup.indexOf('artifact-page-actions')).toBeGreaterThan(markup.indexOf('</button>'));
  expect(markup).toContain('>Add to canvas<');
  expect(markup).toContain('aria-haspopup="menu"');
  let depth = 0;
  for (const match of markup.matchAll(/<\/?button\b[^>]*>/g)) {
    if (match[0].startsWith('</')) depth -= 1;
    else { expect(depth).toBe(0); depth += 1; }
  }
  expect(depth).toBe(0);
});
it('keeps busy/cancel/refusal/saved feedback outside the hover-only controls', () => {
  expect(renderToStaticMarkup(<ArtifactExportStatus exporting result={null} />)).toContain('Preparing export');
  expect(renderToStaticMarkup(<ArtifactExportStatus exporting={false} result={{outcome:'cancelled'}} />)).toContain('Export cancelled');
  expect(renderToStaticMarkup(<ArtifactExportStatus exporting={false} result={{outcome:'refused',reason:'Private details'}} />)).toContain('role="alert"');
  expect(renderToStaticMarkup(<ArtifactExportStatus exporting={false} result={{outcome:'saved',name:'Idea.pdf'}} />)).toContain('Saved Idea.pdf');
});
