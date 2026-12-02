/**
 * Surveillance de dossiers dans le navigateur (API d'accès aux fichiers de Chrome et Edge).
 *
 * Le navigateur reçoit l'autorisation de lire un dossier ; l'application le parcourt
 * régulièrement, tant qu'elle est ouverte. Rien ne transite par un serveur.
 * - Fichier lié à un jeu de données et modifié : mise à jour des données (refresh.ts).
 * - Nouveau fichier : brouillon de jeu de données, à vérifier puis publier.
 * - Fichier lié disparu : le jeu est conservé et marqué « source introuvable ».
 *
 * Ce module contient les types, la lecture des dossiers et la planification
 * (fonction pure `planScan`) ; l'exécution est dans watcher.ts.
 */
import type { ColumnSchema, DatasetMeta } from '../../../shared/types';

// ---------------------------------------------------------------------------
// Accès aux dossiers (sous-ensemble de l'API, typé localement)
// ---------------------------------------------------------------------------

type PermissionMode = { mode: 'read' };
export type Access = 'granted' | 'prompt' | 'denied';

export interface FileEntry {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
}

export interface DirectoryEntry {
  kind: 'directory';
  name: string;
  values(): AsyncIterable<FileEntry | DirectoryEntry>;
  getDirectoryHandle(name: string): Promise<DirectoryEntry>;
  getFileHandle(name: string): Promise<FileEntry>;
  queryPermission?(opts: PermissionMode): Promise<Access>;
  requestPermission?(opts: PermissionMode): Promise<Access>;
  isSameEntry?(other: DirectoryEntry): Promise<boolean>;
}

