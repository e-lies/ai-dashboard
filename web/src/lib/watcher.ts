/**
 * Exécution de la surveillance de dossiers : état (Zustand), analyses périodiques
 * et application des actions décidées par `planScan` (watch.ts).
 *
 * Règles :
 * - un fichier lié dont la nouvelle version contient toutes les colonnes du schéma, sans valeur
 *   non convertible, met à jour le jeu automatiquement ;
 * - avec des valeurs non convertibles, ou sans aucune ligne, la mise à jour attend une validation ;
 * - s'il manque des colonnes, elle est refusée (consignée dans le journal) ;
 * - chaque version d'un fichier n'est traitée qu'une fois (FileState).
 */
import { nanoid } from 'nanoid';
import { create } from 'zustand';
import type { DatasetMeta, WatchedFileRef } from '../../../shared/types';
import { useApp } from '../store';
import { fmtLines } from './format';
import { readFile } from './ingest';
import { prepareRefresh } from './refresh';
import { storage } from './storage';
import {
  MAX_FILES,
  folderAccess,
  isWatchSupported,
  listFiles,
  openFile,
  pickDirectory,
  planScan,
  stateKey,
  type Access,
  type DraftDataset,
  type FileOutcome,
  type PendingUpdate,
  type ScanAction,
  type WatchedFolder,
  type WatchEvent,
} from './watch';

/** Intervalle entre deux analyses automatiques, tant que l'application est ouverte et visible. */
export const SCAN_INTERVAL_MS = 60_000;
const MAX_EVENTS = 200;

interface WatchState {
  supported: boolean;
  ready: boolean;
  folders: WatchedFolder[];
  access: Record<string, Access>;
  drafts: DraftDataset[];
  pending: PendingUpdate[];
  events: WatchEvent[];
  scanning: boolean;
  lastScanAt: number;

  init(): Promise<void>;
  addFolder(recursive: boolean): Promise<void>;
  removeFolder(id: string): Promise<void>;
  /** Redemande l'autorisation de lecture (doit suivre un clic), puis analyse le dossier. */
  requestAccess(id: string): Promise<void>;
  scanAll(): Promise<void>;

  draftFile(draft: DraftDataset): Promise<File>;
  saveDraft(draft: DraftDataset): Promise<void>;
  /** Supprime un brouillon : cette version du fichier est ignorée jusqu'à sa prochaine modification. */
  deleteDraft(id: string): Promise<void>;
  /** Le brouillon est devenu un jeu de données, ou a servi à en mettre un à jour. */
  consumeDraft(id: string): Promise<void>;

  applyPending(datasetId: string): Promise<void>;
  dismissPending(datasetId: string): Promise<void>;
  /** Le jeu ne suit plus son fichier source. */
  unlinkDataset(datasetId: string): Promise<void>;
}

const baseName = (path: string) => path.split('/').at(-1)!.replace(/\.[^.]+$/, '');

