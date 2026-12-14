/**
 * État applicatif (Zustand). Ne contient que des métadonnées et des specs :
 * les lignes vivent dans DuckDB (moteur) et IndexedDB (persistance).
 */
import { nanoid } from 'nanoid';
import { create } from 'zustand';
import type { CellValue, ColumnSchema, DashboardSpec, DatasetMeta, Filter, WidgetSpec } from '../../shared/types';
import { moveWidget as moveWidgetIn, resizeWidget as resizeWidgetIn, type WidgetSize } from './lib/layout';
import { columnUsages } from './lib/computed';
import { cloneMeta, restoreColumn, type SchemaChange } from './lib/schemaChange';
import { computedErrors, dropDataset, forgetDashboardViews, isLoaded, loadDataset } from './lib/db';
import { storage } from './lib/storage';
import { forgetDistinctValues } from './lib/valueMatch';

export type View =
  | { kind: 'home' }
  | { kind: 'import' }
  | { kind: 'dataset'; id: string }
  | { kind: 'dashboard'; id: string }
  | { kind: 'folders' }
  | { kind: 'draft'; id: string };

interface AppState {
  ready: boolean;
  datasets: DatasetMeta[];
  dashboards: DashboardSpec[];
  view: View;
  /** Incrémenté quand des données changent, pour forcer le recalcul des widgets. */
  dataVersion: number;

  init(): Promise<void>;
  setView(view: View): void;
  ensureLoaded(datasetId: string): Promise<void>;
  addDataset(meta: DatasetMeta, rows: CellValue[][]): Promise<void>;
  updateDatasetMeta(meta: DatasetMeta): Promise<void>;
  /** Remplace les lignes d'un jeu de données (même schéma) et recalcule tout ce qui en dépend. */
  replaceDatasetData(meta: DatasetMeta, rows: CellValue[][]): Promise<void>;
  /** Ajoute une colonne calculée (validée par l'utilisateur) : elle est calculée sur toutes les lignes avant d'être enregistrée. */
  addComputedColumn(datasetId: string, column: ColumnSchema): Promise<void>;
  /** Applique une modification du schéma, en conservant les valeurs des colonnes supprimées pour pouvoir les restaurer. */
  commitSchemaChange(change: SchemaChange): Promise<void>;
  /** Restaure une colonne supprimée, avec ses valeurs conservées et son id d'origine. */
  restoreRemovedColumn(datasetId: string, columnId: string): Promise<void>;
  /** Copie indépendante d'un jeu (schéma, colonnes calculées, description et lignes), sans ses dashboards. */
  cloneDataset(datasetId: string): Promise<void>;
  /** Supprime une colonne calculée ; refusé si un widget, un filtre ou une autre colonne calculée l'utilise. */
  removeComputedColumn(datasetId: string, columnId: string): Promise<void>;
  deleteDataset(id: string): Promise<void>;

  createDashboard(datasetId: string, name: string): Promise<DashboardSpec>;
  /** Ajoute un dashboard déjà construit (import) et l'ouvre. */
  addDashboard(d: DashboardSpec): Promise<void>;
  saveDashboard(d: DashboardSpec): Promise<void>;
  deleteDashboard(id: string): Promise<void>;
  upsertWidget(dashboardId: string, widget: WidgetSpec): Promise<void>;
  removeWidget(dashboardId: string, widgetId: string): Promise<void>;
  /** Glisser-déposer : place le widget `activeId` à la position de `overId`. */
  moveWidget(dashboardId: string, activeId: string, overId: string): Promise<void>;
  /** Largeur (1 à 4 colonnes) et/ou hauteur (1 à 3) du widget dans la grille. */
  resizeWidget(dashboardId: string, widgetId: string, size: WidgetSize): Promise<void>;
  setGlobalFilters(dashboardId: string, filters: Filter[]): Promise<void>;
}

