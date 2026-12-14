import { describe, expect, it } from 'vitest';
import { ChatPlanRequest } from '../../../shared/contracts';
import type { CellValue, ColumnSchema, DashboardSpec, DatasetMeta, WidgetSpec } from '../../../shared/types';
import type { RawWorkbook } from './ingest';
import { matchColumns } from './refresh';
import { applySchemaChange, canRestoreValues, cloneMeta, editProblems, editsOf, planAddColumns, restoreColumn } from './schemaChange';
import { compileQuery, dashboardViewSql } from './sql';
import { dashboardIssues, filterIssue, schemaImpacts, widgetIssues } from './validity';

const col = (id: string, name: string, type: ColumnSchema['type'], extra: Partial<ColumnSchema> = {}): ColumnSchema => ({
  id,
  name,
  type,
  role: type === 'number' ? 'measure' : 'dimension',
  sensitive: false,
  source: 'heuristic',
  ...extra,
});

const meta: DatasetMeta = {
  id: 'ds',
  name: 'Ventes',
  fileName: 'v.csv',
  rowCount: 3,
  createdAt: '2026-01-01T00:00:00Z',
  description: 'Ventes fictives',
  watchedFile: { folderId: 'F', path: 'v.csv', lastModified: 1, size: 1 },
  columns: [
    col('c0', 'Région', 'string'),
    col('c1', 'Montant', 'number'),
    col('c2', 'Année', 'string'),
    col('c3', 'Montant HT', 'number', {
      computed: { kind: 'sql', expression: 'ROUND("c1" / 1.14975, 2)', prompt: '', createdAt: '' },
    }),
  ],
};
const rows: CellValue[][] = [
  ['Est', 10, '2025'],
  ['Ouest', 20, 'n/d'],
  [null, 5, '2026'],
];

const q = (p: Partial<WidgetSpec['query']>): WidgetSpec['query'] => ({ datasetId: 'ds', filters: [], groupBy: [], measures: [], ...p });
const dash: DashboardSpec = {
  id: 'd1',
  name: 'Suivi',
  datasetId: 'ds',
  createdAt: '',
  updatedAt: '',
  globalFilters: [{ columnId: 'c0', op: 'in', values: ['Est'] }, { columnId: 'c2', op: 'eq', value: '2025' }],
  widgets: [
    { id: 'w1', title: 'Par région', kind: 'bar', query: q({ groupBy: [{ columnId: 'c0' }], measures: [{ id: 'm0', fn: 'sum', columnId: 'c1' }] }) },
    { id: 'w2', title: 'Total HT', kind: 'kpi', query: q({ measures: [{ id: 'm0', fn: 'sum', columnId: 'c3' }] }) },
    { id: 'w3', title: 'Épinglé', kind: 'table', sql: 'SELECT "c0", SUM("c1") FROM t GROUP BY 1', query: q({}) },
    { id: 'w4', title: 'Par année', kind: 'table', sql: 'SELECT "c2", COUNT(*) FROM t GROUP BY 1', query: q({}) },
  ],
};

