/**
 * Modification du schéma d'un jeu de données existant : renommer, changer le type, supprimer des colonnes, ou en
 * ajouter depuis un nouveau fichier.
 *
 * Les ids des colonnes ne changent jamais : un renommage n'affecte aucun dashboard. Un changement de type convertit
 * les valeurs déjà chargées (une valeur non convertible devient vide). Une colonne supprimée disparaît des lignes ; les
 * widgets et filtres qui l'utilisaient deviennent obsolètes (voir validity.ts), sans être supprimés.
 */
import type { CellValue, ColumnRole, ColumnSchema, ColumnType, DatasetMeta, RemovedColumn } from '../../../shared/types';
import { normalizeText } from './fuzzy';
import { baseColumns, computedColumns, nextColumnId, referencedColumns } from './computed';
import type { RawTable, RawWorkbook } from './ingest';
import { computeStats, normalizeCell, normalizeRows, profileTable } from './profile';
import { findSource } from './refresh';

export interface ColumnEdit {
  id: string;
  name: string;
  type: ColumnType;
  /**
   * Format des dates dans le fichier source. Pour une colonne qui devient une date, il sert à convertir les valeurs
   * actuelles ; pour une colonne déjà date, seulement à lire les prochains fichiers (les valeurs chargées sont déjà
   * au format AAAA-MM-JJ).
   */
  datePattern?: string | null;
  role: ColumnRole;
  description: string | null;
  removed: boolean;
}

export const COLUMN_DESCRIPTION_MAX = 500;
const cleanDescription = (d: string | null | undefined) => (d ?? '').replace(/\s+/g, ' ').trim().slice(0, COLUMN_DESCRIPTION_MAX);

/** Vrai si la modification change quelque chose à la colonne. */
export function isEdited(c: ColumnSchema, e: ColumnEdit): boolean {
  return (
    e.removed ||
    e.name.trim() !== c.name ||
    e.type !== c.type ||
    e.role !== c.role ||
    cleanDescription(e.description) !== cleanDescription(c.description) ||
    (e.type === 'date' && (e.datePattern || null) !== (c.datePattern || null))
  );
}

export interface SchemaChange {
  meta: DatasetMeta;
  rows: CellValue[][];
  /** Valeurs des colonnes supprimées, conservées à part pour pouvoir les restaurer. */
  removedValues: { id: string; values: CellValue[] }[];
  /** Valeurs devenues vides faute de conversion, par colonne dont le type change. */
  rejected: { column: string; count: number }[];
  removed: ColumnSchema[];
  /** Colonnes calculées qui utilisent une colonne supprimée : elles seront vides. */
  brokenComputed: ColumnSchema[];
}

/** Modifications proposées pour chaque colonne (état initial de l'éditeur). */
export const editsOf = (meta: DatasetMeta): ColumnEdit[] =>
  meta.columns.map((c) => ({
    id: c.id,
    name: c.name,
    type: c.type,
    datePattern: c.datePattern ?? null,
    role: c.role,
    description: c.description ?? null,
    removed: false,
  }));

/** Problèmes bloquants des modifications (noms vides ou en double, calcul supprimé autrement). */
export function editProblems(meta: DatasetMeta, edits: ColumnEdit[]): string[] {
  const out: string[] = [];
  const kept = edits.filter((e) => !e.removed);
  if (!kept.some((e) => !meta.columns.find((c) => c.id === e.id)?.computed)) out.push('Le jeu doit garder au moins une colonne du fichier.');
  // Les doublons ne sont vérifiés que pour les colonnes renommées : un jeu importé peut déjà avoir deux en-têtes qui ne
  // diffèrent que par la casse (« Montant » et « montant »), et cela ne doit pas empêcher de modifier le reste du schéma.
  const original = (e: ColumnEdit) => meta.columns.find((c) => c.id === e.id)?.name ?? '';
  for (const e of kept) {
    const name = e.name.trim();
    if (!name) {
      out.push('Chaque colonne doit avoir un nom.');
      continue;
    }
    if (name === original(e)) continue;
    const key = name.toLowerCase();
    if (kept.some((o) => o !== e && o.name.trim().toLowerCase() === key)) out.push(`Deux colonnes s’appelleraient « ${name} ».`);
  }
  return [...new Set(out)];
}

/**
 * Applique les modifications aux lignes stockées (colonnes du fichier seulement, dans l'ordre du schéma) et au schéma.
 * Fonction pure : rien n'est enregistré.
 */
