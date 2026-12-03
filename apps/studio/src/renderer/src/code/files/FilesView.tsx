import { LEFT_PANEL_HEADER } from '../../panels/headerGeometry.js';
import { lazy, memo, Suspense, useCallback, useDeferredValue, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Item } from '@astryxdesign/core/Item';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { ToggleButton, ToggleButtonGroup } from '@astryxdesign/core/ToggleButton';
import { codeImageMediaType, type CodeSearchFileMatches } from '@studio/events';
import { ShimmerText } from '@studio/chat-ui';

import { t } from '@studio/i18n';
import { useWorkspaceStore } from '../../workspace/store.js';
import { useCanvasStore } from '../../canvas/store.js';
import { PROJECT_IMAGE_DRAG_TYPE } from '../../canvas/image/projectFileDrag.js';
import { ChevronDownIcon, CloseIcon, FolderIcon, ForwardIcon, GlyphCross } from '../../icons/glyphs.js';
import { fileName } from '../breadcrumb.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import { designKind, filesInScope, type FileScope } from './fileScope.js';
import { Highlighted } from './Highlighted.js';
import { ImageFileHoverPreview } from './ImageFileHoverPreview.js';
import { suggestedFiles } from './suggested.js';
import { treeRows } from './tree.js';
import type { TreeRow } from './tree.js';
import { useAnimationVisibility } from '../../perf/useAnimationVisibility.js';
import { useLatestRef } from '../../useLatestRef.js';
import './files.css';

const SyntaxSnippet = lazy(() => import('./SyntaxSnippet.js'));

export interface FilesViewProps {
  files: readonly string[];
  scope: FileScope;
  onScope: (scope: FileScope) => void;
  /** Non-empty while a term is typed; the tree is not drawn then. */
  query: string;
  onQuery: (query: string) => void;
  names: readonly string[];
  contents: readonly CodeSearchFileMatches[];
  isSearching: boolean;
  openPath: string | null;
  onOpen: (path: string, line?: number) => void;
  /** The mapper's answer, which is what puts the selection's own file first. */
  mappedFile?: string | null;
  /** Where the selection's component is declared, when the mapper found it. */
  componentFile?: string | null;
  /** What the mapped file imports directly, already resolved to files the project has. */
  relatedFiles?: readonly string[];
  /** Present once a file is open: the browser is a step aside from the code, not a dead end. */
  onClose?: () => void;
}

const ROW = { minHeight: 26, paddingInline: 'var(--spacing-2)' } as const;
/**
 * Every row's own height, which the window below is arithmetic over, so a row has to stay one line: Astryx
 * truncates a string label to one, and a `ReactNode` label would wrap and overlap its place (ONL-3450).
 */
const ROW_HEIGHT = 36;
/** Rows held either side of the scroller, and the whole window wherever the scroller reports no height yet. */
const OVERSCAN = 6;
/** A panel's worth for the first render, which happens before the scroller has been read. */
const FIRST_ROWS = Math.ceil(600 / ROW_HEIGHT) + OVERSCAN * 2;
type RowWindow = { first: number; last: number };
const GLYPH = { width: 14, height: 14, flexShrink: 0 } as const;
type TreePosition = Pick<React.AriaAttributes, 'aria-level' | 'aria-posinset' | 'aria-setsize'>;

/** A plain field, as the sidebar's own rename field is: Astryx ships no input. */
const SEARCH: React.CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  background: 'transparent',
  border: 0,
  outline: 'none',
  color: 'var(--color-text-primary)',
  font: 'inherit',
  fontSize: 'var(--text-supporting-size)',
  padding: 0,
  boxSizing: 'border-box',
};

