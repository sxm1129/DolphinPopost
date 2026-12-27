import { ConflictError } from '../contracts';
import type { DocStore, HostParams, InitialDoc, LoadedDoc } from '../contracts';
import { postToHost, requestImageDownload } from '../host';
import { flushStorage, transactStored } from './browser-storage';
import { blobPreview, createLibraryFonts } from './library';
import type { LibraryOptions } from './library';

/** Immutable "initial layout" snapshot (`initial-decks[id]`). */
interface InitialRecord {
  content: string;
  source: string;
  createdAt: string;
}

interface HistoryEntry {
  name: string;
  content: string;
}

interface ProjectRecord {
  id: string;
  name?: string;
}

interface WorkspaceState {
  projects: ProjectRecord[];
}

type Dict<T> = Record<string, T>;

const HISTORY_LIMIT = 5;

export type BrowserStoreOptions = LibraryOptions;

function nextRevision(previous = '1'): string {
  const last = Number(previous);
  return String(Math.max(Date.now(), Number.isSafeInteger(last) ? last + 1 : 2));
}

export function projectIdFromFile(file: string | null): string {
  return String(file ?? '').replace(/\.html$/, '');
}

function validProject(id: string, state: WorkspaceState): ProjectRecord {
  const project = state.projects.find((p) => p.id === id);
  if (!project) throw new Error('Project not found');
  return project;
}

function initialSnapshot() {
  return {
    state: { projects: [] } as WorkspaceState,
    'initial-decks': {} as Dict<InitialRecord>,
    'deck-history': {} as Dict<HistoryEntry[]>,
  };
}

/**
 * Return the initial-layout record, seeding it from the OLDEST retained history entry when missing.
 * A record is written once and never overwritten; with no history nothing is stored.
 */
function ensureInitialDeck(id: string, snapshot: ReturnType<typeof initialSnapshot>) {
  const all = snapshot['initial-decks'];
  if (all[id]) return { result: all[id] };
  const history = snapshot['deck-history'][id] ?? [];
  const oldest = history[history.length - 1];
  if (!oldest) return { result: { content: '', source: 'current', createdAt: '' } };
  const record: InitialRecord = { content: oldest.content || '', source: 'earliest-retained-history', createdAt: new Date().toISOString() };
  return { result: record, writes: { 'initial-decks': { ...all, [id]: record } } };
}

function isStale(sent: string, stored: string | undefined, force: boolean | undefined): boolean {
  return Boolean(sent) && Boolean(stored) && sent !== stored && !force;
}

/** Browser-mode DocStore: IndexedDB semantics of current-contracts.md §3. */
export function createBrowserStore(params: Pick<HostParams, 'file' | 'name'>, options: BrowserStoreOptions = {}): DocStore {
  const id = projectIdFromFile(params.file);
  const path = id + '.html';
  const { fontPalette, fontCSS } = createLibraryFonts(options);

  async function load(): Promise<LoadedDoc> {
    await flushStorage();
    const defaults = { state: { projects: [] } as WorkspaceState, decks: {} as Dict<string>, revs: {} as Dict<string> };
    return transactStored(defaults, 'readonly', ({ state, decks, revs }) => {
      const project = validProject(id, state);
      const content = decks[id];
      if (!content) throw new Error('Project content missing');
      return { result: { content, rev: revs[id] || '1', name: params.name || project.name || id, path } };
    });
  }

  async function save(content: string, opts: { rev: string; force?: boolean }): Promise<{ rev: string }> {
    await flushStorage();
    const defaults = { ...initialSnapshot(), decks: {} as Dict<string>, revs: {} as Dict<string> };
    const rev = await transactStored(defaults, 'readwrite', (snapshot) => {
      const { state, decks, revs, 'deck-history': history } = snapshot;
      validProject(id, state);
      if (isStale(opts.rev, revs[id], opts.force)) throw new ConflictError('File changed');
      const initial = ensureInitialDeck(id, snapshot);
      const next = nextRevision(revs[id]);
      const previous = { name: next, content: decks[id] ?? '' };
      return {
        result: next,
        writes: {
          ...initial.writes,
          'deck-history': { ...history, [id]: [previous, ...(history[id] ?? [])].slice(0, HISTORY_LIMIT) },
          decks: { ...decks, [id]: content },
          revs: { ...revs, [id]: next },
        },
      };
    });
    // The host re-reads decks and revs as soon as it receives this message.
    postToHost({ source: 'popost-editor', type: 'saved', id });
    return { rev };
  }

  async function initial(): Promise<InitialDoc> {
    await flushStorage();
    const record = await transactStored(initialSnapshot(), 'readwrite', (snapshot) => {
      validProject(id, snapshot.state);
      return ensureInitialDeck(id, snapshot);
    });
    return {
      content: record.content,
      available: !!record.content && (record.source === 'create' || record.source === 'earliest-retained-history'),
      reliable: record.source === 'create',
      source: record.source,
      createdAt: record.createdAt,
    };
  }

  async function downloadAll(content: string, ctx: { rev: string }): Promise<{ rev: string }> {
    await requestImageDownload(id, content);
    return { rev: ctx.rev };
  }

  return { mode: 'browser', load, save, initial, preview: blobPreview, fontPalette, fontCSS, downloadAll };
}