export function applySchemaChange(meta: DatasetMeta, rows: CellValue[][], edits: ColumnEdit[], now = new Date()): SchemaChange {
  const editOf = (c: ColumnSchema) => edits.find((e) => e.id === c.id);
  const base = baseColumns(meta);
  const keptIdx: number[] = [];
  const kept: ColumnSchema[] = [];
  base.forEach((c, i) => {
    const e = editOf(c);
    if (e?.removed) return;
    keptIdx.push(i);
    kept.push(updated(c, e));
  });

  const rejected = new Array<number>(kept.length).fill(0);
  const changedType = kept.map((c, k) => c.type !== base[keptIdx[k]!]!.type);
  // Renommages seuls : les lignes ne changent pas (rien à recopier, ce qui garde l'aperçu instantané sur un gros jeu).
  const rowsUnchanged = keptIdx.length === base.length && !changedType.some(Boolean);
  const newRows = rowsUnchanged
    ? rows
    : rows.map((r) =>
        keptIdx.map((i, k) => {
          const v = r[i] ?? null;
          if (!changedType[k]) return v;
          const out = normalizeCell(v, kept[k]!);
          if (out === null && v !== null) rejected[k]!++;
          return out;
        }),
      );
  // Statistiques recalculées seulement pour les colonnes dont le type change : les autres gardent les leurs.
  const retypedIdx = changedType.flatMap((changed, k) => (changed ? [k] : []));
  const restated = computeStats(
    newRows.map((r) => retypedIdx.map((k) => r[k] ?? null)),
    retypedIdx.map((k) => kept[k]!),
  );
  const keptWithStats = kept.map((c, k) => (changedType[k] ? restated[retypedIdx.indexOf(k)]! : c));

  const removed = meta.columns.filter((c) => editOf(c)?.removed);
  const removedIds = new Set(removed.map((c) => c.id));
  const stamp = rowsStamp(meta);
  const removedEntries: RemovedColumn[] = removed.map((c) => {
    const { stats: _stats, ...column } = c;
    return { id: c.id, name: c.name, column, index: base.indexOf(c), removedAt: now.toISOString(), rowsStamp: stamp };
  });
  const removedValues = removed.map((c) => {
    const i = base.indexOf(c);
    return { id: c.id, values: rows.map((r) => r[i] ?? null) };
  });
  const computed = computedColumns(meta)
    .filter((c) => !removedIds.has(c.id))
    .map((c) => updated(c, editOf(c), false));
  const brokenComputed = computed.filter((c) =>
    referencedColumns(c.computed!.kind, c.computed!.expression, meta).some((r) => removedIds.has(r.id)),
  );

  return {
    meta: {
      ...meta,
      columns: [...keptWithStats, ...computed],
      schemaUpdatedAt: now.toISOString(),
      ...(removed.length
        ? { removedColumns: [...(meta.removedColumns ?? []).filter((r) => !removedIds.has(r.id)), ...removedEntries] }
        : {}),
    },
    rows: newRows,
    removedValues,
    rejected: kept.map((c, k) => ({ column: c.name, count: rejected[k]! })).filter((r) => r.count > 0),
    removed,
    brokenComputed,
  };
}

/** Colonne après modification. Un renommage garde le nom d'origine pour retrouver la colonne dans les prochains fichiers. */
function updated(c: ColumnSchema, e: ColumnEdit | undefined, allowType = true): ColumnSchema {
  if (!e || !isEdited(c, allowType ? e : { ...e, type: c.type })) return c;
  const name = e.name.trim();
  const renamed = name !== c.name;
  const retyped = allowType && e.type !== c.type;
  const type = retyped ? e.type : c.type;
  const description = cleanDescription(e.description);
  return {
    ...c,
    name,
    ...(renamed && !c.computed ? { sourceName: c.sourceName ?? c.name } : {}),
    ...(retyped ? { type, stats: undefined } : {}),
    datePattern: type === 'date' ? e.datePattern || null : null,
    role: e.role,
    description: description || null,
    source: 'user',
  };
}

// ---------------------------------------------------------------------------
// Restauration d'une colonne supprimée
// ---------------------------------------------------------------------------

/** Empreinte des lignes : elle change quand les lignes sont remplacées par un nouveau fichier. */
export const rowsStamp = (meta: Pick<DatasetMeta, 'updatedAt' | 'createdAt' | 'rowCount'>) =>
  `${meta.updatedAt ?? meta.createdAt}#${meta.rowCount}`;

/** Vrai si les valeurs conservées de la colonne correspondent encore aux lignes actuelles. */
export const canRestoreValues = (meta: DatasetMeta, r: RemovedColumn) => !!r.column && r.rowsStamp === rowsStamp(meta);

/**
 * Remet une colonne supprimée à sa place, avec son id d'origine (les widgets et filtres qui l'utilisaient redeviennent
 * valides) et ses valeurs conservées. Fonction pure.
 */