export const FilesView = memo(function FilesView({
  files,
  scope,
  onScope,
  query,
  onQuery,
  names,
  contents,
  isSearching,
  openPath,
  onOpen,
  mappedFile = null,
  componentFile = null,
  relatedFiles,
  onClose,
}: FilesViewProps): React.JSX.Element {
  const searchRef = useRef<HTMLInputElement | null>(null);
  // The element, not a ref: React attaches an ancestor's ref after its children's layout effects, so the
  // tree below would have looked for this scroller before it existed and never found it (ONL-3450).
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const animationRef = useAnimationVisibility<HTMLDivElement>();
  const onOpenRef = useLatestRef(onOpen);
  const openFile = useCallback((path: string, line?: number) => onOpenRef.current(path, line), [onOpenRef]);
  // One object, never a field beside it: anything the search draws reads the snapshot its results came from,
  // so no line about them judges or labels a render they are not in yet (ONL-3450).
  const deferred = useDeferredValue(useMemo(() => ({ query, names, contents, isSearching }), [query, names, contents, isSearching]));
  const suggestedId = useId();
  const [isSuggestedOpen, setSuggestedOpen] = useState(true);
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(new Map());
  const inScope = useMemo(() => filesInScope(files, scope), [files, scope]);
  const projectLabel = scope === 'design' ? t('code.files.group.projectDesign') : t('code.files.group.project');
  const scopedNames = useMemo(() => deferred.names.filter((path) => scope === 'all' || designKind(path) !== null), [deferred.names, scope]);
  const scopedContents = useMemo(() => deferred.contents.filter((file) => scope === 'all' || designKind(file.path) !== null), [deferred.contents, scope]);
  const isSearch = deferred.query.trim().length > 0;
  const rows = useMemo(() => treeRows(inScope, { openPath, overrides }), [inScope, openPath, overrides]);
  const suggested = useMemo(() => suggestedFiles({
    files: inScope,
    mappedFile,
    componentFile,
    ...(relatedFiles === undefined ? {} : { related: relatedFiles }),
  }), [inScope, mappedFile, componentFile, relatedFiles]);
  const nothingFound = isSearch && !deferred.isSearching && scopedNames.length === 0 && scopedContents.length === 0;

  const toggle = useCallback((path: string, isOpen: boolean): void => {
    setOverrides((current) => {
      const next = new Map(current);
      next.set(path, !isOpen);
      return next;
    });
  }, []);

  return (
    <VStack height="100%" data-testid="code-files" style={{ flex: '1 1 auto', minHeight: 0, overflow: 'hidden' }}
      onDragStart={(event: React.DragEvent) => {
        const path = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-path]')?.dataset.path : undefined;
        const workspacePath = useWorkspaceStore.getState().workspace?.workspacePath;
        if (path === undefined || codeImageMediaType(path) === null || workspacePath === undefined) return;
        event.dataTransfer.setData(PROJECT_IMAGE_DRAG_TYPE, JSON.stringify({ path, workspacePath }));
        event.dataTransfer.effectAllowed = 'copy';
        // Shield live frames before the pointer reaches the canvas.
        useCanvasStore.getState().noteFileDrag('elsewhere');
      }}>
      <ImageFileHoverPreview key={`${scope}:${query}`} />
      {onClose !== undefined && (
        <HStack
          align="center"
          justify="between"
          style={{ flexShrink: 0, paddingInlineStart: LEFT_PANEL_HEADER.paddingInline, paddingInlineEnd: 'var(--spacing-2)', paddingBlockStart: 'var(--spacing-2)' }}
        >
          <Text size="sm" color="primary" weight="semibold">
            {t('code.files.title')}
          </Text>
          <IconButton
            variant="ghost"
            size="sm"
            label={t('code.files.close')}
            tooltip={t('code.files.close')}
            icon={<CloseIcon />}
            onClick={onClose}
            data-testid="code-files-close"
          />
        </HStack>
      )}

      <HStack align="center" gap={0.5} className="code-files-search-toolbar">
        {/* ONE search over both names and lines: two fields would make a designer
            choose which kind of thing they are looking for before they look. */}
        <HStack align="center" className="code-files-search-field">
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(event) => {
              onQuery(event.target.value);
            }}
            placeholder={t('code.files.search')}
            aria-label={t('code.files.search')}
            data-testid="code-files-search"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query !== '') {
                event.preventDefault();
                onQuery('');
              }
            }}
            style={SEARCH}
          />
          {query === '' && (
            <div ref={animationRef} className="code-files-search-placeholder" aria-hidden="true" data-testid="code-files-search-placeholder">
              <ShimmerText isActive type="supporting" weight="normal" hasGlow={false} maxLines={1}
                base="var(--color-text-disabled)" crest="var(--color-text-secondary)"
                periodCh={36} crestCh={5} sweepMs={6000}>
                {t('code.files.search')}
              </ShimmerText>
            </div>
          )}
          {query !== '' && (
            <button
              type="button"
              className="search-clear"
              aria-label={t('code.files.clear')}
              title={t('code.files.clear')}
              data-testid="code-files-clear"
              onClick={() => {
                onQuery('');
                searchRef.current?.focus({ preventScroll: true });
              }}
            >
              <GlyphCross size={18} />
            </button>
          )}
        </HStack>
        <div className="code-files-scope">
        <ToggleButtonGroup
          label={t('code.files.scope.label')}
          type="single"
          size="sm"
          value={scope}
          onChange={(next) => {
            if (next === 'design' || next === 'all') onScope(next);
          }}
          data-testid="code-files-scope"
        >
          <ToggleButton value="design" label={t('code.files.scope.design')}>
            <Text type="supporting" weight="medium">{t('code.files.scope.design')}</Text>
          </ToggleButton>
          <ToggleButton value="all" label={t('code.files.scope.all')}>
            <Text type="supporting" weight="medium">{t('code.files.scope.all')}</Text>
          </ToggleButton>
        </ToggleButtonGroup>
        </div>
      </HStack>

      <VStack ref={setScroller} gap={0} data-testid="code-files-content" style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto', position: 'relative' }}>
      {!isSearch && suggested.length > 0 && (
        <VStack hidden gap={0} data-testid="code-files-suggested" className="code-files-suggested">
          <button type="button" aria-expanded={isSuggestedOpen} aria-controls={suggestedId}
            data-testid="code-files-suggested-toggle" onClick={() => setSuggestedOpen(!isSuggestedOpen)}
            className="code-files-suggested-toggle">
            <Text type="supporting" weight="semibold">{t('code.files.group.suggested')}</Text>
            <span className="code-files-suggested-count">{String(suggested.length)}</span>
            <ChevronDownIcon className="code-files-suggested-chevron" style={GLYPH} />
          </button>
          <div id={suggestedId} className="code-files-suggested-body" data-open={isSuggestedOpen}
            inert={!isSuggestedOpen} aria-hidden={!isSuggestedOpen}>
          <div className="code-files-suggested-clip">
          <div className="code-files-shortcuts">
          {suggested.map((path) => (
            <button
              type="button"
              key={`suggested-${path}`}
              className="code-files-shortcut"
              data-testid="code-files-suggestion"
              data-path={path}
              data-selected={path === openPath ? 'true' : undefined}
              aria-current={path === openPath ? 'true' : undefined}
              aria-label={path}
              title={path}
              onClick={() => onOpen(path)}
            >
              <FileTypeIcon path={path} />
              <Text size="sm" maxLines={1}>{fileName(path)}</Text>
            </button>
          ))}
          </div>
          </div>
          </div>
        </VStack>
      )}

      {isSearch ? (
        // Inside the branch: these two lines belong to the search, and drawn beside the tree instead they
        // would shift it under the reader for as long as a search runs (ONL-3450).
        <>
          {deferred.isSearching && (
            <Text type="supporting" color="secondary" style={{ padding: 'var(--spacing-2)' }}>
              {t('code.files.searching')}
            </Text>
          )}
          {nothingFound && (
            <Text
              type="supporting"
              color="secondary"
              data-testid="code-files-empty"
              style={{ padding: 'var(--spacing-2)' }}
            >
              {t('code.files.noMatches')}
            </Text>
          )}
          <SearchResults query={deferred.query} names={scopedNames} contents={scopedContents} onOpen={openFile} />
        </>
      ) : (
        <VStack gap={1}>
          <Group label={projectLabel} />
          <VirtualFilesTree rows={rows} openPath={openPath} onOpen={openFile} toggle={toggle} label={projectLabel} scroller={scroller} />
        </VStack>
      )}
      </VStack>
    </VStack>
  );
});

