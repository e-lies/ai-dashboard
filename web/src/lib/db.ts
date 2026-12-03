/**
 * Moteur de requêtes : DuckDB-WASM, qui tourne dans son propre Web Worker.
 * Les données ne transitent jamais par le state React : seuls les résultats
 * (déjà agrégés) en ressortent.
 */
import * as duckdb from '@duckdb/duckdb-wasm';
import { DataType, type Table } from 'apache-arrow';
import eh_worker from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import mvp_worker from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url';
import duckdb_wasm_eh from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url';
import duckdb_wasm from '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url';
import type { CellValue, ColumnSchema, ColumnType, ComputedColumn, DatasetMeta, Filter, QueryResult, QuerySpec } from '../../../shared/types';
import { baseColumns, computedColumns, computedValueSql, referencedColumns, SQL_TYPES, validateExpression } from './computed';
import { runSandboxed } from './sandbox';
import { compileQuery, dashboardViewSql, ident, MAX_RESULT_ROWS, tableName, validateReadOnlySql } from './sql';

const BUNDLES: duckdb.DuckDBBundles = {
  mvp: { mainModule: duckdb_wasm, mainWorker: mvp_worker },
  eh: { mainModule: duckdb_wasm_eh, mainWorker: eh_worker },
};

let dbPromise: Promise<duckdb.AsyncDuckDB> | null = null;
const loaded = new Set<string>();

function getDb(): Promise<duckdb.AsyncDuckDB> {
  dbPromise ??= (async () => {
    const bundle = await duckdb.selectBundle(BUNDLES);
    const worker = new Worker(bundle.mainWorker!);
    const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
    return db;
  })();
  return dbPromise;
}

/** Erreurs de calcul des colonnes calculées au dernier chargement, par jeu de données puis par colonne. */
const computeErrors = new Map<string, Map<string, string>>();

/** Colonnes calculées dont le calcul a échoué au dernier chargement (elles sont alors vides). */
export function computedErrors(datasetId: string): Map<string, string> {
  return computeErrors.get(datasetId) ?? new Map();
}

/**
 * Charge (ou recharge) un jeu de données normalisé dans une table DuckDB. Les lignes stockées ne contiennent que les
 * colonnes du fichier ; les colonnes calculées sont ensuite ajoutées dans leur ordre de création (chacune peut utiliser
 * les précédentes). Un calcul qui échoue donne une colonne vide, signalée par `computedErrors`, sans bloquer le chargement.
 */
export async function loadDataset(meta: DatasetMeta, rows: CellValue[][]): Promise<void> {
  const db = await getDb();
  const conn = await db.connect();
  const fileName = `${meta.id}.json`;
  const base = baseColumns(meta);
  try {
    const objects = rows.map((r) => Object.fromEntries(base.map((c, i) => [c.id, r[i] ?? null])));
    await db.registerFileText(fileName, JSON.stringify(objects));
    const columns = base.map((c) => `'${c.id}': '${SQL_TYPES[c.type]}'`).join(', ');
    await conn.query(
      `CREATE OR REPLACE TABLE ${ident(tableName(meta.id))} AS ` +
        `SELECT * FROM read_json('${fileName}', format = 'array', columns = {${columns}})`,
    );
  } finally {
    await conn.close();
    // Le fichier virtuel est retiré : les requêtes du chatbot ne peuvent plus le lire directement.
    await db.dropFile(fileName);
  }
  const errors = new Map<string, string>();
  for (const col of computedColumns(meta)) {
    try {
      await addComputedColumn(meta, col);
    } catch (e) {
      errors.set(col.id, (e as Error).message);
      await runSql(
        `CREATE OR REPLACE TABLE ${ident(tableName(meta.id))} AS ` +
          `SELECT *, CAST(NULL AS ${SQL_TYPES[col.type]}) AS ${ident(col.id)} FROM ${ident(tableName(meta.id))} ORDER BY rowid`,
      );
    }
  }
  computeErrors.set(meta.id, errors);
  loaded.add(meta.id);
}

/** Lignes du jeu réduites aux colonnes utilisées par une fonction JavaScript, dans l'ordre de la table. */
async function rowsFor(meta: DatasetMeta, refs: ColumnSchema[], limit?: number) {
  const cols = refs.map((c) => ident(c.id));
  const rows = await runSql(
    `SELECT rowid AS __r${cols.length ? `, ${cols.join(', ')}` : ''} FROM ${ident(tableName(meta.id))} ORDER BY rowid` +
      (limit ? ` LIMIT ${limit}` : ''),
  );
  return {
    ids: rows.map((r) => Number(r.__r)),
    inputs: rows.map((r) => Object.fromEntries(refs.map((c) => [c.id, r[c.id] ?? null]))),
  };
}

