import { describe, expect, it } from 'vitest';
import { ColumnPlanRequest } from '../../../shared/contracts';
import type { ColumnSchema, DashboardSpec, DatasetMeta } from '../../../shared/types';
import {
  baseColumns,
  columnUsages,
  computedValueSql,
  makeComputedColumn,
  nameProblem,
  nextColumnId,
  referencedColumns,
  validateExpression,
} from './computed';
import type { RawWorkbook } from './ingest';
import { prepareRefresh } from './refresh';

const col = (id: string, name: string, type: ColumnSchema['type'], extra: Partial<ColumnSchema> = {}): ColumnSchema => ({
  id,
  name,
  type,
  role: 'dimension',
  sensitive: false,
  source: 'heuristic',
  ...extra,
});

const meta: DatasetMeta = {
  id: 'ds',
  name: 'Ventes',
  fileName: 'v.csv',
  rowCount: 2,
  createdAt: '',
  columns: [
    col('c0', 'Région', 'string'),
    col('c1', 'Montant', 'number'),
    col('c2', 'Client', 'string', { sensitive: true }),
    col('c3', 'Montant HT', 'number', {
      computed: { kind: 'sql', expression: 'ROUND("c1" / 1.14975, 2)', prompt: 'montant avant taxes', createdAt: '' },
    }),
  ],
};

describe('colonnes calculées', () => {
  it('donne un id jamais utilisé et sépare les colonnes du fichier des colonnes calculées', () => {
    expect(nextColumnId(meta)).toBe('c4');
    expect(nextColumnId({ columns: [] })).toBe('c0');
    expect(baseColumns(meta).map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
  });

  it('repère les colonnes utilisées en SQL et en JavaScript', () => {
    expect(referencedColumns('sql', `CASE WHEN "c0" = 'c2' THEN c1 ELSE 0 END`, meta).map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
    expect(referencedColumns('js', `return row.c1 * 2 + Number(row['c3']);`, meta).map((c) => c.id)).toEqual(['c1', 'c3']);
    expect(referencedColumns('js', 'return c9;', meta)).toEqual([]);
  });

  it('n’accepte qu’une expression en lecture seule, sans sous-requête', () => {
    expect(validateExpression('ROUND("c1" / 1.14975, 2);', 't_ds')).toBe('ROUND("c1" / 1.14975, 2)');
    expect(validateExpression(`SUM("c1") OVER (PARTITION BY "c0")`, 't_ds')).toBe('SUM("c1") OVER (PARTITION BY "c0")');
    expect(validateExpression(`'select' || "c0"`, 't_ds')).toBe(`'select' || "c0"`);
    expect(() => validateExpression('(SELECT MAX("c1") FROM t_autre)', 't_ds')).toThrow('sous-requêtes');
    expect(() => validateExpression(`"c1"); DROP TABLE t_ds; --`, 't_ds')).toThrow();
    expect(() => validateExpression(`read_csv('https://exemple.com/x.csv')`, 't_ds')).toThrow();
    expect(() => validateExpression('  ', 't_ds')).toThrow('vide');
    expect(computedValueSql('"c1" * 2', 'integer')).toBe('TRY_CAST(("c1" * 2) AS BIGINT)');
  });

  it('crée la colonne avec un rôle par défaut, sensible si elle dérive d’une colonne sensible', () => {
    const c = makeComputedColumn(meta, {
      name: ' Initiale du client ',
      type: 'string',
      description: 'Première lettre du client',
      computed: { kind: 'sql', expression: 'left("c2", 1)', prompt: 'initiale', createdAt: '' },
    });
    expect(c).toMatchObject({ id: 'c4', name: 'Initiale du client', role: 'dimension', sensitive: true, source: 'user' });
    expect(makeComputedColumn(meta, { name: 'x', type: 'number', description: '', computed: { kind: 'sql', expression: '"c1"', prompt: '', createdAt: '' } }))
      .toMatchObject({ role: 'measure', sensitive: false, description: null });
  });

  it('refuse un nom vide ou déjà pris', () => {
    expect(nameProblem('  ', meta)).toContain('nom');
    expect(nameProblem('montant ht', meta)).toContain('existe déjà');
    expect(nameProblem('Taxes', meta)).toBeNull();
  });

  it('liste ce qui utilise une colonne avant sa suppression', () => {
    const dash: DashboardSpec = {
      id: 'd1',
      name: 'Suivi',
      datasetId: 'ds',
      createdAt: '',
      updatedAt: '',
      globalFilters: [],
      widgets: [
        { id: 'w1', title: 'Total HT', kind: 'kpi', query: { datasetId: 'ds', filters: [], groupBy: [], measures: [{ id: 'm0', fn: 'sum', columnId: 'c3' }] } },
        { id: 'w2', title: 'Épinglé', kind: 'table', sql: `SELECT "c0", 'c3' FROM t`, query: { datasetId: 'ds', filters: [], groupBy: [], measures: [] } },
      ],
    };
    expect(columnUsages('c3', meta, [dash])).toEqual(['le widget « Total HT » (Suivi)']);
    expect(columnUsages('c1', meta, [])).toEqual(['la colonne calculée « Montant HT »']);
    expect(columnUsages('c3', meta, [{ ...dash, datasetId: 'autre' }])).toEqual([]);
  });

  it('met à jour les données sans chercher les colonnes calculées dans le fichier', () => {
    const wb: RawWorkbook = { fileName: 'v2.csv', sheets: [{ name: 'F', matrix: [['Région', 'Montant', 'Client'], ['Est', 10, 'A']] as never }] };
    const plan = prepareRefresh(meta, wb);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.rows).toEqual([['Est', 10, 'A']]);
    expect(plan.meta.columns.map((c) => c.id)).toEqual(['c0', 'c1', 'c2', 'c3']);
    expect(plan.meta.columns[3]?.computed?.expression).toBe('ROUND("c1" / 1.14975, 2)');
  });

  it('n’envoie à l’IA que le schéma et la demande', () => {
    const base = {
      table: 't_ds',
      columns: [{ id: 'c1', name: 'Montant', type: 'number', role: 'measure', description: null }],
      target: { name: 'Montant HT', type: 'number' },
      request: 'Montant avant taxes',
    };
    expect(ColumnPlanRequest.safeParse(base).success).toBe(true);
    expect(ColumnPlanRequest.safeParse({ ...base, sample: [{ c1: 12.5 }] }).success).toBe(false);
    expect(ColumnPlanRequest.safeParse({ ...base, target: { ...base.target, values: [1, 2] } }).success).toBe(false);
    expect(ColumnPlanRequest.safeParse({ ...base, columns: [{ ...base.columns[0], stats: { min: 1 } }] }).success).toBe(false);
  });
});
