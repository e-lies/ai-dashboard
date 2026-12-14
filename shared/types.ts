/**
 * Modèle de données central.
 *
 * Principe : tout est une spécification déclarative. Un widget ne contient
 * jamais de données, seulement la description de la requête (QuerySpec) et
 * de sa représentation. On peut ainsi le sauvegarder, le partager ou le faire
 * générer par le chatbot.
 */

// ---------------------------------------------------------------------------
// Schéma des jeux de données
// ---------------------------------------------------------------------------

export type ColumnType = 'string' | 'number' | 'integer' | 'boolean' | 'date';

/**
 * Rôle analytique d'une colonne, distinct de son type technique.
 * Ex. : un numéro d'employé est un `integer` mais un `identifier` : on ne le somme jamais.
 */
export type ColumnRole = 'dimension' | 'measure' | 'temporal' | 'identifier' | 'text';

export type SchemaSource = 'heuristic' | 'ai' | 'user';

export interface ColumnStats {
  count: number;
  nullCount: number;
  distinctCount: number;
  min?: string | number;
  max?: string | number;
  /** Valeurs les plus fréquentes (dimensions seulement). */
  topValues: { value: string; count: number }[];
}

export interface ColumnSchema {
  /** Identifiant stable et sûr pour SQL (c0, c1…). Les widgets s'y réfèrent. */
  id: string;
  /** Libellé affiché (au départ, l'en-tête du fichier). */
  name: string;
  /** En-tête d'origine dans le fichier, si la colonne a été renommée : il sert à la retrouver dans les prochains fichiers. */
  sourceName?: string;
  type: ColumnType;
  role: ColumnRole;
  /**
   * Format source des dates (ex. « DD/MM/YYYY »), détecté par heuristique ou IA.
   * Les valeurs sont normalisées en AAAA-MM-JJ au chargement.
   */
  datePattern?: string | null;
  description?: string | null;
  /** Renseignement personnel probable : valeurs jamais envoyées au LLM. */
  sensitive: boolean;
  source: SchemaSource;
  stats?: ColumnStats;
  /** Colonne calculée à partir des autres : absente du fichier, recalculée à chaque chargement des données. */
  computed?: ComputedColumn;
}

/**
 * Calcul d'une colonne, généré par l'IA à partir de la demande de l'utilisateur puis validé par lui.
 * - sql : expression DuckDB évaluée pour chaque ligne (fonctions de fenêtre permises) ;
 * - js  : corps d'une fonction `(row) => valeur`, exécuté dans un bac à sable sans réseau, si le SQL ne suffit pas.
 */
export interface ComputedColumn {
  kind: 'sql' | 'js';
  expression: string;
  /** Demande de l'utilisateur (description du calcul), conservée pour mémoire. */
  prompt: string;
  createdAt: string;
}

export interface DatasetMeta {
  id: string;
  name: string;
  fileName: string;
  sheetName?: string;
  rowCount: number;
  columns: ColumnSchema[];
  /**
   * Description générale du jeu (contexte, sens des colonnes, règles métier), rédigée par l'utilisateur et transmise
   * à l'IA avec le schéma. Jamais de valeurs des données.
   */
  description?: string | null;
  createdAt: string;
  /** Date du dernier remplacement des données par un nouveau fichier. */
  updatedAt?: string;
  /** Date de la dernière modification du schéma (colonnes renommées, retypées, supprimées ou ajoutées). */
  schemaUpdatedAt?: string;
  /**
   * Colonnes supprimées du schéma : leur nom reste affiché dans les widgets et filtres devenus obsolètes, et elles peuvent
   * être restaurées (avec leur id d'origine, ce qui rétablit ces widgets).
   */
  removedColumns?: RemovedColumn[];
  /** Fichier source dans un dossier surveillé : son remplacement met à jour les données. */
  watchedFile?: WatchedFileRef;
}

export interface RemovedColumn {
  id: string;
  name: string;
  /** Définition de la colonne au moment de la suppression (absente pour les suppressions antérieures à la restauration). */
  column?: ColumnSchema;
  /** Position parmi les colonnes du fichier, pour la remettre à sa place. */
  index?: number;
  removedAt?: string;
  /**
   * Empreinte des lignes au moment de la suppression : ses valeurs, conservées à part, ne sont restaurables que tant que
   * les lignes n'ont pas été remplacées par un nouveau fichier.
   */
  rowsStamp?: string;
}

export interface WatchedFileRef {
  folderId: string;
  /** Chemin relatif au dossier surveillé, avec « / » comme séparateur. */
  path: string;
  /** Date de modification (ms) et taille du fichier lors du dernier chargement. */
  lastModified: number;
  size: number;
  /** Le fichier n'a pas été retrouvé lors de la dernière analyse du dossier. */
  missing?: boolean;
}