describe('modification du schéma', () => {
  it('renomme sans toucher aux ids, et retient l’en-tête d’origine pour les prochains fichiers', () => {
    const edits = editsOf(meta).map((e) => (e.id === 'c0' ? { ...e, name: 'Territoire' } : e));
    const change = applySchemaChange(meta, rows, edits);
    expect(change.meta.columns[0]).toMatchObject({ id: 'c0', name: 'Territoire', sourceName: 'Région', source: 'user' });
    // Renommage seul : les lignes ne sont pas recopiées et les statistiques sont gardées.
    expect(change.rows).toBe(rows);
    const withStats: DatasetMeta = { ...meta, columns: meta.columns.map((c) => ({ ...c, stats: { count: 3, nullCount: 0, distinctCount: 3, topValues: [] } })) };
    expect(applySchemaChange(withStats, rows, edits).meta.columns[1]?.stats?.count).toBe(3);
    expect(schemaImpacts(meta, change.meta, [dash])).toEqual([]);
    // Un fichier qui a gardé l'ancien en-tête, ou qui adopte le nouveau, est reconnu.
    expect(matchColumns(['Région', 'Montant', 'Année'], change.meta.columns.slice(0, 3)).missing).toEqual([]);
    expect(matchColumns(['Territoire', 'Montant', 'Année'], change.meta.columns.slice(0, 3)).missing).toEqual([]);
  });

  it('modifie le rôle, la description et le format de date sans toucher aux lignes', () => {
    const dated: DatasetMeta = { ...meta, columns: [...meta.columns.slice(0, 3), col('c5', 'Date', 'date', { datePattern: 'DD/MM/YYYY' }), meta.columns[3]!] };
    const edits = editsOf(dated).map((e) =>
      e.id === 'c2'
        ? { ...e, role: 'temporal' as const, description: '  Année   fiscale ' }
        : e.id === 'c5'
          ? { ...e, datePattern: 'YYYY-MM-DD' }
          : e.id === 'c3'
            ? { ...e, description: 'Montant hors taxes' }
            : e,
    );
    const change = applySchemaChange(dated, rows, edits);
    expect(change.rows).toBe(rows);
    expect(change.meta.columns.find((c) => c.id === 'c2')).toMatchObject({ role: 'temporal', description: 'Année fiscale', type: 'string' });
    expect(change.meta.columns.find((c) => c.id === 'c5')?.datePattern).toBe('YYYY-MM-DD');
    expect(change.meta.columns.find((c) => c.id === 'c3')).toMatchObject({ description: 'Montant hors taxes', computed: { kind: 'sql' } });
    // Sans changement, la colonne est gardée telle quelle.
    expect(change.meta.columns.find((c) => c.id === 'c0')).toBe(dated.columns[0]);
  });

  it('convertit les valeurs quand le type change et compte celles qui deviennent vides', () => {
    const edits = editsOf(meta).map((e) => (e.id === 'c2' ? { ...e, type: 'integer' as const } : e));
    const change = applySchemaChange(meta, rows, edits);
    expect(change.rows.map((r) => r[2])).toEqual([2025, null, 2026]);
    expect(change.rejected).toEqual([{ column: 'Année', count: 1 }]);
    expect(change.meta.columns[2]?.stats?.min).toBe(2025);
    // Le filtre « Année = 2025 » reste valable (2025 est un nombre) ; le widget SQL qui l'utilise est à vérifier.
    const impacts = schemaImpacts(meta, change.meta, [dash]);
    expect(impacts.map((i) => [i.kind, i.label])).toEqual([['review', 'Par année']]);
  });

  it('supprime une colonne et signale ce qui devient obsolète, sans rien supprimer des dashboards', () => {
    const edits = editsOf(meta).map((e) => (e.id === 'c1' ? { ...e, removed: true } : e));
    const change = applySchemaChange(meta, rows, edits);
    expect(change.rows).toEqual([['Est', '2025'], ['Ouest', 'n/d'], [null, '2026']]);
    expect(change.meta.columns.map((c) => c.id)).toEqual(['c0', 'c2', 'c3']);
    expect(change.brokenComputed.map((c) => c.name)).toEqual(['Montant HT']);
    const impacts = schemaImpacts(meta, change.meta, [dash]);
    expect(impacts.map((i) => [i.kind, i.label])).toEqual([
      ['widget', 'Par région'],
      ['widget', 'Épinglé'],
    ]);
    expect(widgetIssues(dash.widgets[0]!, change.meta)).toEqual(['une mesure porte sur une colonne qui n’existe plus']);
  });

  it('refuse des noms vides ou en double, et un schéma sans colonne du fichier', () => {
    expect(editProblems(meta, editsOf(meta).map((e) => (e.id === 'c2' ? { ...e, name: 'montant' } : e)))).toEqual([
      'Deux colonnes s’appelleraient « montant ».',
    ]);
    // Un doublon déjà présent à l'import (casse différente) ne bloque pas les autres modifications.
    const imported: DatasetMeta = { ...meta, columns: [...meta.columns, col('c9', 'montant', 'number')] };
    expect(editProblems(imported, editsOf(imported).map((e) => (e.id === 'c0' ? { ...e, name: 'Territoire' } : e)))).toEqual([]);
    expect(editProblems(meta, editsOf(meta).map((e) => (e.id === 'c0' ? { ...e, name: ' ' } : e)))).toEqual(['Chaque colonne doit avoir un nom.']);
    expect(editProblems(meta, editsOf(meta).map((e) => ({ ...e, removed: !meta.columns.find((c) => c.id === e.id)?.computed })))).toContain(
      'Le jeu doit garder au moins une colonne du fichier.',
    );
  });
});