const SearchResults = memo(function SearchResults({ query, names, contents, onOpen }: {
  query: string;
  names: readonly string[];
  contents: readonly CodeSearchFileMatches[];
  onOpen: FilesViewProps['onOpen'];
}): React.JSX.Element {
  return (
    <VStack gap={0}>
          {names.length > 0 && <Group label={t('code.files.group.names')} />}
          {names.map((path) => (
            <Item
              key={path}
              as="div"
              role="button"
              tabIndex={0}
              label={<Highlighted text={fileName(path)} query={query} />}
              description={path}
              startContent={<FileTypeIcon path={path} />}
              data-testid="code-files-name"
              draggable={codeImageMediaType(path) !== null}
              data-path={path}
              onClick={() => {
                onOpen(path);
              }}
              style={ROW}
            />
          ))}
          {contents.length > 0 && <Group label={t('code.files.group.lines')} />}
          {contents.map((file) => (
            <VStack key={file.path} gap={0} className="code-search-file" data-testid="code-search-file">
              <HStack align="center" gap={2} className="code-search-file-heading">
                <FileTypeIcon path={file.path} />
                <VStack gap={0} style={{ flex: '1 1 auto', minWidth: 0 }}>
                  <Text type="body" color="primary" maxLines={1}>{fileName(file.path)}</Text>
                  <Text type="supporting" color="secondary" maxLines={1}>{file.path}</Text>
                </VStack>
                <Text type="supporting" color="secondary" className="code-search-count">{String(file.total)}</Text>
              </HStack>
              {file.lines.map((line) => (
                <button
                  key={`${file.path}:${String(line.line)}`}
                  type="button"
                  className="code-search-line"
                  data-testid="code-files-line"
                  data-path={file.path}
                  data-line={line.line}
                  title={`${file.path}:${String(line.line)}\n${line.text}`}
                  onClick={() => onOpen(file.path, line.line)}
                >
                  <span className="code-search-line-number">{String(line.line)}</span>
                  <span className="code-search-line-content">
                    <Suspense fallback={<Highlighted text={line.text.trimStart()} query={query} />}>
                      <SyntaxSnippet path={file.path} text={line.text.trimStart()} query={query} />
                    </Suspense>
                  </span>
                </button>
              ))}
            </VStack>
          ))}
    </VStack>
  );
});