const loading = new Map<string, Promise<void>>();

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  datasets: [],
  dashboards: [],
  view: { kind: 'home' },
  dataVersion: 0,

  async init() {
    // Demande un stockage persistant : sans cela, le navigateur peut effacer IndexedDB
    // lorsque l'espace disque manque. Le navigateur peut refuser sans le signaler.
    void navigator.storage?.persist?.().catch(() => false);
    const [datasets, dashboards] = await Promise.all([storage.listDatasets(), storage.listDashboards()]);
    datasets.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    dashboards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    set({ datasets, dashboards, ready: true });
  },

  setView: (view) => set({ view }),

  ensureLoaded(datasetId) {
    if (isLoaded(datasetId)) return Promise.resolve();
    // Plusieurs widgets demandent le même jeu en même temps : un seul chargement.
    let pending = loading.get(datasetId);
    if (!pending) {
      pending = (async () => {
        const meta = get().datasets.find((d) => d.id === datasetId);
        const rows = await storage.loadRows(datasetId);
        if (!meta || !rows) throw new Error('Jeu de données introuvable dans le stockage local.');
        await loadDataset(meta, rows);
        // Une colonne calculée en échec est signalée sur la page du jeu, qui se met à jour avec dataVersion.
        if (computedErrors(datasetId).size) set((s) => ({ dataVersion: s.dataVersion + 1 }));
      })().finally(() => loading.delete(datasetId));
      loading.set(datasetId, pending);
    }
    return pending;
  },

  async addDataset(meta, rows) {
    // DuckDB d'abord : si le chargement échoue, rien n'est enregistré (pas de jeu à moitié importé, ni de doublon au nouvel essai).
    await loadDataset(meta, rows);
    await storage.saveDataset(meta, rows);
    set((s) => ({ datasets: [meta, ...s.datasets], view: { kind: 'dataset', id: meta.id } }));
  },

  async updateDatasetMeta(meta) {
    await storage.saveDatasetMeta(meta);
    set((s) => ({ datasets: s.datasets.map((d) => (d.id === meta.id ? meta : d)) }));
  },

  async addComputedColumn(datasetId, column) {
    const meta = get().datasets.find((d) => d.id === datasetId);
    const rows = await storage.loadRows(datasetId);
    if (!meta || !rows) throw new Error('Jeu de données introuvable dans le stockage local.');
    const next = { ...meta, columns: [...meta.columns, column] };
    // DuckDB d'abord : un calcul qui échoue sur les données complètes n'est pas enregistré.
    await loadDataset(next, rows);
    const error = computedErrors(datasetId).get(column.id);
    if (error) {
      await loadDataset(meta, rows);
      throw new Error(`Le calcul échoue sur les données complètes : ${error}`);
    }
    await storage.saveDatasetMeta(next);
    forgetDistinctValues(datasetId);
    forgetDashboardViews();
    set((s) => ({ datasets: s.datasets.map((d) => (d.id === datasetId ? next : d)), dataVersion: s.dataVersion + 1 }));
  },

  async commitSchemaChange(change) {
    // Les valeurs supprimées d'abord : si leur enregistrement échoue, le schéma n'est pas modifié.
    await Promise.all(change.removedValues.map((r) => storage.saveRemovedValues(change.meta.id, r.id, r.values)));
    await get().replaceDatasetData(change.meta, change.rows);
  },

  async restoreRemovedColumn(datasetId, columnId) {
    const meta = get().datasets.find((d) => d.id === datasetId);
    const rows = await storage.loadRows(datasetId);
    const values = await storage.loadRemovedValues(datasetId, columnId);
    if (!meta || !rows) throw new Error('Jeu de données introuvable dans le stockage local.');
    if (!values) throw new Error('Les valeurs de cette colonne n’ont pas été conservées : rechargez un fichier qui la contient.');
    const restored = restoreColumn(meta, rows, columnId, values);
    await get().replaceDatasetData(restored.meta, restored.rows);
    await storage.deleteRemovedValues(datasetId, columnId);
  },

  async cloneDataset(datasetId) {
    const meta = get().datasets.find((d) => d.id === datasetId);
    const rows = await storage.loadRows(datasetId);
    if (!meta || !rows) throw new Error('Jeu de données introuvable dans le stockage local.');
    await get().addDataset(cloneMeta(meta, nanoid(10)), rows);
  },

  async removeComputedColumn(datasetId, columnId) {
    const meta = get().datasets.find((d) => d.id === datasetId);
    const rows = await storage.loadRows(datasetId);
    if (!meta || !rows) throw new Error('Jeu de données introuvable dans le stockage local.');
    const usages = columnUsages(columnId, meta, get().dashboards);
    if (usages.length) throw new Error(`Cette colonne est utilisée par ${usages.join(', ')}.`);
    const next = { ...meta, columns: meta.columns.filter((c) => c.id !== columnId) };
    await loadDataset(next, rows);
    await storage.saveDatasetMeta(next);
    forgetDistinctValues(datasetId);
    forgetDashboardViews();
    set((s) => ({ datasets: s.datasets.map((d) => (d.id === datasetId ? next : d)), dataVersion: s.dataVersion + 1 }));
  },

  async replaceDatasetData(meta, rows) {
    // DuckDB d'abord : si le chargement échoue, le stockage garde les anciennes lignes.
    await loadDataset(meta, rows);
    await storage.saveDataset(meta, rows);
    forgetDistinctValues(meta.id);
    forgetDashboardViews();
    set((s) => ({
      datasets: s.datasets.map((d) => (d.id === meta.id ? meta : d)),
      dataVersion: s.dataVersion + 1,
    }));
  },

  async deleteDataset(id) {
    const linked = get().dashboards.filter((d) => d.datasetId === id);
    await Promise.all(linked.map((d) => storage.deleteDashboard(d.id)));
    await storage.deleteDataset(id);
    await dropDataset(id);
    set((s) => ({
      datasets: s.datasets.filter((d) => d.id !== id),
      dashboards: s.dashboards.filter((d) => d.datasetId !== id),
      view: { kind: 'home' },
    }));
  },

  async createDashboard(datasetId, name) {
    const now = new Date().toISOString();
    const d: DashboardSpec = { id: nanoid(10), name, datasetId, widgets: [], globalFilters: [], createdAt: now, updatedAt: now };
    await storage.saveDashboard(d);
    set((s) => ({ dashboards: [d, ...s.dashboards], view: { kind: 'dashboard', id: d.id } }));
    return d;
  },

  async addDashboard(d) {
    await storage.saveDashboard(d);
    set((s) => ({ dashboards: [d, ...s.dashboards], view: { kind: 'dashboard', id: d.id } }));
  },

  async saveDashboard(d) {
    const updated = { ...d, updatedAt: new Date().toISOString() };
    // État mis à jour avant l'écriture dans IndexedDB : deux modifications rapprochées (ex. cocher deux valeurs
    // d'un filtre) partent ainsi chacune de l'état le plus récent, sans en perdre une.
    set((s) => ({ dashboards: s.dashboards.map((x) => (x.id === d.id ? updated : x)) }));
    await storage.saveDashboard(updated);
  },

  async deleteDashboard(id) {
    await storage.deleteDashboard(id);
    set((s) => ({ dashboards: s.dashboards.filter((d) => d.id !== id), view: { kind: 'home' } }));
  },

  async upsertWidget(dashboardId, widget) {
    const d = get().dashboards.find((x) => x.id === dashboardId);
    if (!d) return;
    const exists = d.widgets.some((w) => w.id === widget.id);
    const widgets = exists ? d.widgets.map((w) => (w.id === widget.id ? widget : w)) : [...d.widgets, widget];
    await get().saveDashboard({ ...d, widgets });
  },

  async removeWidget(dashboardId, widgetId) {
    const d = get().dashboards.find((x) => x.id === dashboardId);
    if (!d) return;
    await get().saveDashboard({ ...d, widgets: d.widgets.filter((w) => w.id !== widgetId) });
  },

  async moveWidget(dashboardId, activeId, overId) {
    const d = get().dashboards.find((x) => x.id === dashboardId);
    if (!d) return;
    const widgets = moveWidgetIn(d.widgets, activeId, overId);
    if (widgets !== d.widgets) await get().saveDashboard({ ...d, widgets });
  },

  async resizeWidget(dashboardId, widgetId, size) {
    const d = get().dashboards.find((x) => x.id === dashboardId);
    if (!d) return;
    const widgets = resizeWidgetIn(d.widgets, widgetId, size);
    if (widgets !== d.widgets) await get().saveDashboard({ ...d, widgets });
  },

  async setGlobalFilters(dashboardId, filters) {
    const d = get().dashboards.find((x) => x.id === dashboardId);
    if (!d) return;
    await get().saveDashboard({ ...d, globalFilters: filters });
  },
}));