describe('widgets et filtres qui ne correspondent plus', () => {
  const after: DatasetMeta = { ...meta, columns: meta.columns.filter((c) => c.id !== 'c0').map((c) => (c.id === 'c2' ? { ...c, type: 'date' } : c)) };

  it('détecte un filtre sur une colonne supprimée ou dont les valeurs ne conviennent plus au type', () => {
    expect(filterIssue({ columnId: 'c0', op: 'eq', value: 'Est' }, after)).toBe('sa colonne n’existe plus');
    expect(filterIssue({ columnId: 'c2', op: 'eq', value: '2025' }, after)).toContain('ne correspondent plus');
    expect(filterIssue({ columnId: 'c2', op: 'eq', value: '2025-01-01' }, after)).toBeNull();
    expect(filterIssue({ columnId: 'c0', op: 'gt', value: 'A' }, meta)).toContain('n’est plus un nombre ni une date');
    expect(dashboardIssues(dash, after)).toEqual({ widgets: 2, filters: 2 });
  });

  it('ignore ces filtres dans les calculs, au lieu de faire échouer le dashboard', () => {
    expect(dashboardViewSql('d1', after, dash.globalFilters)).not.toContain('WHERE');
    const sql = compileQuery(q({ measures: [{ id: 'm0', fn: 'count' }] }), after, dash.globalFilters).sql;
    expect(sql).not.toContain('"c0"');
    expect(sql).not.toContain('"c2"');
  });

  it('détecte une somme sur une colonne devenue texte', () => {
    const retyped: DatasetMeta = { ...meta, columns: meta.columns.map((c) => (c.id === 'c1' ? { ...c, type: 'string' } : c)) };
    expect(widgetIssues(dash.widgets[0]!, retyped)).toEqual(['« Montant » n’est plus numérique (somme ou moyenne)']);
  });
});