export function restoreColumn(meta: DatasetMeta, rows: CellValue[][], columnId: string, values: CellValue[], now = new Date()) {
  const entry = meta.removedColumns?.find((r) => r.id === columnId);
  if (!entry?.column) throw new Error('Cette colonne ne peut pas être restaurée ici : rechargez un fichier qui la contient.');
  if (!canRestoreValues(meta, entry) || values.length !== rows.length) {
    throw new Error('Les données ont été remplacées depuis la suppression : rechargez un fichier qui contient cette colonne.');
  }
  const taken = meta.columns.find((c) => c.name.trim().toLowerCase() === entry.name.trim().toLowerCase());
  if (taken) throw new Error(`Une colonne « ${taken.name} » existe déjà : renommez-la avant de restaurer celle-ci.`);
  const base = baseColumns(meta);
  const at = Math.min(entry.index ?? base.length, base.length);
  const [column] = computeStats(values.map((v) => [v]), [entry.column]);
  const newRows = rows.map((r, i) => [...r.slice(0, at), values[i] ?? null, ...r.slice(at)]);
  return {
    meta: {
      ...meta,
      columns: [...base.slice(0, at), column!, ...base.slice(at), ...computedColumns(meta)],
      removedColumns: meta.removedColumns!.filter((r) => r.id !== columnId),
      schemaUpdatedAt: now.toISOString(),
    },
    rows: newRows,
  };
}

// ---------------------------------------------------------------------------
// Ajout de colonnes depuis un nouveau fichier
// ---------------------------------------------------------------------------

export type AddColumnsPlan =
  | { ok: false; missing: string[] }
  | {
      ok: true;
      /** Colonnes du fichier absentes du schéma, avec le type détecté. */
      candidates: ColumnSchema[];
      /** Parmi elles, les colonnes supprimées retrouvées dans le fichier (restaurées avec leur id d'origine). */
      restoredIds: string[];
      /** Prépare le remplacement des données avec les colonnes choisies (par id de candidat). */
      build(selected: string[], now?: Date): { meta: DatasetMeta; rows: CellValue[][]; rejected: { column: string; count: number }[] };
    };

/**
 * Les nouvelles colonnes viennent avec leurs valeurs : le fichier doit contenir toutes les colonnes actuelles, et ses
 * lignes remplacent les lignes actuelles (comme une mise à jour des données).
 */
export function planAddColumns(meta: DatasetMeta, wb: RawWorkbook): AddColumnsPlan {
  const base = baseColumns(meta);
  const { sheetName, table, match } = findSource(wb, base, meta.sheetName);
  if (match.missing.length) return { ok: false, missing: match.missing };

  const extraIdx = table.headers.map((_, i) => i).filter((i) => !match.indexes.includes(i) && table.headers[i]!.trim() !== '');
  const extraTable: RawTable = { headers: extraIdx.map((i) => table.headers[i]!), rows: table.rows.map((r) => extraIdx.map((i) => r[i] ?? null)) };
  let next = nextColumnId(meta);
  const restoredIds: string[] = [];
  const candidates = profileTable(extraTable).map((h) => {
    const removed = (meta.removedColumns ?? []).find(
      (r) =>
        !restoredIds.includes(r.id) &&
        [r.name, r.column?.sourceName].some((n) => !!n && normalizeText(n) === normalizeText(h.schema.name)),
    );
    if (removed) {
      // Colonne supprimée retrouvée : elle reprend son id (ses widgets redeviennent valides) et sa définition.
      restoredIds.push(removed.id);
      return { ...h.schema, ...(removed.column ?? {}), id: removed.id, name: removed.name, stats: undefined };
    }
    const id = next;
    next = `c${Number(id.slice(1)) + 1}`;
    return { ...h.schema, id };
  });

  return {
    ok: true,
    candidates,
    restoredIds,
    build(selected, now = new Date()) {
      const added = candidates.filter((c) => selected.includes(c.id));
      const columns = [...base, ...added];
      const ordered: RawTable = {
        headers: columns.map((c) => c.name),
        rows: table.rows.map((r) => [
          ...match.indexes.map((i) => r[i] ?? null),
          ...added.map((c) => r[extraIdx[candidates.indexOf(c)]!] ?? null),
        ]),
      };
      const { rows, rejected } = normalizeRows(ordered, columns);
      return {
        meta: {
          ...meta,
          fileName: wb.fileName,
          sheetName,
          rowCount: rows.length,
          columns: [...computeStats(rows, columns), ...computedColumns(meta)],
          updatedAt: now.toISOString(),
          schemaUpdatedAt: now.toISOString(),
          removedColumns: (meta.removedColumns ?? []).filter((r) => !added.some((c) => c.id === r.id)),
        },
        rows,
        rejected: columns.map((c, i) => ({ column: c.name, count: rejected[i] ?? 0 })).filter((r) => r.count > 0),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Clonage
// ---------------------------------------------------------------------------

/** Copie indépendante d'un jeu (schéma, colonnes calculées et lignes), sans lien avec un dossier surveillé. */
export function cloneMeta(meta: DatasetMeta, id: string, now = new Date()): DatasetMeta {
  const { watchedFile: _watched, updatedAt: _updated, schemaUpdatedAt: _schema, removedColumns: _removed, ...rest } = meta;
  return { ...rest, id, name: `${meta.name} (copie)`, createdAt: now.toISOString() };
}