/** Valeur brute d'une cellule après normalisation. */
export type CellValue = string | number | boolean | null;

// ---------------------------------------------------------------------------
// Requêtes
// ---------------------------------------------------------------------------

export type FilterOp =
  | 'eq' | 'neq' | 'in' | 'notIn'
  | 'gt' | 'gte' | 'lt' | 'lte' | 'between'
  | 'contains'
  | 'isNull' | 'notNull';

export interface Filter {
  columnId: string;
  op: FilterOp;
  /** Pour eq, neq, gt, gte, lt, lte, contains. */
  value?: string | number | boolean | null;
  /** Pour in, notIn, between ([min, max]). */
  values?: (string | number | boolean | null)[];
}

/**
 * Fonctions d'agrégation. Les nulls sont pris en compte explicitement :
 * - `count`        : toutes les lignes, nulls compris (COUNT(*))
 * - `countValues`  : valeurs non nulles de la colonne
 * - `countNull`    : valeurs nulles de la colonne
 * - `countDistinct`: valeurs distinctes non nulles
 * - `sum/avg/min/max` : ignorent les nulls (comportement SQL standard)
 */
export type AggFn = 'count' | 'countValues' | 'countNull' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max';

export interface Measure {
  id: string;
  fn: AggFn;
  /** Facultatif pour `count`. */
  columnId?: string;
  label?: string;
}

export type TimeGrain = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface GroupBy {
  columnId: string;
  /** Pour les colonnes de type date. */
  timeGrain?: TimeGrain;
}

export interface SortSpec {
  /** Id d'une mesure ou d'une colonne de regroupement. */
  by: string;
  dir: 'asc' | 'desc';
}

export interface QuerySpec {
  datasetId: string;
  filters: Filter[];
  /** Vide = mode « lignes brutes » (tableau). */
  groupBy: GroupBy[];
  measures: Measure[];
  /** Colonnes affichées en mode lignes brutes. */
  columns?: string[];
  sort?: SortSpec[];
  /**
   * Nombre maximal de groupes pour la dimension catégorielle (pas de catégorie
   * « Autres » : les groupes au-delà sont simplement exclus).
   */
  groupLimit?: number;
  /** Limite de lignes en mode brut. */
  rowLimit?: number;
}

export interface QueryResult {
  columns: { key: string; label: string }[];
  rows: Record<string, CellValue>[];
  /** Vrai si des groupes ont été exclus par groupLimit. */
  truncated: boolean;
  sql: string;
}

// ---------------------------------------------------------------------------
// Widgets et dashboards
// ---------------------------------------------------------------------------

/**
 * - table    : lignes brutes ou agrégées
 * - pie      : 1 regroupement, 1 mesure
 * - bar      : 1 regroupement (+ 1 série facultative), 1..n mesures
 * - timeline : 1 regroupement temporel (+ 1 série facultative), 1..n mesures
 * - kpi      : aucune dimension, 1 mesure
 */
export type WidgetKind = 'table' | 'pie' | 'bar' | 'timeline' | 'kpi';

export interface WidgetSpec {
  id: string;
  title: string;
  kind: WidgetKind;
  query: QuerySpec;
  /**
   * Requête SQL produite par le chatbot (validée en lecture seule). Si présente,
   * elle remplace `query` (sauf `datasetId`) et les filtres globaux ne s'y appliquent pas.
   */
  sql?: string | null;
  /** Largeur dans la grille (1 à 4 colonnes). */
  span?: 1 | 2 | 3 | 4;
  /**
   * Widget épinglé depuis le chat : discussion et message d'origine, rouverts en cliquant sur son titre.
   * Lien local à ce navigateur : il n'est pas exporté.
   */
  origin?: { threadId: string; messageId: string };
  /** Hauteur : 1 petite, 2 moyenne, 3 grande, 4 très grande. Absente : petite pour un indicateur, moyenne sinon. */
  height?: 1 | 2 | 3 | 4;
  /** Indicateur : texte affiché sous la valeur. Absent ou vide : libellé de la mesure (ex. « Somme – Montant »). */
  subtitle?: string | null;
  /** Indicateur : unité affichée après la valeur, précédée d'une espace insécable (ex. « $ », « % », « kg »). */
  suffix?: string | null;
}

export interface DashboardSpec {
  id: string;
  name: string;
  datasetId: string;
  widgets: WidgetSpec[];
  /** Appliqués à tous les widgets en plus de leurs propres filtres. */
  globalFilters: Filter[];
  createdAt: string;
  updatedAt: string;
}
