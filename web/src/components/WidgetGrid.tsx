/**
 * Grille des widgets d'un dashboard, réorganisable :
 * - glisser-déposer par la poignée ⠿ de l'en-tête (souris, toucher ou clavier : Espace, flèches, Espace) ;
 * - largeur réglable par la poignée du bord droit (glisser, ou flèches gauche/droite au clavier) ;
 * - hauteur réglable par la poignée du bord inférieur (glisser, ou flèches haut/bas au clavier).
 * La poignée évite de déclencher un déplacement en cliquant dans un graphique ou en triant un tableau.
 */
import {
  closestCenter,
  DndContext,
  pointerWithin,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type ScreenReaderInstructions,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { WidgetSpec } from '../../../shared/types';
import {
  clampHeight,
  clampSpan,
  GRID_COLUMNS,
  HEIGHT_LABEL,
  HEIGHT_LEVELS,
  heightAfterDrag,
  heightOf,
  spanAfterDrag,
  spanOf,
  type HeightLevel,
  type WidgetSize,
} from '../lib/layout';

/**
 * Les autres widgets restent en place pendant le glissement : avec des largeurs différentes, les décaler
 * ferait bouger la cible sous le curseur. Le widget survolé est encadré, et le widget déposé prend sa place.
 */
const noDisplacement = () => null;

/** À la souris ou au toucher : le widget sous le pointeur. Au clavier (pas de pointeur) : le plus proche. */
const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length ? hits : closestCenter(args);
};

interface Props {
  widgets: WidgetSpec[];
  onMove(activeId: string, overId: string): void;
  onResize(id: string, size: WidgetSize): void;
  /**
   * Contenu d'un widget ; `handle` est la poignée de déplacement, à placer dans l'en-tête,
   * et `height` la hauteur en cours (y compris pendant qu'on tire la poignée du bas).
   */
  renderWidget(w: WidgetSpec, handle: ReactNode, height: HeightLevel): ReactNode;
}

