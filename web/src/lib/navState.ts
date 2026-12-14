/**
 * État des accordéons du menu de gauche (jeux de données repliés), mémorisé dans ce navigateur.
 * Préférence d'affichage seulement : si le stockage est indisponible, tout est simplement déplié.
 */
import { useCallback, useEffect, useState } from 'react';
import type { DashboardSpec } from '../../../shared/types';
import type { View } from '../store';

const KEY = 'tq-dashboard:nav-collapsed';

export function readCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeCollapsed(ids: Set<string>) {
  try {
    localStorage.setItem(KEY, JSON.stringify([...ids]));
  } catch {
    // Stockage indisponible (navigation privée, quota…) : l'état n'est pas mémorisé, sans conséquence.
  }
}

/**
 * Jeux repliés dans le menu. Ouvrir un dashboard déplie son jeu, pour qu'il reste visible dans le menu.
 */
export function useNavCollapsed(view: View, dashboards: DashboardSpec[]) {
  const [collapsed, setCollapsed] = useState(readCollapsed);

  const update = useCallback((fn: (prev: Set<string>) => Set<string>) => {
    setCollapsed((prev) => {
      const next = fn(prev);
      writeCollapsed(next);
      return next;
    });
  }, []);

  const toggle = useCallback(
    (datasetId: string) =>
      update((prev) => {
        const next = new Set(prev);
        if (next.has(datasetId)) next.delete(datasetId);
        else next.add(datasetId);
        return next;
      }),
    [update],
  );

  const activeDataset = view.kind === 'dashboard' ? dashboards.find((d) => d.id === view.id)?.datasetId : undefined;
  useEffect(() => {
    if (activeDataset && collapsed.has(activeDataset)) {
      update((prev) => {
        const next = new Set(prev);
        next.delete(activeDataset);
        return next;
      });
    }
  }, [activeDataset, collapsed, update]);

  return { collapsed, toggle };
}