const VirtualFilesTree = memo(function VirtualFilesTree({ rows, openPath, onOpen, toggle, label, scroller }: {
  rows: readonly TreeRow[];
  openPath: string | null;
  onOpen: FilesViewProps['onOpen'];
  toggle: (path: string, isOpen: boolean) => void;
  label: string;
  scroller: HTMLElement | null;
}): React.JSX.Element {
  const treeRef = useRef<HTMLDivElement | null>(null);
  const [shown, setShown] = useState<RowWindow>({ first: 0, last: Math.min(rows.length, FIRST_ROWS) });
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const count = rows.length;
  const focusedIndex = useMemo(() => rows.findIndex((row) => row.path === focusedPath), [rows, focusedPath]);
  const positions = useMemo(() => {
    const parents: string[] = [];
    const siblings = new Map<string, number[]>();
    rows.forEach((row, index) => {
      parents.length = row.depth;
      const parent = parents.at(-1) ?? '';
      const group = siblings.get(parent) ?? [];
      group.push(index);
      siblings.set(parent, group);
      parents.push(row.path);
    });
    const positions = new Map<number, TreePosition>();
    for (const group of siblings.values()) group.forEach((index, siblingIndex) => {
      positions.set(index, { 'aria-level': (rows[index]?.depth ?? 0) + 1, 'aria-posinset': siblingIndex + 1, 'aria-setsize': group.length });
    });
    return positions;
  }, [rows]);
  useLayoutEffect(() => {
    const tree = treeRef.current;
    if (tree === null || scroller === null) return;
    // Measured on every pass, not cached: whatever is drawn above the tree moves it inside the scroller
    // without resizing the scroller, and a scroll event reads geometry after layout has settled.
    const update = (): void => {
      const margin = tree.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const first = Math.max(0, Math.floor((scroller.scrollTop - margin) / ROW_HEIGHT) - OVERSCAN);
      const last = Math.min(count, first + Math.ceil(scroller.clientHeight / ROW_HEIGHT) + OVERSCAN * 2);
      setShown((held) => (held.first === first && held.last === last ? held : { first, last }));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    scroller.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', update);
    };
  }, [scroller, count]);
  const indices = useMemo(() => {
    const visible: number[] = [];
    for (let index = shown.first; index < shown.last; index += 1) visible.push(index);
    if (focusedIndex === -1) return visible;
    // The focused row and its neighbours stay mounted, so Tab walks the list instead of leaving it.
    const held = [focusedIndex - 1, focusedIndex, focusedIndex + 1]
      .filter((index) => index >= 0 && index < count && (index < shown.first || index >= shown.last));
    return held.length === 0 ? visible : [...visible, ...held].sort((first, second) => first - second);
  }, [shown, focusedIndex, count]);
  return (
    <div ref={treeRef} data-testid="code-files-tree" role="tree" aria-label={label}
      onFocusCapture={(event) => {
        const path = (event.target as HTMLElement).closest<HTMLElement>('[data-path]')?.dataset.path;
        if (path !== undefined) setFocusedPath(path);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedPath(null);
      }}
      style={{ position: 'relative', height: count * ROW_HEIGHT, flexShrink: 0 }}>
      {indices.map((index) => {
        const row = rows[index];
        if (row === undefined) return null;
        return (
          <div key={row.path} role="presentation" data-index={index}
            style={{ position: 'absolute', top: index * ROW_HEIGHT, insetInline: 0 }}>
          {row.kind === 'file' ? (
              <FileRow
                key={row.path}
                path={row.path}
                label={row.label}
                depth={row.depth}
                isOpen={row.path === openPath}
                testId="code-files-file"
                onOpen={onOpen}
                treePosition={positions.get(index)}
              />
            ) : (
              <Item
                key={row.path}
                as="div"
                role="treeitem"
                {...positions.get(index)}
                tabIndex={0}
                aria-expanded={row.isOpen === true}
                label={row.label}
                startContent={
                  <HStack align="center" gap={0.5} style={{ flexShrink: 0 }}>
                    {row.isOpen === true ? (
                      <ChevronDownIcon style={{ ...GLYPH, color: 'var(--color-text-secondary)' }} />
                    ) : (
                      <ForwardIcon style={{ ...GLYPH, color: 'var(--color-text-secondary)' }} />
                    )}
                    <FolderIcon style={{ ...GLYPH, color: 'var(--color-text-secondary)' }} />
                  </HStack>
                }
                data-testid="code-files-folder"
                data-path={row.path}
                data-expanded={row.isOpen === true ? 'true' : 'false'}
                onClick={() => {
                  toggle(row.path, row.isOpen === true);
                }}
                style={{ ...ROW, paddingInlineStart: `calc(var(--spacing-2) + ${String(row.depth * 12)}px)` }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
});

function FileRow({
  path,
  label,
  depth,
  isOpen,
  testId,
  onOpen,
  treePosition,
}: {
  path: string;
  label: string;
  depth: number;
  isOpen: boolean;
  testId: string;
  onOpen: (path: string) => void;
  treePosition?: TreePosition | undefined;
}): React.JSX.Element {
  return (
    <Item
      as="div"
      role="treeitem"
      {...treePosition}
      tabIndex={0}
      aria-current={isOpen ? 'true' : undefined}
      label={label}
      startContent={<FileTypeIcon path={path} />}
      data-testid={testId}
      draggable={codeImageMediaType(path) !== null}
      data-path={path}
      data-selected={isOpen ? 'true' : undefined}
      onClick={() => {
        onOpen(path);
      }}
      // The disclosure's own width, so a file lines up under its folder's name rather than its chevron.
      style={{ ...ROW, paddingInlineStart: `calc(var(--spacing-2) + ${String(depth * 12 + 18)}px)` }}
    />
  );
}

function Group({ label }: { label: string }): React.JSX.Element {
  return (
    <Text
      type="supporting"
      color="secondary"
      style={{ paddingInlineStart: 'var(--spacing-2)', paddingInlineEnd: 'var(--spacing-2)', paddingBlockStart: 'var(--spacing-2)' }}
    >
      {label}
    </Text>
  );
}