/** Ajoute une colonne calculée à la table chargée (les colonnes qu'elle utilise doivent déjà y être). */
async function addComputedColumn(meta: DatasetMeta, col: ColumnSchema): Promise<void> {
  const table = ident(tableName(meta.id));
  const { kind, expression } = col.computed!;
  if (kind === 'sql') {
    const expr = validateExpression(expression, tableName(meta.id));
    // ORDER BY rowid : l'ordre des lignes est conservé, même si l'expression utilise une fonction de fenêtre.
    await runSql(
      `CREATE OR REPLACE TABLE ${table} AS SELECT *, ${computedValueSql(expr, col.type)} AS ${ident(col.id)} ` +
        `FROM ${table} ORDER BY rowid`,
    );
    return;
  }
  const { ids, inputs } = await rowsFor(meta, referencedColumns('js', expression, meta));
  const result = await runSandboxed(expression, inputs);
  if (inputs.length && result.errorCount === inputs.length) {
    throw new Error(`La fonction échoue sur toutes les lignes : ${result.firstError ?? 'erreur inconnue'}`);
  }
  const db = await getDb();
  const fileName = `${meta.id}.${col.id}.json`;
  await db.registerFileText(
    fileName,
    JSON.stringify(ids.map((r, i) => ({ r, v: result.values[i] === null ? null : String(result.values[i]) }))),
  );
  try {
    await runSql(
      `CREATE OR REPLACE TABLE ${table} AS SELECT t.*, TRY_CAST(j.v AS ${SQL_TYPES[col.type]}) AS ${ident(col.id)} ` +
        `FROM ${table} t LEFT JOIN read_json('${fileName}', format = 'array', columns = {'r': 'BIGINT', 'v': 'VARCHAR'}) j ` +
        `ON j.r = t.rowid ORDER BY t.rowid`,
    );
  } finally {
    await db.dropFile(fileName);
  }
}

export interface ComputedPreview {
  /** Colonnes utilisées par le calcul, puis la nouvelle colonne (clé `__value`). */
  columns: { key: string; label: string }[];
  rows: Record<string, CellValue>[];
  /** Lignes examinées pour les comptes ci-dessous (toutes en SQL ; les premières en JavaScript). */
  checked: number;
  total: number;
  /** Lignes où la nouvelle colonne est vide. */
  empty: number;
  /** Lignes où le calcul donne une valeur qui n'est pas du type demandé (elle sera vide). */
  unconverted: number;
  /** JavaScript : lignes où la fonction a levé une erreur, et la première erreur. */
  failed: number;
  firstError: string | null;
}

const PREVIEW_ROWS = 8;
const JS_CHECK_ROWS = 2000;

function matchesType(v: CellValue, type: ColumnType): boolean {
  if (v === null) return true;
  switch (type) {
    case 'number':
      return typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
    case 'integer':
      return (typeof v === 'number' || typeof v === 'string') && Number.isFinite(Number(v)) && String(v).trim() !== '';
    case 'boolean':
      return typeof v === 'boolean' || /^(true|false)$/i.test(String(v));
    case 'date':
      return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
    default:
      return true;
  }
}

/**
 * Aperçu d'un calcul proposé, sur les données chargées : quelques lignes avec les colonnes utilisées, et le nombre de
 * valeurs vides ou non convertibles. Rien n'est modifié. Lève une erreur si l'expression est invalide.
 */
export async function previewComputed(
  meta: DatasetMeta,
  computed: Pick<ComputedColumn, 'kind' | 'expression'>,
  target: { name: string; type: ColumnType },
): Promise<ComputedPreview> {
  const refs = referencedColumns(computed.kind, computed.expression, meta);
  const columns = [...refs.map((c) => ({ key: c.id, label: c.name })), { key: '__value', label: target.name || 'Nouvelle colonne' }];
  const table = ident(tableName(meta.id));

  if (computed.kind === 'sql') {
    const expr = validateExpression(computed.expression, tableName(meta.id));
    const value = computedValueSql(expr, target.type);
    const cols = refs.map((c) => ident(c.id));
    const rows = await runSql(
      `SELECT ${[...cols, `${value} AS "__value"`].join(', ')} FROM ${table} ORDER BY rowid LIMIT ${PREVIEW_ROWS}`,
    );
    const [stats] = await runSql(
      `SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE v IS NULL) AS empty, COUNT(*) FILTER (WHERE v IS NULL AND raw IS NOT NULL) AS bad ` +
        `FROM (SELECT (${expr}) AS raw, ${value} AS v FROM ${table})`,
    );
    const n = Number(stats?.n ?? 0);
    return { columns, rows, checked: n, total: n, empty: Number(stats?.empty ?? 0), unconverted: Number(stats?.bad ?? 0), failed: 0, firstError: null };
  }

  const { inputs } = await rowsFor(meta, refs, JS_CHECK_ROWS);
  const result = await runSandboxed(computed.expression, inputs);
  const [count] = await runSql(`SELECT COUNT(*) AS n FROM ${table}`);
  const rows = inputs.slice(0, PREVIEW_ROWS).map((r, i) => ({ ...r, __value: result.values[i] ?? null }));
  return {
    columns,
    rows,
    checked: inputs.length,
    total: Number(count?.n ?? 0),
    empty: result.values.filter((v) => v === null).length,
    unconverted: result.values.filter((v) => !matchesType(v, target.type)).length,
    failed: result.errorCount,
    firstError: result.firstError,
  };
}

