/**
 * Persistance locale dans IndexedDB (navigateur de l'utilisateur seulement).
 * Les données ne quittent pas le poste ; seuls le schéma et des statistiques
 * sont envoyés au LLM.
 */
import { createStore, del, get, keys, set } from 'idb-keyval';
import type { CellValue, DashboardSpec, DatasetMeta } from '../../../shared/types';
import type { ChatThread } from './chatThreads';
import type { DraftDataset, FileState, PendingUpdate, WatchedFolder, WatchEvent } from './watch';

const store = createStore('tq-dashboard', 'kv');

const K = {
  meta: (id: string) => `dataset:meta:${id}`,
  rows: (id: string) => `dataset:rows:${id}`,
  dash: (id: string) => `dashboard:${id}`,
  thread: (dashboardId: string, id: string) => `thread:${dashboardId}:${id}`,
  folder: (id: string) => `watch:folder:${id}`,
  file: (folderId: string, path: string) => `watch:file:${folderId}\u0000${path}`,
  draft: (id: string) => `watch:draft:${id}`,
  pending: (datasetId: string) => `watch:pending:${datasetId}`,
  removed: (datasetId: string, columnId: string) => `dataset:removed:${datasetId}:${columnId}`,
};

async function listByPrefix<T>(prefix: string): Promise<T[]> {
  const all = (await keys(store)).filter((k): k is string => typeof k === 'string' && k.startsWith(prefix));
  const values: (T | undefined)[] = await Promise.all(all.map((k) => get<T>(k, store)));
  return values.filter((v): v is T => v !== undefined);
}

export const storage = {
  async saveDataset(meta: DatasetMeta, rows: CellValue[][]) {
    await set(K.rows(meta.id), rows, store);
    await set(K.meta(meta.id), meta, store);
  },
  saveDatasetMeta: (meta: DatasetMeta) => set(K.meta(meta.id), meta, store),
  listDatasets: () => listByPrefix<DatasetMeta>('dataset:meta:'),
  loadRows: (id: string) => get<CellValue[][]>(K.rows(id), store),
  async deleteDataset(id: string) {
    await del(K.meta(id), store);
    await del(K.rows(id), store);
    const removed = (await keys(store)).filter((k): k is string => typeof k === 'string' && k.startsWith(`dataset:removed:${id}:`));
    await Promise.all(removed.map((k) => del(k, store)));
  },
  /** Valeurs d'une colonne supprimée, conservées pour pouvoir la restaurer. */
  saveRemovedValues: (datasetId: string, columnId: string, values: CellValue[]) => set(K.removed(datasetId, columnId), values, store),
  loadRemovedValues: (datasetId: string, columnId: string) => get<CellValue[]>(K.removed(datasetId, columnId), store),
  deleteRemovedValues: (datasetId: string, columnId: string) => del(K.removed(datasetId, columnId), store),

  saveDashboard: (d: DashboardSpec) => set(K.dash(d.id), d, store),
  listDashboards: () => listByPrefix<DashboardSpec>('dashboard:'),
  /** Supprime le dashboard et ses discussions enregistrées. */
  async deleteDashboard(id: string) {
    await del(K.dash(id), store);
    const threads = await listByPrefix<ChatThread>(`thread:${id}:`);
    await Promise.all(threads.map((t) => del(K.thread(t.dashboardId, t.id), store)));
  },

  saveThread: (t: ChatThread) => set(K.thread(t.dashboardId, t.id), t, store),
  listThreads: (dashboardId: string) => listByPrefix<ChatThread>(`thread:${dashboardId}:`),
  deleteThread: (dashboardId: string, id: string) => del(K.thread(dashboardId, id), store),

  // Surveillance de dossiers. Les poignées de dossier (FileSystemDirectoryHandle) se conservent dans IndexedDB ;
  // l'autorisation de lecture, elle, doit être redonnée par l'utilisateur à chaque session.
  saveFolder: (f: WatchedFolder) => set(K.folder(f.id), f, store),
  listFolders: () => listByPrefix<WatchedFolder>('watch:folder:'),
  async deleteFolder(id: string) {
    await del(K.folder(id), store);
    const prefixes = [`watch:file:${id}\u0000`];
    const all = (await keys(store)).filter((k): k is string => typeof k === 'string' && prefixes.some((p) => k.startsWith(p)));
    await Promise.all(all.map((k) => del(k, store)));
  },
  saveFileState: (s: FileState) => set(K.file(s.folderId, s.path), s, store),
  listFileStates: () => listByPrefix<FileState>('watch:file:'),
  saveDraft: (d: DraftDataset) => set(K.draft(d.id), d, store),
  listDrafts: () => listByPrefix<DraftDataset>('watch:draft:'),
  deleteDraft: (id: string) => del(K.draft(id), store),
  savePending: (p: PendingUpdate) => set(K.pending(p.datasetId), p, store),
  listPending: () => listByPrefix<PendingUpdate>('watch:pending:'),
  deletePending: (datasetId: string) => del(K.pending(datasetId), store),
  saveEvents: (events: WatchEvent[]) => set('watch:events', events, store),
  loadEvents: async () => (await get<WatchEvent[]>('watch:events', store)) ?? [],
};