export const useWatch = create<WatchState>((set, get) => {
  async function log(e: Omit<WatchEvent, 'id' | 'at'>) {
    const events = [{ ...e, id: nanoid(8), at: new Date().toISOString() }, ...get().events].slice(0, MAX_EVENTS);
    set({ events });
    await storage.saveEvents(events);
  }

  const record = (folderId: string, path: string, file: { lastModified: number; size: number }, outcome: FileOutcome) =>
    storage.saveFileState({ folderId, path, lastModified: file.lastModified, size: file.size, outcome });

  const ref = (folderId: string, path: string, file: File): WatchedFileRef => ({
    folderId,
    path,
    lastModified: file.lastModified,
    size: file.size,
  });

  async function removePending(datasetId: string) {
    await storage.deletePending(datasetId);
    set((s) => ({ pending: s.pending.filter((p) => p.datasetId !== datasetId) }));
  }

  /** Met à jour un jeu à partir de son fichier. `force` : appliquer malgré les valeurs non convertibles (validation). */
  async function refreshFromFile(folder: WatchedFolder, meta: DatasetMeta, path: string, force: boolean) {
    const file = await openFile(folder.handle, path);
    const plan = prepareRefresh(meta, await readFile(file));
    const base = { folderName: folder.name, path, datasetId: meta.id };
    // Le fichier est là : il n'est plus « introuvable », même si cette version est refusée ou mise en attente.
    if (meta.watchedFile?.missing) {
      meta = { ...meta, watchedFile: { ...meta.watchedFile, missing: false } };
      await useApp.getState().updateDatasetMeta(meta);
    }

    if (!plan.ok) {
      await record(folder.id, path, file, 'refused');
      await log({
        ...base,
        kind: 'refused',
        message: `Mise à jour de « ${meta.name} » refusée : colonnes manquantes (${plan.missing.join(', ')}).`,
      });
      return;
    }
    if (!force && (plan.rejected.length || plan.meta.rowCount === 0)) {
      const p: PendingUpdate = {
        datasetId: meta.id,
        folderId: folder.id,
        path,
        lastModified: file.lastModified,
        size: file.size,
        detectedAt: new Date().toISOString(),
        rowCount: plan.meta.rowCount,
        rejected: plan.rejected,
      };
      await storage.savePending(p);
      set((s) => ({ pending: [p, ...s.pending.filter((x) => x.datasetId !== meta.id)] }));
      await record(folder.id, path, file, 'pending');
      await log({
        ...base,
        kind: 'pending',
        message:
          plan.meta.rowCount === 0
            ? `Nouvelle version de « ${meta.name} » sans aucune ligne : mise à jour à valider.`
            : `Nouvelle version de « ${meta.name} » avec des valeurs non convertibles : mise à jour à valider.`,
      });
      return;
    }
    await useApp.getState().replaceDatasetData({ ...plan.meta, watchedFile: ref(folder.id, path, file) }, plan.rows);
    await record(folder.id, path, file, 'updated');
    await removePending(meta.id);
    await log({ ...base, kind: 'updated', message: `« ${meta.name} » mis à jour : ${fmtLines(plan.meta.rowCount)}.` });
  }

  async function execute(folder: WatchedFolder, a: ScanAction) {
    const datasets = useApp.getState().datasets;
    try {
      switch (a.kind) {
        case 'refresh': {
          const meta = datasets.find((d) => d.id === a.datasetId);
          if (meta) await refreshFromFile(folder, meta, a.file.path, false);
          break;
        }
        case 'draft': {
          const draft: DraftDataset = {
            id: nanoid(10),
            folderId: folder.id,
            path: a.file.path,
            name: baseName(a.file.path),
            lastModified: a.file.lastModified,
            size: a.file.size,
            createdAt: new Date().toISOString(),
          };
          await storage.saveDraft(draft);
          set((s) => ({ drafts: [draft, ...s.drafts] }));
          await record(folder.id, a.file.path, a.file, 'draft');
          await log({ kind: 'draft', folderName: folder.name, path: a.file.path, draftId: draft.id, message: `Nouveau fichier : brouillon « ${draft.name} » créé.` });
          break;
        }
        case 'redraft': {
          const draft = get().drafts.find((d) => d.id === a.draftId);
          if (!draft) break;
          const next = { ...draft, lastModified: a.file.lastModified, size: a.file.size };
          await storage.saveDraft(next);
          set((s) => ({ drafts: s.drafts.map((d) => (d.id === next.id ? next : d)) }));
          await record(folder.id, a.file.path, a.file, 'draft');
          await log({ kind: 'draft', folderName: folder.name, path: a.file.path, draftId: draft.id, message: `Le fichier du brouillon « ${draft.name} » a été modifié.` });
          break;
        }
        case 'draftGone': {
          const draft = get().drafts.find((d) => d.id === a.draftId);
          if (!draft) break;
          await storage.deleteDraft(draft.id);
          set((s) => ({ drafts: s.drafts.filter((d) => d.id !== draft.id) }));
          await log({ kind: 'missing', folderName: folder.name, path: a.path, message: `Le fichier du brouillon « ${draft.name} » a disparu : brouillon retiré.` });
          break;
        }
        case 'missing':
        case 'found': {
          const meta = datasets.find((d) => d.id === a.datasetId);
          if (!meta?.watchedFile) break;
          await useApp.getState().updateDatasetMeta({ ...meta, watchedFile: { ...meta.watchedFile, missing: a.kind === 'missing' } });
          if (a.kind === 'missing') {
            await log({ kind: 'missing', folderName: folder.name, path: a.path, datasetId: meta.id, message: `Le fichier source de « ${meta.name} » est introuvable ; les données actuelles sont conservées.` });
          }
          break;
        }
      }
    } catch (e) {
      const path = 'path' in a ? a.path : a.file.path;
      // Fichier verrouillé ou illisible : la version n'est pas marquée traitée, elle sera retentée.
      await log({ kind: 'error', folderName: folder.name, path, message: `Fichier non traité : ${(e as Error).message}` });
    }
  }

  async function saveFolder(folder: WatchedFolder) {
    await storage.saveFolder(folder);
    set((s) => ({ folders: s.folders.map((f) => (f.id === folder.id ? folder : f)) }));
  }

  return {
    supported: false,
    ready: false,
    folders: [],
    access: {},
    drafts: [],
    pending: [],
    events: [],
    scanning: false,
    lastScanAt: 0,

    async init() {
      const [folders, drafts, pending, events] = await Promise.all([
        storage.listFolders(),
        storage.listDrafts(),
        storage.listPending(),
        storage.loadEvents(),
      ]);
      const access: Record<string, Access> = {};
      for (const f of folders) access[f.id] = await folderAccess(f.handle);
      drafts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      set({ supported: isWatchSupported(), ready: true, folders, drafts, pending, events, access });
    },

    async addFolder(recursive) {
      let handle;
      try {
        handle = await pickDirectory();
      } catch (e) {
        if ((e as Error).name === 'AbortError') return; // choix annulé
        throw e;
      }
      for (const f of get().folders) {
        if (await f.handle.isSameEntry?.(handle)) throw new Error(`Le dossier « ${handle.name} » est déjà surveillé.`);
      }
      const folder: WatchedFolder = { id: nanoid(10), name: handle.name, handle, recursive, createdAt: new Date().toISOString() };
      await storage.saveFolder(folder);
      set((s) => ({ folders: [...s.folders, folder], access: { ...s.access, [folder.id]: 'granted' } }));
      await get().scanAll();
    },

    async removeFolder(id) {
      const { drafts, pending } = get();
      await Promise.all(drafts.filter((d) => d.folderId === id).map((d) => storage.deleteDraft(d.id)));
      await Promise.all(pending.filter((p) => p.folderId === id).map((p) => storage.deletePending(p.datasetId)));
      await storage.deleteFolder(id);
      for (const meta of useApp.getState().datasets.filter((d) => d.watchedFile?.folderId === id)) {
        await useApp.getState().updateDatasetMeta({ ...meta, watchedFile: undefined });
      }
      set((s) => ({
        folders: s.folders.filter((f) => f.id !== id),
        drafts: s.drafts.filter((d) => d.folderId !== id),
        pending: s.pending.filter((p) => p.folderId !== id),
      }));
    },

    async requestAccess(id) {
      const folder = get().folders.find((f) => f.id === id);
      if (!folder) return;
      const a = await folderAccess(folder.handle, true);
      set((s) => ({ access: { ...s.access, [id]: a } }));
      if (a === 'granted') await get().scanAll();
    },

    async scanAll() {
      if (get().scanning) return;
      set({ scanning: true });
      try {
        const states = new Map((await storage.listFileStates()).map((s) => [stateKey(s.folderId, s.path), s]));
        for (const folder of get().folders) {
          const a = await folderAccess(folder.handle);
          if (a !== get().access[folder.id]) set((s) => ({ access: { ...s.access, [folder.id]: a } }));
          if (a !== 'granted') continue;
          let files;
          try {
            files = await listFiles(folder.handle, folder.recursive);
          } catch (e) {
            await log({ kind: 'error', folderName: folder.name, message: `Dossier illisible : ${(e as Error).message}` });
            continue;
          }
          const actions = planScan(folder.id, files, {
            datasets: useApp.getState().datasets,
            drafts: get().drafts,
            states,
            now: Date.now(),
            complete: files.length < MAX_FILES,
          });
          for (const action of actions) await execute(folder, action);
          await saveFolder({ ...folder, lastScanAt: new Date().toISOString() });
        }
      } finally {
        set({ scanning: false, lastScanAt: Date.now() });
      }
    },

    async draftFile(draft) {
      const folder = get().folders.find((f) => f.id === draft.folderId);
      if (!folder) throw new Error('Le dossier de ce brouillon n’est plus surveillé.');
      if ((await folderAccess(folder.handle)) !== 'granted') {
        throw new Error(`Autorisez d’abord l’accès au dossier « ${folder.name} » (page Dossiers surveillés).`);
      }
      return openFile(folder.handle, draft.path);
    },

    async saveDraft(draft) {
      await storage.saveDraft(draft);
      set((s) => ({ drafts: s.drafts.map((d) => (d.id === draft.id ? draft : d)) }));
    },

    async deleteDraft(id) {
      const draft = get().drafts.find((d) => d.id === id);
      if (!draft) return;
      await storage.deleteDraft(id);
      await record(draft.folderId, draft.path, draft, 'ignored');
      set((s) => ({ drafts: s.drafts.filter((d) => d.id !== id) }));
    },

    async consumeDraft(id) {
      const draft = get().drafts.find((d) => d.id === id);
      if (!draft) return;
      await storage.deleteDraft(id);
      await record(draft.folderId, draft.path, draft, 'linked');
      set((s) => ({ drafts: s.drafts.filter((d) => d.id !== id) }));
    },

    async applyPending(datasetId) {
      const p = get().pending.find((x) => x.datasetId === datasetId);
      const folder = p && get().folders.find((f) => f.id === p.folderId);
      const meta = useApp.getState().datasets.find((d) => d.id === datasetId);
      if (!p || !folder || !meta) return;
      await refreshFromFile(folder, meta, p.path, true);
    },

    async dismissPending(datasetId) {
      await removePending(datasetId);
    },

    async unlinkDataset(datasetId) {
      const meta = useApp.getState().datasets.find((d) => d.id === datasetId);
      if (!meta?.watchedFile) return;
      await removePending(datasetId);
      await useApp.getState().updateDatasetMeta({ ...meta, watchedFile: undefined });
    },
  };
});

/** Libellé d'un fichier surveillé : « dossier / chemin ». */
export function watchedLabel(ref: WatchedFileRef, folders: WatchedFolder[]): string {
  const folder = folders.find((f) => f.id === ref.folderId);
  return `${folder?.name ?? 'dossier retiré'} / ${ref.path}`;
}