export function WidgetGrid({ widgets, onMove, onResize, renderWidget }: Props) {
  const sensors = useSensors(
    // Quelques pixels avant de commencer : un simple clic sur la poignée ne déplace rien.
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const title = (id: string | number) => `« ${widgets.find((w) => w.id === id)?.title ?? 'widget'} »`;
  const position = (id: string | number) => `position ${widgets.findIndex((w) => w.id === id) + 1} sur ${widgets.length}`;

  const announcements: Announcements = {
    onDragStart: ({ active }) => `Widget ${title(active.id)} saisi, ${position(active.id)}.`,
    onDragOver: ({ active, over }) => (over ? `Widget ${title(active.id)} au-dessus de la ${position(over.id)}.` : undefined),
    onDragEnd: ({ active, over }) =>
      over ? `Widget ${title(active.id)} déposé à la ${position(over.id)}.` : `Widget ${title(active.id)} déposé.`,
    onDragCancel: ({ active }) => `Déplacement annulé : ${title(active.id)} reste à sa place.`,
  };
  const instructions: ScreenReaderInstructions = {
    draggable:
      'Pour déplacer ce widget, appuyez sur Espace, utilisez les flèches pour choisir sa nouvelle place, ' +
      'puis appuyez de nouveau sur Espace. Échap annule.',
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) onMove(String(active.id), String(over.id));
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      onDragEnd={onDragEnd}
      accessibility={{ announcements, screenReaderInstructions: instructions }}
    >
      <SortableContext items={widgets.map((w) => w.id)} strategy={noDisplacement}>
        <div className="grid">
          {widgets.map((w) => (
            <SortableWidget key={w.id} widget={w} onResize={onResize} render={renderWidget} />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}

function SortableWidget({
  widget,
  onResize,
  render,
}: {
  widget: WidgetSpec;
  onResize: Props['onResize'];
  render: Props['renderWidget'];
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging, isOver } = useSortable({
    id: widget.id,
  });
  const saved = { span: spanOf(widget), height: heightOf(widget) };
  // Taille affichée pendant qu'on tire une poignée ; enregistrée au relâchement.
  const [preview, setPreview] = useState<WidgetSize | null>(null);
  const span = preview?.span ?? saved.span;
  const height = preview?.height ?? saved.height;

  const commit = (size: WidgetSize) => {
    if ((size.span ?? saved.span) !== saved.span || (size.height ?? saved.height) !== saved.height) onResize(widget.id, size);
  };

  const handle = (
    <button
      ref={setActivatorNodeRef}
      type="button"
      className="icon drag-handle"
      title="Déplacer le widget"
      aria-label={`Déplacer le widget « ${widget.title} »`}
      {...attributes}
      {...listeners}
    >
      ⠿
    </button>
  );

  return (
    <div
      ref={setNodeRef}
      className={`card widget span-${span}${isDragging ? ' dragging' : isOver ? ' drop-target' : ''}${preview ? ' resizing' : ''}`}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      {render(widget, handle, height)}
      <ResizeHandle
        axis="x"
        label={`Largeur du widget « ${widget.title} »`}
        value={span}
        max={GRID_COLUMNS}
        valueText={`${span} colonne${span > 1 ? 's' : ''} sur ${GRID_COLUMNS}`}
        onStart={(el) => {
          const grid = el.closest('.grid');
          if (!grid) return null;
          const gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
          return (grid.clientWidth - gap * (GRID_COLUMNS - 1)) / GRID_COLUMNS + gap;
        }}
        onDrag={(delta, column) => setPreview({ span: spanAfterDrag(saved.span, delta, column) })}
        onStep={(step) => commit({ span: clampSpan(saved.span + step) })}
        onEnd={() => {
          if (preview) commit(preview);
          setPreview(null);
        }}
      />
      <ResizeHandle
        axis="y"
        label={`Hauteur du widget « ${widget.title} »`}
        value={height}
        max={HEIGHT_LEVELS.length}
        valueText={HEIGHT_LABEL[height]}
        onStart={() => 1}
        onDrag={(delta) => setPreview({ height: heightAfterDrag(saved.height, delta) })}
        onStep={(step) => commit({ height: clampHeight(saved.height + step) })}
        onEnd={() => {
          if (preview) commit(preview);
          setPreview(null);
        }}
      />
    </div>
  );
}

/**
 * Poignée de redimensionnement (bord droit : largeur ; bord inférieur : hauteur).
 * Souris ou toucher : on la tire. Clavier : flèches (droite/bas agrandissent).
 */
function ResizeHandle({
  axis,
  label,
  value,
  max,
  valueText,
  onStart,
  onDrag,
  onStep,
  onEnd,
}: {
  axis: 'x' | 'y';
  label: string;
  value: number;
  max: number;
  valueText: string;
  /** Au début du glissement : une mesure transmise à `onDrag` (largeur de colonne…), ou null pour ignorer. */
  onStart(el: HTMLElement): number | null;
  onDrag(deltaPx: number, measure: number): void;
  onStep(step: 1 | -1): void;
  onEnd(): void;
}) {
  const drag = useRef<{ from: number; measure: number } | null>(null);
  const pos = (e: PointerEvent) => (axis === 'x' ? e.clientX : e.clientY);
  const [grow, shrink] = axis === 'x' ? ['ArrowRight', 'ArrowLeft'] : ['ArrowDown', 'ArrowUp'];

  return (
    <div
      className={`resize-handle resize-${axis}`}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-orientation={axis === 'x' ? 'horizontal' : 'vertical'}
      aria-valuemin={1}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={valueText}
      title={axis === 'x' ? 'Glisser pour changer la largeur' : 'Glisser pour changer la hauteur'}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const measure = onStart(e.currentTarget);
        if (measure === null) return;
        drag.current = { from: pos(e), measure };
        e.currentTarget.setPointerCapture(e.pointerId);
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        if (drag.current) onDrag(pos(e) - drag.current.from, drag.current.measure);
      }}
      onPointerUp={() => {
        if (!drag.current) return;
        drag.current = null;
        onEnd();
      }}
      onPointerCancel={() => {
        if (!drag.current) return;
        drag.current = null;
        onEnd();
      }}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        const step = e.key === grow ? 1 : e.key === shrink ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        onStep(step);
      }}
    />
  );
}
