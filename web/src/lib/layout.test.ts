import { describe, expect, it } from 'vitest';
import type { WidgetSpec } from '../../../shared/types';
import { heightAfterDrag, heightOf, moveWidget, resizeWidget, spanAfterDrag } from './layout';

const w = (id: string, span?: 1 | 2 | 3 | 4) => ({ id, title: id, span }) as WidgetSpec;
const ids = (list: WidgetSpec[]) => list.map((x) => x.id);

describe('disposition des widgets', () => {
  const list = [w('a'), w('b'), w('c'), w('d')];

  it('déplace un widget vers l’avant ou vers l’arrière', () => {
    expect(ids(moveWidget(list, 'a', 'c'))).toEqual(['b', 'c', 'a', 'd']);
    expect(ids(moveWidget(list, 'd', 'a'))).toEqual(['d', 'a', 'b', 'c']);
    expect(ids(list)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('ne change rien si le widget reste en place ou n’existe plus', () => {
    expect(moveWidget(list, 'b', 'b')).toBe(list);
    expect(moveWidget(list, 'x', 'b')).toBe(list);
    expect(moveWidget(list, 'b', 'x')).toBe(list);
  });

  it('change de largeur à mi-colonne, entre 1 et 4 colonnes', () => {
    expect(spanAfterDrag(2, 40, 100)).toBe(2);
    expect(spanAfterDrag(2, 60, 100)).toBe(3);
    expect(spanAfterDrag(2, -60, 100)).toBe(1);
    expect(spanAfterDrag(2, 900, 100)).toBe(4);
    expect(spanAfterDrag(3, -900, 100)).toBe(1);
    expect(spanAfterDrag(3, 50, 0)).toBe(3);
  });

  it('enregistre une nouvelle largeur, sans recréer la liste si elle est inchangée', () => {
    expect(resizeWidget(list, 'b', { span: 4 })[1]?.span).toBe(4);
    expect(resizeWidget(list, 'b', { span: 2 })).toBe(list); // largeur par défaut : 2
    expect(resizeWidget(list, 'x', { span: 4 })).toBe(list);
  });

  it('choisit le niveau de hauteur le plus proche de la hauteur tirée', () => {
    expect(heightAfterDrag(2, 40)).toBe(2);
    expect(heightAfterDrag(2, 100)).toBe(3);
    expect(heightAfterDrag(2, -70)).toBe(1);
    expect(heightAfterDrag(1, 1000)).toBe(4);
    expect(heightAfterDrag(3, 150)).toBe(4);
    expect(heightAfterDrag(4, -150)).toBe(3);
    expect(heightAfterDrag(3, -1000)).toBe(1);
  });

  it('donne une hauteur par défaut selon le type, et n’enregistre que ce qui change', () => {
    const kpi = { ...w('k'), kind: 'kpi' } as WidgetSpec;
    const bar = { ...w('g'), kind: 'bar' } as WidgetSpec;
    expect([heightOf(kpi), heightOf(bar), heightOf({ ...bar, height: 3 })]).toEqual([1, 2, 3]);
    expect(resizeWidget([kpi], 'k', { height: 1 })).toEqual([kpi]);
    expect(resizeWidget([kpi], 'k', { height: 3 })[0]).toEqual({ ...kpi, height: 3 });
    expect(resizeWidget([bar], 'g', { span: 2, height: 1 })[0]).toEqual({ ...bar, height: 1 });
  });
});