describe('ajout de colonnes depuis un fichier, et clonage', () => {
  const wb: RawWorkbook = {
    fileName: 'v2.xlsx',
    sheets: [
      {
        name: 'F',
        matrix: [
          ['Montant', 'Magasin', 'Région', 'Année', 'Quantité'],
          [12, 'Centre', 'Est', '2026', 3],
          [7, 'Nord', 'Ouest', '2026', 1],
        ] as never,
      },
    ],
  };

  it('propose les colonnes absentes du schéma, puis les ajoute avant les colonnes calculées', () => {
    const plan = planAddColumns(meta, wb);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.candidates.map((c) => [c.id, c.name, c.type])).toEqual([
      ['c4', 'Magasin', 'string'],
      ['c5', 'Quantité', 'integer'],
    ]);
    const built = plan.build(['c5']);
    expect(built.meta.columns.map((c) => c.id)).toEqual(['c0', 'c1', 'c2', 'c5', 'c3']);
    expect(built.rows).toEqual([['Est', 12, '2026', 3], ['Ouest', 7, '2026', 1]]);
    expect(built.meta.rowCount).toBe(2);
  });

  it('ne réutilise jamais l’id d’une colonne supprimée, sauf pour la restaurer depuis un fichier', () => {
    const edits = editsOf(meta).map((e) => (e.id === 'c2' ? { ...e, removed: true } : e));
    const change = applySchemaChange(meta, rows, edits, new Date('2026-12-14T00:00:00Z'));
    const withoutComputed = { ...change.meta, columns: change.meta.columns.filter((c) => !c.computed) };
    expect(withoutComputed.columns.map((c) => c.id)).toEqual(['c0', 'c1']);
    expect(change.meta.removedColumns).toEqual([
      {
        id: 'c2',
        name: 'Année',
        column: meta.columns[2],
        index: 2,
        removedAt: '2026-12-14T00:00:00.000Z',
        rowsStamp: '2026-01-01T00:00:00Z#3',
      },
    ]);
    expect(change.removedValues).toEqual([{ id: 'c2', values: ['2025', 'n/d', '2026'] }]);
    // Le fichier contient « Année » : elle reprend l'id c2 ; les autres colonnes reçoivent des ids neufs.
    const plan = planAddColumns(withoutComputed, wb);
    if (!plan.ok) throw new Error('plan refusé');
    expect(plan.candidates.map((c) => [c.id, c.name])).toEqual([
      ['c3', 'Magasin'],
      ['c2', 'Année'],
      ['c4', 'Quantité'],
    ]);
    expect(plan.restoredIds).toEqual(['c2']);
    expect(plan.build(['c2']).meta.removedColumns).toEqual([]);
  });

  it('restaure une colonne supprimée à sa place, avec ses valeurs, tant que les lignes n’ont pas changé', () => {
    const edits = editsOf(meta).map((e) => (e.id === 'c1' ? { ...e, removed: true } : e));
    const change = applySchemaChange(meta, rows, edits);
    const values = change.removedValues[0]!.values;
    expect(canRestoreValues(change.meta, change.meta.removedColumns![0]!)).toBe(true);

    const restored = restoreColumn(change.meta, change.rows, 'c1', values);
    expect(restored.meta.columns.map((c) => c.id)).toEqual(['c0', 'c1', 'c2', 'c3']);
    expect(restored.rows).toEqual(rows);
    expect(restored.meta.removedColumns).toEqual([]);
    expect(restored.meta.columns[1]?.stats?.count).toBe(3);
    // Les widgets qui l'utilisaient redeviennent valides.
    expect(widgetIssues(dash.widgets[0]!, restored.meta)).toEqual([]);

    // Lignes remplacées depuis (nouveau fichier) : restauration impossible, il faut recharger un fichier.
    const replaced = { ...change.meta, updatedAt: '2026-12-20T00:00:00Z' };
    expect(canRestoreValues(replaced, replaced.removedColumns![0]!)).toBe(false);
    expect(() => restoreColumn(replaced, change.rows, 'c1', values)).toThrow('remplacées');
    // Nom repris entre-temps par une autre colonne : refus explicite.
    const taken = { ...change.meta, columns: change.meta.columns.map((c) => (c.id === 'c2' ? { ...c, name: 'Montant' } : c)) };
    expect(() => restoreColumn(taken, change.rows, 'c1', values)).toThrow('existe déjà');
  });

  it('refuse un fichier auquel manque une colonne actuelle', () => {
    const plan = planAddColumns(meta, { fileName: 'x.csv', sheets: [{ name: 'F', matrix: [['Région', 'Quantité'], ['Est', 1]] as never }] });
    expect(plan).toEqual({ ok: false, missing: ['Montant', 'Année'] });
  });

  it('clone un jeu sans son lien vers un dossier surveillé', () => {
    const copy = cloneMeta(meta, 'new', new Date('2026-12-13T00:00:00Z'));
    expect(copy).toMatchObject({ id: 'new', name: 'Ventes (copie)', description: 'Ventes fictives', createdAt: '2026-12-13T00:00:00.000Z' });
    expect(copy.watchedFile).toBeUndefined();
    expect(copy.columns).toEqual(meta.columns);
  });
});

describe('description du jeu de données', () => {
  it('fait partie de la requête envoyée à l’IA, limitée en longueur', () => {
    const base = { question: 'Total ?', table: 't', columns: [] };
    expect(ChatPlanRequest.parse(base).datasetDescription).toBeNull();
    expect(ChatPlanRequest.parse({ ...base, datasetDescription: 'Ventes du Québec' }).datasetDescription).toBe('Ventes du Québec');
    expect(ChatPlanRequest.safeParse({ ...base, datasetDescription: 'x'.repeat(2001) }).success).toBe(false);
  });
});
