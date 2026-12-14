/**
 * Cohérence des widgets et des filtres avec le schéma d'un jeu de données.
 *
 * Quand le schéma change (colonne supprimée, type modifié…), un widget ou un filtre peut ne plus correspondre.
 * Ces fonctions le détectent à partir du schéma seul : un widget « obsolète » n'est plus calculé et l'indique, et un
 * filtre de dashboard qui ne correspond plus est ignoré dans les calculs et signalé, en attendant d'être corrigé.
 */
import type { ColumnSchema, DashboardSpec, DatasetMeta, Filter, Measure, WidgetSpec } from '../../../shared/types';

type Meta = Pick<DatasetMeta, 'columns'>;

const ORDERED_OPS: Filter['op'][] = ['gt', 'gte', 'lt', 'lte', 'between'];

const isNumeric = (c: ColumnSchema) => c.type === 'number' || c.type === 'integer';

/** Une valeur de filtre est-elle utilisable pour une colonne de ce type ? */
function valueFits(v: Filter['value'], col: ColumnSchema): boolean {
  if (v === null || v === undefined) return true;
  switch (col.type) {
    case 'number':
    case 'integer':
      return typeof v === 'number' ? Number.isFinite(v) : String(v).trim() !== '' && Number.isFinite(Number(v));
    case 'date':
      return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    case 'boolean':
      return typeof v === 'boolean' || /^(true|false)$/i.test(String(v));
    default:
      return true;
  }
}

/** Problème d'un filtre avec le schéma actuel, ou null s'il est valide. */
export function filterIssue(f: Filter, meta: Meta): string | null {
  const col = meta.columns.find((c) => c.id === f.columnId);
  if (!col) return 'sa colonne n’existe plus';
  if (ORDERED_OPS.includes(f.op) && col.type !== 'date' && !isNumeric(col)) {
    return `« ${col.name} » n’est plus un nombre ni une date`;
  }
  if (f.op === 'contains') return null; // compare le texte de la valeur, quel que soit le type
  const values = f.op === 'in' || f.op === 'notIn' || f.op === 'between' ? (f.values ?? []) : [f.value];
  if (!values.every((v) => valueFits(v, col))) return `ses valeurs ne correspondent plus au type de « ${col.name} »`;
  return null;
}

/** Filtres complets et cohérents avec le schéma : ceux qui servent aux calculs. */
export function usableFilters(filters: Filter[], meta: Meta, isComplete: (f: Filter) => boolean): Filter[] {
  return filters.filter((f) => isComplete(f) && !filterIssue(f, meta));
}

function measureIssue(m: Measure, meta: Meta): string | null {
  if (m.fn === 'count') return null;
  const col = meta.columns.find((c) => c.id === m.columnId);
  if (!col) return 'une mesure porte sur une colonne qui n’existe plus';
  if ((m.fn === 'sum' || m.fn === 'avg') && !isNumeric(col)) return `« ${col.name} » n’est plus numérique (somme ou moyenne)`;
  if ((m.fn === 'min' || m.fn === 'max') && !isNumeric(col) && col.type !== 'date') {
    return `« ${col.name} » n’est plus un nombre ni une date (minimum ou maximum)`;
  }
  return null;
}

/** Ids de colonnes cités dans un SQL (hors chaînes et commentaires). */
export function sqlColumnIds(sql: string): string[] {
  const bare = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
  return [...new Set([...bare.matchAll(/"(c\d+)"/g)].map((m) => m[1]!))];
}

/** Raisons pour lesquelles un widget ne correspond plus au schéma (vide s'il est valide). */
export function widgetIssues(w: WidgetSpec, meta: Meta): string[] {
  const has = (id: string) => meta.columns.some((c) => c.id === id);
  if (w.sql) {
    const missing = sqlColumnIds(w.sql).filter((id) => !has(id));
    return missing.length ? ['sa requête utilise une colonne qui n’existe plus'] : [];
  }
  const q = w.query;
  const issues = new Set<string>();
  for (const f of q.filters) {
    const issue = filterIssue(f, meta);
    if (issue) issues.add(`un filtre du widget : ${issue}`);
  }
  q.groupBy.forEach((g, i) => {
    const col = meta.columns.find((c) => c.id === g.columnId);
    if (!col) issues.add('un regroupement porte sur une colonne qui n’existe plus');
    else if (g.timeGrain && g.timeGrain !== 'day' && col.type !== 'date') issues.add(`« ${col.name} » n’est plus une date`);
    else if (w.kind === 'timeline' && i === 0 && col.type !== 'date') issues.add(`l’axe du temps « ${col.name} » n’est plus une date`);
  });
  for (const m of q.measures) {
    const issue = measureIssue(m, meta);
    if (issue) issues.add(issue);
  }
  if (q.columns?.some((id) => !has(id))) issues.add('une colonne affichée n’existe plus');
  return [...issues];
}

export interface SchemaImpact {
  dashboardId: string;
  dashboardName: string;
  kind: 'widget' | 'filter' | 'review';
  label: string;
  reasons: string[];
}

/**
 * Ce qu'un nouveau schéma rendrait obsolète dans les dashboards du jeu : widgets et filtres qui étaient valides et ne le
 * seraient plus. Les widgets du chatbot (SQL) qui utilisent une colonne dont le type change sont signalés « à vérifier » :
 * leur requête ne peut pas être analysée plus finement.
 */
export function schemaImpacts(before: DatasetMeta, after: Meta, dashboards: DashboardSpec[]): SchemaImpact[] {
  const out: SchemaImpact[] = [];
  const retyped = new Set(
    after.columns.filter((c) => before.columns.find((b) => b.id === c.id && b.type !== c.type)).map((c) => c.id),
  );
  for (const d of dashboards.filter((x) => x.datasetId === before.id)) {
    for (const w of d.widgets) {
      const now = widgetIssues(w, after);
      if (now.length && !widgetIssues(w, before).length) {
        out.push({ dashboardId: d.id, dashboardName: d.name, kind: 'widget', label: w.title, reasons: now });
      } else if (!now.length && w.sql && sqlColumnIds(w.sql).some((id) => retyped.has(id))) {
        out.push({
          dashboardId: d.id,
          dashboardName: d.name,
          kind: 'review',
          label: w.title,
          reasons: ['sa requête utilise une colonne dont le type change'],
        });
      }
    }
    for (const f of d.globalFilters) {
      const issue = filterIssue(f, after);
      if (issue && !filterIssue(f, before)) {
        const name = before.columns.find((c) => c.id === f.columnId)?.name ?? f.columnId;
        out.push({ dashboardId: d.id, dashboardName: d.name, kind: 'filter', label: `filtre sur « ${name} »`, reasons: [issue] });
      }
    }
  }
  return out;
}

/** Nombre de widgets obsolètes et de filtres ignorés d'un dashboard, pour le bandeau d'avertissement. */
export function dashboardIssues(d: DashboardSpec, meta: Meta): { widgets: number; filters: number } {
  return {
    widgets: d.widgets.filter((w) => widgetIssues(w, meta).length).length,
    filters: d.globalFilters.filter((f) => filterIssue(f, meta)).length,
  };
}
