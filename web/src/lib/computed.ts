/**
 * Colonnes calculées : ajoutées à un jeu de données à partir d'une demande de l'utilisateur.
 *
 * L'IA infonuagique propose le calcul à partir du schéma seulement (jamais de valeurs) ; l'utilisateur voit un aperçu
 * sur quelques lignes, puis valide. Les valeurs ne sont pas stockées : la colonne est recalculée à chaque chargement
 * des données (et donc après chaque mise à jour du fichier), dans l'ordre de création.
 */
import type { ColumnRole, ColumnSchema, ColumnType, ComputedColumn, DashboardSpec, DatasetMeta } from '../../../shared/types';
import { ident, validateReadOnlySql } from './sql';

export const SQL_TYPES: Record<ColumnType, string> = {
  string: 'VARCHAR',
  number: 'DOUBLE',
  integer: 'BIGINT',
  boolean: 'BOOLEAN',
  date: 'DATE',
};

/** Colonnes lues dans le fichier (les lignes stockées n'ont que celles-ci, dans cet ordre). */
export const baseColumns = (meta: Pick<DatasetMeta, 'columns'>) => meta.columns.filter((c) => !c.computed);
export const computedColumns = (meta: Pick<DatasetMeta, 'columns'>) => meta.columns.filter((c) => c.computed);

/**
 * Prochain id libre (c0, c1…). Les ids des colonnes supprimées ne sont jamais réutilisés : un widget devenu obsolète
 * ne doit pas se mettre à pointer vers une autre colonne.
 */
export function nextColumnId(meta: Pick<DatasetMeta, 'columns'> & Partial<Pick<DatasetMeta, 'removedColumns'>>): string {
  const ids = [...meta.columns, ...(meta.removedColumns ?? [])].map((c) => c.id);
  const max = ids.reduce((m, id) => Math.max(m, Number(/^c(\d+)$/.exec(id)?.[1] ?? -1)), -1);
  return `c${max + 1}`;
}

/** Retire les chaînes et commentaires, pour analyser l'expression sans faux positifs. */
function stripLiterals(code: string): string {
  return code
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

/** Colonnes du jeu citées par l'expression ("c3" en SQL, row.c3 ou row["c3"] en JavaScript), dans l'ordre du schéma. */
export function referencedColumns(kind: ComputedColumn['kind'], expression: string, meta: Pick<DatasetMeta, 'columns'>): ColumnSchema[] {
  const ids = new Set<string>();
  const re = kind === 'sql' ? /"(c\d+)"|\b(c\d+)\b/g : /row\s*(?:\.\s*(c\d+)\b|\[\s*['"`](c\d+)['"`]\s*\])/g;
  for (const m of expression.matchAll(re)) ids.add((m[1] ?? m[2])!);
  return meta.columns.filter((c) => ids.has(c.id));
}

/**
 * Vérifie qu'une expression SQL générée est bien une expression : lecture seule, sans sous-requête ni instruction
 * supplémentaire. Lève une erreur en français sinon.
 */
export function validateExpression(expression: string, table: string): string {
  const expr = expression.trim().replace(/;\s*$/, '');
  if (!expr) throw new Error('Expression vide.');
  const bare = stripLiterals(expr);
  if (bare.includes(';')) throw new Error('Une seule expression est permise.');
  if (/\bselect\b/i.test(bare)) throw new Error('Les sous-requêtes ne sont pas permises dans une colonne calculée.');
  // Même liste d'interdits que pour le chatbot (fichiers, réseau, instructions d'écriture…).
  validateReadOnlySql(`SELECT (${expr}) FROM ${ident(table)}`);
  return expr;
}

/** SELECT qui calcule la colonne pour chaque ligne, converti au type demandé (une valeur non convertible devient vide). */
export function computedValueSql(expression: string, type: ColumnType): string {
  return `TRY_CAST((${expression}) AS ${SQL_TYPES[type]})`;
}

/** Rôle par défaut d'une nouvelle colonne, modifiable ensuite dans le schéma. */
export function defaultRole(type: ColumnType): ColumnRole {
  if (type === 'number' || type === 'integer') return 'measure';
  if (type === 'date') return 'temporal';
  return 'dimension';
}

/** Nouvelle colonne calculée ; sensible si elle dérive d'une colonne sensible. */
export function makeComputedColumn(
  meta: Pick<DatasetMeta, 'columns'>,
  input: { name: string; type: ColumnType; description: string; computed: ComputedColumn },
): ColumnSchema {
  const refs = referencedColumns(input.computed.kind, input.computed.expression, meta);
  return {
    id: nextColumnId(meta),
    name: input.name.trim(),
    type: input.type,
    role: defaultRole(input.type),
    description: input.description.replace(/\s+/g, ' ').trim().slice(0, 500) || null,
    sensitive: refs.some((c) => c.sensitive),
    source: 'user',
    computed: input.computed,
  };
}

/** Le nom est obligatoire et ne doit pas déjà exister (à la casse et aux espaces près). */
export function nameProblem(name: string, meta: Pick<DatasetMeta, 'columns'>): string | null {
  const clean = name.trim();
  if (!clean) return 'Donnez un nom à la colonne.';
  if (clean.length > 100) return 'Le nom est trop long (100 caractères au plus).';
  if (meta.columns.some((c) => c.name.trim().toLowerCase() === clean.toLowerCase())) {
    return `Une colonne « ${clean} » existe déjà.`;
  }
  return null;
}

/**
 * Ce qui utilise une colonne : autres colonnes calculées, widgets, filtres et SQL des dashboards du jeu.
 * Une colonne utilisée ne peut pas être supprimée.
 */
export function columnUsages(columnId: string, meta: DatasetMeta, dashboards: DashboardSpec[]): string[] {
  const out: string[] = [];
  for (const c of computedColumns(meta)) {
    if (c.id !== columnId && referencedColumns(c.computed!.kind, c.computed!.expression, meta).some((r) => r.id === columnId)) {
      out.push(`la colonne calculée « ${c.name} »`);
    }
  }
  const sqlRef = new RegExp(`"${columnId}"|\\b${columnId}\\b`);
  for (const d of dashboards.filter((x) => x.datasetId === meta.id)) {
    if (d.globalFilters.some((f) => f.columnId === columnId)) out.push(`les filtres du dashboard « ${d.name} »`);
    for (const w of d.widgets) {
      const q = w.query;
      const used = w.sql
        ? sqlRef.test(stripLiterals(w.sql))
        : q.filters.some((f) => f.columnId === columnId) ||
          q.groupBy.some((g) => g.columnId === columnId) ||
          q.measures.some((m) => m.columnId === columnId) ||
          !!q.columns?.includes(columnId);
      if (used) out.push(`le widget « ${w.title} » (${d.name})`);
    }
  }
  return out;
}