/** Vrai si le navigateur permet de choisir et de lire un dossier (Chrome, Edge). */
export function isWatchSupported(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

/** Ouvre le sélecteur de dossier du navigateur (doit suivre un clic de l'utilisateur). */
export async function pickDirectory(): Promise<DirectoryEntry> {
  const picker = (window as unknown as { showDirectoryPicker(o: object): Promise<DirectoryEntry> }).showDirectoryPicker;
  return picker({ mode: 'read', id: 'tq-dashboard-watch' });
}

/** État de l'autorisation de lecture. Un dossier sans méthode de permission (ex. stockage privé) est accessible. */
export async function folderAccess(handle: DirectoryEntry, request = false): Promise<Access> {
  const fn = request ? handle.requestPermission : handle.queryPermission;
  if (!fn) return 'granted';
  try {
    return await fn.call(handle, { mode: 'read' });
  } catch {
    return 'denied';
  }
}

// ---------------------------------------------------------------------------
// Types persistés
// ---------------------------------------------------------------------------

export interface WatchedFolder {
  id: string;
  name: string;
  handle: DirectoryEntry;
  recursive: boolean;
  createdAt: string;
  lastScanAt?: string;
}

/** Ce qui a été fait de la dernière version vue d'un fichier : elle n'est plus traitée tant qu'elle ne change pas. */
export type FileOutcome = 'updated' | 'draft' | 'pending' | 'refused' | 'ignored' | 'error' | 'linked';

export interface FileState {
  folderId: string;
  path: string;
  lastModified: number;
  size: number;
  outcome: FileOutcome;
}

/** Nouveau fichier détecté : brouillon de jeu de données, à vérifier puis publier. */
export interface DraftDataset {
  id: string;
  folderId: string;
  path: string;
  name: string;
  lastModified: number;
  size: number;
  createdAt: string;
  /** Réglages enregistrés par l'utilisateur dans l'assistant (repris à la réouverture). */
  saved?: { name: string; sheetIdx: number; headerRow: number; columns: ColumnSchema[] };
}

/** Mise à jour détectée mais non appliquée automatiquement (valeurs non convertibles ou fichier vide). */
export interface PendingUpdate {
  datasetId: string;
  folderId: string;
  path: string;
  lastModified: number;
  size: number;
  detectedAt: string;
  rowCount: number;
  rejected: { column: string; count: number }[];
}

export type WatchEventKind = 'updated' | 'draft' | 'pending' | 'refused' | 'missing' | 'error' | 'access';

export interface WatchEvent {
  id: string;
  at: string;
  kind: WatchEventKind;
  folderName: string;
  path?: string;
  message: string;
  datasetId?: string;
  draftId?: string;
}

// ---------------------------------------------------------------------------
// Lecture d'un dossier
// ---------------------------------------------------------------------------

const EXTENSIONS = /\.(xlsx|xlsm|xls|ods|csv|tsv|txt)$/i;
/** Plafonds de parcours, pour ne pas bloquer le navigateur sur un très gros partage réseau. */
export const MAX_FILES = 2000;
export const MAX_DEPTH = 6;

/** Fichier à surveiller : tableur ou CSV, hors fichiers temporaires (~$…) et cachés. */
export function isWatchableName(name: string): boolean {
  return EXTENSIONS.test(name) && !name.startsWith('~$') && !name.startsWith('.');
}

export interface ScannedFile {
  path: string;
  name: string;
  lastModified: number;
  size: number;
  /**
   * Fichier présent mais illisible pour l'instant (verrouillé par Excel sur un partage réseau, copie en cours…) :
   * il compte comme présent, mais ne sera traité qu'une fois lisible.
   */
  unreadable?: boolean;
}

/** Liste les fichiers surveillables d'un dossier (et de ses sous-dossiers si demandé). */
export async function listFiles(root: DirectoryEntry, recursive: boolean): Promise<ScannedFile[]> {
  const out: ScannedFile[] = [];
  async function walk(dir: DirectoryEntry, prefix: string, depth: number) {
    for await (const entry of dir.values()) {
      if (out.length >= MAX_FILES) return;
      if (entry.kind === 'directory') {
        if (recursive && depth < MAX_DEPTH && !entry.name.startsWith('.')) {
          await walk(entry, `${prefix}${entry.name}/`, depth + 1);
        }
      } else if (isWatchableName(entry.name)) {
        try {
          const f = await entry.getFile();
          out.push({ path: `${prefix}${entry.name}`, name: entry.name, lastModified: f.lastModified, size: f.size });
        } catch {
          // Fichier verrouillé ou en cours d'écriture : il n'est surtout pas « disparu ». Il sera relu à l'analyse suivante.
          out.push({ path: `${prefix}${entry.name}`, name: entry.name, lastModified: 0, size: 0, unreadable: true });
        }
      }
    }
  }
  await walk(root, '', 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Ouvre un fichier par son chemin relatif au dossier surveillé. */
export async function openFile(root: DirectoryEntry, path: string): Promise<File> {
  const parts = path.split('/');
  try {
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
    return await (await dir.getFileHandle(parts.at(-1)!)).getFile();
  } catch (e) {
    if ((e as Error).name === 'NotFoundError') {
      throw new Error(`Le fichier « ${path} » n’existe plus dans le dossier « ${root.name} ».`);
    }
    if ((e as Error).name === 'NotAllowedError') {
      throw new Error(`L’accès au dossier « ${root.name} » n’est pas autorisé : autorisez-le dans Dossiers surveillés.`);
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Planification (pure)
// ---------------------------------------------------------------------------

/** Un fichier modifié depuis moins longtemps est peut-être en cours de copie : il attend l'analyse suivante. */
export const STABLE_MS = 5_000;

export type ScanAction =
  | { kind: 'refresh'; datasetId: string; file: ScannedFile }
  | { kind: 'draft'; file: ScannedFile }
  | { kind: 'redraft'; draftId: string; file: ScannedFile }
  | { kind: 'missing'; datasetId: string; path: string }
  | { kind: 'found'; datasetId: string; path: string }
  | { kind: 'draftGone'; draftId: string; path: string };

export const stateKey = (folderId: string, path: string) => `${folderId}\u0000${path}`;

/**
 * Décide quoi faire des fichiers d'un dossier :
 * - version déjà traitée (même date et même taille) : rien ;
 * - fichier lié à un jeu et différent de la version chargée : mise à jour ;
 * - fichier d'un brouillon, modifié : le brouillon suit la nouvelle version ;
 * - autre fichier : nouveau brouillon ;
 * - fichier lié introuvable : le jeu est signalé (une seule fois), puis rétabli s'il réapparaît.
 * `complete` est faux si la liste a été tronquée : on ne conclut alors à aucune disparition.
 */
export function planScan(
  folderId: string,
  files: ScannedFile[],
  ctx: { datasets: DatasetMeta[]; drafts: DraftDataset[]; states: Map<string, FileState>; now: number; complete?: boolean },
): ScanAction[] {
  const actions: ScanAction[] = [];
  const present = new Set(files.map((f) => f.path));

  for (const f of files) {
    if (f.unreadable || ctx.now - f.lastModified < STABLE_MS) continue;
    const state = ctx.states.get(stateKey(folderId, f.path));
    const linked = ctx.datasets.find((d) => d.watchedFile?.folderId === folderId && d.watchedFile.path === f.path);

    if (linked) {
      const w = linked.watchedFile!;
      const changed = w.lastModified !== f.lastModified || w.size !== f.size;
      const handled = state && state.lastModified === f.lastModified && state.size === f.size;
      if (changed && !handled) actions.push({ kind: 'refresh', datasetId: linked.id, file: f });
      else if (w.missing) actions.push({ kind: 'found', datasetId: linked.id, path: f.path });
      continue;
    }
    if (state && state.lastModified === f.lastModified && state.size === f.size) continue;

    const draft = ctx.drafts.find((d) => d.folderId === folderId && d.path === f.path);
    if (draft) {
      if (draft.lastModified !== f.lastModified || draft.size !== f.size) actions.push({ kind: 'redraft', draftId: draft.id, file: f });
      continue;
    }
    actions.push({ kind: 'draft', file: f });
  }

  if (ctx.complete === false) return actions;
  for (const d of ctx.datasets) {
    const w = d.watchedFile;
    if (w && w.folderId === folderId && !w.missing && !present.has(w.path)) {
      actions.push({ kind: 'missing', datasetId: d.id, path: w.path });
    }
  }
  // Brouillon dont le fichier a disparu : il n'a plus rien à proposer.
  for (const d of ctx.drafts) {
    if (d.folderId === folderId && !present.has(d.path)) actions.push({ kind: 'draftGone', draftId: d.id, path: d.path });
  }
  return actions;
}
