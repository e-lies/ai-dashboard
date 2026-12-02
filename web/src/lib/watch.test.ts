import { describe, expect, it } from 'vitest';
import type { DatasetMeta } from '../../../shared/types';
import {
  STABLE_MS,
  isWatchableName,
  listFiles,
  openFile,
  planScan,
  stateKey,
  type DirectoryEntry,
  type DraftDataset,
  type FileEntry,
  type FileState,
  type ScannedFile,
} from './watch';

// Faux dossiers en mémoire, au format de l'API d'accès aux fichiers.
type Tree = { [name: string]: Tree | { content: string; lastModified: number } };
function dir(name: string, tree: Tree): DirectoryEntry {
  const entries = (): (FileEntry | DirectoryEntry)[] =>
    Object.entries(tree).map(([n, v]) =>
      'content' in v
        ? { kind: 'file', name: n, getFile: async () => new File([v.content as string], n, { lastModified: v.lastModified as number }) }
        : dir(n, v as Tree),
    );
  return {
    kind: 'directory',
    name,
    async *values() {
      yield* entries();
    },
    getDirectoryHandle: async (n) => entries().find((e): e is DirectoryEntry => e.kind === 'directory' && e.name === n)!,
    getFileHandle: async (n) => entries().find((e): e is FileEntry => e.kind === 'file' && e.name === n)!,
  };
}

describe('lecture d’un dossier surveillé', () => {
  const root = dir('Rapports', {
    'ventes.xlsx': { content: 'x', lastModified: 1000 },
    '~$ventes.xlsx': { content: 'verrou', lastModified: 1000 },
    'notes.docx': { content: 'x', lastModified: 1000 },
    '2026': { 'janvier.csv': { content: 'a;b', lastModified: 2000 }, archives: { 'vieux.csv': { content: 'a', lastModified: 1 } } },
  });

  it('ne garde que les tableurs et CSV, sans les fichiers temporaires d’Excel', () => {
    expect(isWatchableName('ventes.XLSX')).toBe(true);
    expect(isWatchableName('~$ventes.xlsx')).toBe(false);
    expect(isWatchableName('.cache.csv')).toBe(false);
    expect(isWatchableName('notes.docx')).toBe(false);
  });

  it('parcourt les sous-dossiers seulement si demandé', async () => {
    expect((await listFiles(root, false)).map((f) => f.path)).toEqual(['ventes.xlsx']);
    const all = await listFiles(root, true);
    expect(all.map((f) => f.path)).toEqual(['2026/archives/vieux.csv', '2026/janvier.csv', 'ventes.xlsx']);
    expect(all[1]).toMatchObject({ name: 'janvier.csv', lastModified: 2000, size: 3 });
  });

  it('garde dans la liste un fichier verrouillé, marqué illisible', async () => {
    const lockedRoot: DirectoryEntry = {
      ...root,
      async *values() {
        yield {
          kind: 'file' as const,
          name: 'ouvert.xlsx',
          getFile: async () => {
            throw Object.assign(new Error('locked'), { name: 'NotReadableError' });
          },
        };
      },
    };
    expect(await listFiles(lockedRoot, false)).toEqual([
      { path: 'ouvert.xlsx', name: 'ouvert.xlsx', lastModified: 0, size: 0, unreadable: true },
    ]);
  });

  it('ouvre un fichier par son chemin relatif, avec un message clair s’il a disparu', async () => {
    expect(await (await openFile(root, '2026/janvier.csv')).text()).toBe('a;b');
    const gone: DirectoryEntry = {
      ...root,
      getFileHandle: async () => {
        throw Object.assign(new Error('A requested file or directory could not be found'), { name: 'NotFoundError' });
      },
    };
    await expect(openFile(gone, 'absent.csv')).rejects.toThrow('Le fichier « absent.csv » n’existe plus dans le dossier « Rapports ».');
  });
});

const NOW = 1_000_000;
const file = (path: string, lastModified = NOW - 60_000, size = 100): ScannedFile => ({ path, name: path.split('/').at(-1)!, lastModified, size });
const dataset = (id: string, watched?: DatasetMeta['watchedFile']): DatasetMeta => ({
  id,
  name: id,
  fileName: 'f.csv',
  rowCount: 1,
  createdAt: '',
  columns: [],
  watchedFile: watched,
});
const state = (path: string, f: ScannedFile, outcome: FileState['outcome']): [string, FileState] => [
  stateKey('F', path),
  { folderId: 'F', path, lastModified: f.lastModified, size: f.size, outcome },
];