/** Dernier SQL de création appliqué par vue, pour ne recréer la vue que si les filtres changent. */
const views = new Map<string, Promise<void>>();

/**
 * Crée ou met à jour la vue filtrée d'un dashboard (`dash_<id>`). Le chat du dashboard et
 * les widgets épinglés depuis le chat l'interrogent : ils suivent ainsi les filtres du dashboard.
 * Le jeu de données doit déjà être chargé.
 */
export function ensureDashboardView(dashboardId: string, meta: DatasetMeta, filters: Filter[]): Promise<void> {
  const sql = dashboardViewSql(dashboardId, meta, filters);
  const key = `${dashboardId}\u0000${sql}`;
  let p = views.get(key);
  if (!p) {
    p = runSql(sql).then(() => undefined);
    p.catch(() => views.delete(key));
    // Une seule entrée par dashboard : l'ancienne définition n'est plus valide.
    for (const k of views.keys()) if (k.startsWith(`${dashboardId}\u0000`)) views.delete(k);
    views.set(key, p);
  }
  return p;
}

/** Oublie les vues de dashboard déjà créées : elles seront recréées à la prochaine requête (ex. après un remplacement des lignes). */
export function forgetDashboardViews(): void {
  views.clear();
}

export function isLoaded(datasetId: string): boolean {
  return loaded.has(datasetId);
}

export async function dropDataset(datasetId: string): Promise<void> {
  const db = await getDb();
  const conn = await db.connect();
  try {
    await conn.query(`DROP TABLE IF EXISTS ${ident(tableName(datasetId))}`);
    loaded.delete(datasetId);
  } finally {
    await conn.close();
  }
}

/** Convertit les types Arrow (BigInt, dates en ms, décimaux) en valeurs JSON simples. */
function arrowToRows(table: Table): Record<string, CellValue>[] {
  const fields = table.schema.fields;
  return table.toArray().map((row) => {
    const obj: Record<string, CellValue> = {};
    const json = row.toJSON() as Record<string, unknown>;
    for (const f of fields) {
      const v = json[f.name];
      if (v === null || v === undefined) obj[f.name] = null;
      else if (DataType.isDate(f.type) || DataType.isTimestamp(f.type)) {
        obj[f.name] = new Date(Number(v)).toISOString().slice(0, 10);
      } else if (DataType.isDecimal(f.type)) {
        obj[f.name] = Number(String(v)) / 10 ** f.type.scale;
      } else if (typeof v === 'bigint') obj[f.name] = Number(v);
      else if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') obj[f.name] = v;
      else obj[f.name] = String(v);
    }
    return obj;
  });
}

export async function runSql(sql: string): Promise<Record<string, CellValue>[]> {
  const db = await getDb();
  const conn = await db.connect();
  try {
    return arrowToRows(await conn.query(sql));
  } finally {
    await conn.close();
  }
}

export async function runSpec(spec: QuerySpec, meta: DatasetMeta, globalFilters: Filter[] = []): Promise<QueryResult> {
  const compiled = compileQuery(spec, meta, globalFilters);
  const rows = await runSql(compiled.sql);
  let truncated = false;
  for (const check of compiled.groupCountSql) {
    const [res] = await runSql(check.sql);
    if (Number(res?.n ?? 0) > check.limit) truncated = true;
  }
  return { columns: compiled.columns, rows, truncated, sql: compiled.sql };
}

/** Exécute une requête générée par le chatbot, après validation. */
export async function runUntrustedSql(sql: string): Promise<QueryResult> {
  const safe = validateReadOnlySql(sql);
  const wrapped = `SELECT * FROM (${safe}) AS q LIMIT ${MAX_RESULT_ROWS + 1}`;
  const rows = await runSql(wrapped);
  const truncated = rows.length > MAX_RESULT_ROWS;
  const kept = rows.slice(0, MAX_RESULT_ROWS);
  const keys = kept[0] ? Object.keys(kept[0]) : [];
  return { columns: keys.map((k) => ({ key: k, label: k })), rows: kept, truncated, sql: safe };
}
