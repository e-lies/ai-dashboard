/**
 * Disposition des widgets d'un dashboard : ordre dans la grille, largeur (1 à 4 colonnes)
 * et hauteur (petite, moyenne, grande, très grande). Fonctions pures, utilisées par le glisser-déposer et les poignées.
 */
import type { WidgetKind, WidgetSpec } from '../../../shared/types';

export type Span = 1 | 2 | 3 | 4;
export type HeightLevel = 1 | 2 | 3 | 4;
export const HEIGHT_LEVELS = [1, 2, 3, 4] as const;
export const GRID_COLUMNS = 4;
export const DEFAULT_SPAN: Span = 2;

/** Hauteur de la zone de graphique, en pixels ; un tableau peut défiler sur 120 px de plus. */
export const HEIGHT_PX: Record<HeightLevel, number> = { 1: 160, 2: 280, 3: 460, 4: 680 };
export const HEIGHT_LABEL: Record<HeightLevel, string> = { 1: 'Petite', 2: 'Moyenne', 3: 'Grande', 4: 'Très grande' };

/** Hauteur par défaut : petite pour un indicateur (son affichage d'origine), moyenne sinon. */
export const defaultHeight = (kind: WidgetKind): HeightLevel => (kind === 'kpi' ? 1 : 2);
export const heightOf = (w: Pick<WidgetSpec, 'kind' | 'height'>): HeightLevel => w.height ?? defaultHeight(w.kind);
export const spanOf = (w: Pick<WidgetSpec, 'span'>): Span => w.span ?? DEFAULT_SPAN;

export const clampSpan = (n: number): Span => Math.min(GRID_COLUMNS, Math.max(1, Math.round(n))) as Span;
export const clampHeight = (n: number): HeightLevel => Math.min(HEIGHT_LEVELS.length, Math.max(1, Math.round(n))) as HeightLevel;

/** Déplace le widget `activeId` à la place de `overId`. Renvoie la même liste si rien ne bouge. */
export function moveWidget(widgets: WidgetSpec[], activeId: string, overId: string): WidgetSpec[] {
  const from = widgets.findIndex((w) => w.id === activeId);
  const to = widgets.findIndex((w) => w.id === overId);
  if (from < 0 || to < 0 || from === to) return widgets;
  const next = widgets.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/**
 * Largeur atteinte en tirant la poignée de `deltaPx` pixels, à partir de `startSpan`.
 * `columnPx` est la largeur d'une colonne plus l'espacement ; le palier change à mi-colonne.
 */
export function spanAfterDrag(startSpan: Span, deltaPx: number, columnPx: number): Span {
  if (!(columnPx > 0)) return startSpan;
  return clampSpan(startSpan + deltaPx / columnPx);
}

/** Hauteur atteinte en tirant la poignée du bas de `deltaPx` pixels : le niveau le plus proche de la hauteur visée. */
export function heightAfterDrag(start: HeightLevel, deltaPx: number): HeightLevel {
  const target = HEIGHT_PX[start] + deltaPx;
  let best: HeightLevel = start;
  for (const level of HEIGHT_LEVELS) {
    if (Math.abs(HEIGHT_PX[level] - target) < Math.abs(HEIGHT_PX[best] - target)) best = level;
  }
  return best;
}

export interface WidgetSize {
  span?: Span;
  height?: HeightLevel;
}

/** Change la largeur et/ou la hauteur d'un widget. Renvoie la même liste si rien ne change. */
export function resizeWidget(widgets: WidgetSpec[], id: string, size: WidgetSize): WidgetSpec[] {
  const w = widgets.find((x) => x.id === id);
  if (!w) return widgets;
  const spanChanged = size.span !== undefined && size.span !== spanOf(w);
  const heightChanged = size.height !== undefined && size.height !== heightOf(w);
  if (!spanChanged && !heightChanged) return widgets;
  return widgets.map((x) =>
    x.id === id
      ? { ...x, ...(spanChanged ? { span: size.span } : {}), ...(heightChanged ? { height: size.height } : {}) }
      : x,
  );
}