describe('planification d’une analyse', () => {
  const base = { datasets: [] as DatasetMeta[], drafts: [] as DraftDataset[], states: new Map<string, FileState>(), now: NOW };

  it('crée un brouillon pour un nouveau fichier, mais attend qu’un fichier en cours de copie soit stable', () => {
    const fresh = file('neuf.csv', NOW - STABLE_MS / 2);
    expect(planScan('F', [file('a.csv'), fresh], base)).toEqual([{ kind: 'draft', file: file('a.csv') }]);
  });

  it('ne retraite pas une version déjà vue (brouillon supprimé, refus, attente)', () => {
    const f = file('a.csv');
    expect(planScan('F', [f], { ...base, states: new Map([state('a.csv', f, 'ignored')]) })).toEqual([]);
    // Même fichier, modifié depuis : il est de nouveau proposé.
    const changed = file('a.csv', f.lastModified + 5000);
    expect(planScan('F', [changed], { ...base, states: new Map([state('a.csv', f, 'ignored')]) })).toEqual([{ kind: 'draft', file: changed }]);
  });

  it('met à jour un jeu lié quand son fichier change, une seule fois par version', () => {
    const f = file('ventes.csv');
    const linked = dataset('ds', { folderId: 'F', path: 'ventes.csv', lastModified: f.lastModified - 1000, size: 100 });
    expect(planScan('F', [f], { ...base, datasets: [linked] })).toEqual([{ kind: 'refresh', datasetId: 'ds', file: f }]);
    // Version refusée ou en attente : pas de nouvelle tentative.
    expect(planScan('F', [f], { ...base, datasets: [linked], states: new Map([state('ventes.csv', f, 'refused')]) })).toEqual([]);
    // Version déjà chargée : rien à faire.
    const upToDate = dataset('ds', { folderId: 'F', path: 'ventes.csv', lastModified: f.lastModified, size: 100 });
    expect(planScan('F', [f], { ...base, datasets: [upToDate] })).toEqual([]);
    // Un jeu lié à un autre dossier ne compte pas.
    const other = dataset('ds', { folderId: 'G', path: 'ventes.csv', lastModified: 0, size: 1 });
    expect(planScan('F', [f], { ...base, datasets: [other] })[0]?.kind).toBe('draft');
  });

  it('fait suivre au brouillon la nouvelle version de son fichier', () => {
    const f = file('a.csv');
    const draft: DraftDataset = { id: 'd1', folderId: 'F', path: 'a.csv', name: 'a', lastModified: f.lastModified - 10, size: 100, createdAt: '' };
    expect(planScan('F', [f], { ...base, drafts: [draft] })).toEqual([{ kind: 'redraft', draftId: 'd1', file: f }]);
    expect(planScan('F', [f], { ...base, drafts: [{ ...draft, lastModified: f.lastModified }] })).toEqual([]);
  });

  it('ne traite pas un fichier verrouillé, sans pour autant le croire disparu', () => {
    const locked: ScannedFile = { path: 'ventes.csv', name: 'ventes.csv', lastModified: 0, size: 0, unreadable: true };
    const linked = dataset('ds', { folderId: 'F', path: 'ventes.csv', lastModified: 1, size: 1 });
    const draft: DraftDataset = { id: 'd1', folderId: 'F', path: 'ventes.csv', name: 'v', lastModified: 1, size: 1, createdAt: '' };
    expect(planScan('F', [locked], { ...base, datasets: [linked] })).toEqual([]);
    expect(planScan('F', [locked], { ...base, drafts: [draft] })).toEqual([]);
    expect(planScan('F', [{ ...locked, path: 'neuf.csv' }], base)).toEqual([]);
  });

  it('retire un brouillon dont le fichier a disparu', () => {
    const draft: DraftDataset = { id: 'd1', folderId: 'F', path: 'a.csv', name: 'a', lastModified: 1, size: 1, createdAt: '' };
    expect(planScan('F', [], { ...base, drafts: [draft] })).toEqual([{ kind: 'draftGone', draftId: 'd1', path: 'a.csv' }]);
    expect(planScan('F', [], { ...base, drafts: [draft], complete: false })).toEqual([]);
    expect(planScan('G', [], { ...base, drafts: [draft] })).toEqual([]);
  });

  it('signale un fichier lié disparu, puis rétabli, sauf si la liste est incomplète', () => {
    const linked = dataset('ds', { folderId: 'F', path: 'ventes.csv', lastModified: 1, size: 1 });
    expect(planScan('F', [], { ...base, datasets: [linked] })).toEqual([{ kind: 'missing', datasetId: 'ds', path: 'ventes.csv' }]);
    expect(planScan('F', [], { ...base, datasets: [linked], complete: false })).toEqual([]);
    const f = file('ventes.csv', 1, 1);
    const missing = dataset('ds', { folderId: 'F', path: 'ventes.csv', lastModified: 1, size: 1, missing: true });
    expect(planScan('F', [f], { ...base, datasets: [missing] })).toEqual([{ kind: 'found', datasetId: 'ds', path: 'ventes.csv' }]);
    expect(planScan('F', [], { ...base, datasets: [missing] })).toEqual([]);
  });
});
