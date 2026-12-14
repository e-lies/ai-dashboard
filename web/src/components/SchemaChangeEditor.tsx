/**
 * Modification du schéma d'un jeu existant : renommer, changer le type ou supprimer des colonnes, ou en ajouter depuis
 * un nouveau fichier. Les impacts (widgets obsolètes, filtres ignorés, valeurs non convertibles) sont affichés avant
 * d'appliquer ; rien n'est supprimé dans les dashboards.
 */
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { CellValue, ColumnRole, ColumnType, DatasetMeta } from '../../../shared/types';
import { KNOWN_PATTERNS } from '../lib/dates';
import { fmtInt, fmtLines } from '../lib/format';
import { readFile } from '../lib/ingest';
import { applySchemaChange, canRestoreValues, COLUMN_DESCRIPTION_MAX, editProblems, editsOf, isEdited, planAddColumns, type AddColumnsPlan, type ColumnEdit } from '../lib/schemaChange';
import { storage } from '../lib/storage';
import { schemaImpacts } from '../lib/validity';
import { useApp } from '../store';

const TYPES: { value: ColumnType; label: string }[] = [
  { value: 'string', label: 'Texte' },
  { value: 'integer', label: 'Entier' },
  { value: 'number', label: 'Nombre' },
  { value: 'date', label: 'Date' },
  { value: 'boolean', label: 'Booléen' },
];

const ROLES: { value: ColumnRole; label: string }[] = [
  { value: 'dimension', label: 'Dimension' },
  { value: 'measure', label: 'Mesure' },
  { value: 'temporal', label: 'Temporel' },
  { value: 'identifier', label: 'Identifiant' },
  { value: 'text', label: 'Texte libre' },
];

const KIND_LABEL = { widget: 'Widget obsolète', filter: 'Filtre ignoré', review: 'À vérifier' } as const;

export function SchemaChangeEditor({ meta, onClose }: { meta: DatasetMeta; onClose(): void }) {
  const { dashboards, replaceDatasetData, commitSchemaChange, restoreRemovedColumn } = useApp();
  const [edits, setEdits] = useState<ColumnEdit[]>(() => editsOf(meta));
  const [rows, setRows] = useState<CellValue[][] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ fileName: string; plan: Extract<AddColumnsPlan, { ok: true }>; selected: string[] } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    storage.loadRows(meta.id).then(
      (r) => setRows(r ?? []),
      (e: Error) => setError(e.message),
    );
  }, [meta.id]);

  const set = (id: string, patch: Partial<ColumnEdit>) => setEdits((all) => all.map((e) => (e.id === id ? { ...e, ...patch } : e)));
  // Le schéma peut changer pendant l'édition (au moment où les modifications sont appliquées, ou depuis un autre écran) :
  // seules les colonnes qui existent encore sont prises en compte.
  const live = edits.filter((e) => meta.columns.some((c) => c.id === e.id));
  const problems = editProblems(meta, live);
  const dirty = live.some((e) => isEdited(meta.columns.find((x) => x.id === e.id)!, e));

  // Aperçu des conséquences (rien n'est enregistré). Il suit la saisie en différé : sur un gros jeu, la conversion des
  // valeurs ne ralentit pas la frappe. « Appliquer » attend que l'aperçu corresponde à la saisie.
  const deferredEdits = useDeferredValue(edits);
  const previewPending = deferredEdits !== edits;
  const preview = useMemo(() => {
    if (!rows || !dirty || problems.length) return null;
    const change = applySchemaChange(meta, rows, deferredEdits.filter((e) => meta.columns.some((c) => c.id === e.id)));
    return { change, impacts: schemaImpacts(meta, change.meta, dashboards) };
  }, [rows, dirty, problems.length, meta, deferredEdits, dashboards]);

  async function apply() {
    if (!preview) return;
    const { change, impacts } = preview;
    const lines = [
      'Appliquer ces modifications au schéma ?',
      change.removed.length ? `\nColonnes supprimées (et leurs valeurs) : ${change.removed.map((c) => c.name).join(', ')}.` : '',
      change.rejected.length
        ? `\nValeurs non convertibles, qui deviendront vides :\n${change.rejected.map((r) => `  ${r.column} : ${fmtInt(r.count)}`).join('\n')}`
        : '',
      impacts.length ? `\n${impacts.length} élément(s) de dashboard à corriger ensuite (voir la liste).` : '',
      change.removed.length
        ? '\nLes colonnes supprimées pourront être restaurées depuis cet écran tant que les données ne sont pas remplacées par un nouveau fichier.'
        : '',
      change.rejected.length ? '\nLes valeurs non converties, elles, ne pourront pas être récupérées (sauf en remettant à jour les données depuis le fichier).' : '',
    ];
    if (!window.confirm(lines.join('\n'))) return;
    setBusy('Application des modifications…');
    setError(null);
    try {
      await commitSchemaChange(change);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function restore(columnId: string, name: string) {
    if (!window.confirm(`Restaurer la colonne « ${name} » et ses valeurs ?`)) return;
    setBusy('Restauration de la colonne…');
    setError(null);
    try {
      await restoreRemovedColumn(meta.id, columnId);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function pickFile(file: File) {
    setError(null);
    setBusy('Lecture du fichier…');
    try {
      const plan = planAddColumns(meta, await readFile(file));
      if (!plan.ok) {
        setError(`Le fichier « ${file.name} » ne contient pas toutes les colonnes actuelles. Colonnes manquantes : ${plan.missing.join(', ')}.`);
      } else if (!plan.candidates.length) {
        setError(`Le fichier « ${file.name} » ne contient aucune colonne qui ne soit pas déjà dans le schéma.`);
      } else {
        setAdding({ fileName: file.name, plan, selected: plan.candidates.map((c) => c.id) });
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function addColumns() {
    if (!adding?.selected.length) return;
    const built = adding.plan.build(adding.selected);
    const added = adding.plan.candidates.filter((c) => adding.selected.includes(c.id)).map((c) => c.name);
    const ok = window.confirm(
      `Ajouter ${added.length > 1 ? 'les colonnes' : 'la colonne'} ${added.map((n) => `« ${n} »`).join(', ')} ` +
        `et remplacer les données actuelles (${fmtLines(meta.rowCount)}) par celles de « ${adding.fileName} » (${fmtLines(built.meta.rowCount)}) ?` +
        (built.rejected.length
          ? `\nValeurs non convertibles, qui seront vides :\n${built.rejected.map((r) => `  ${r.column} : ${fmtInt(r.count)}`).join('\n')}`
          : ''),
    );
    if (!ok) return;
    setBusy('Chargement des nouvelles données…');
    try {
      await replaceDatasetData(built.meta, built.rows);
      // Colonnes supprimées retrouvées dans le fichier : leurs anciennes valeurs conservées ne servent plus.
      await Promise.all(
        adding.plan.restoredIds.filter((id) => adding.selected.includes(id)).map((id) => storage.deleteRemovedValues(meta.id, id)),
      );
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card schema-change">
      <div className="page-header">
        <h4>Modifier le schéma</h4>
        <div className="row">
          <button
            disabled={!!busy || dirty}
            title={dirty ? 'Appliquez ou annulez d’abord les modifications en cours' : 'Ajouter des colonnes depuis un fichier qui contient aussi toutes les colonnes actuelles'}
            onClick={() => fileInput.current?.click()}
          >
            + Colonnes depuis un fichier
          </button>
          <input
            ref={fileInput}
            type="file"
            accept=".xlsx,.xls,.xlsm,.ods,.csv,.tsv,.txt"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void pickFile(f);
            }}
          />
          <button className="icon" title="Fermer" onClick={onClose}>
            ×
          </button>
        </div>
      </div>
      <p className="hint">
        Les dashboards ne sont jamais modifiés : un widget qui utilise une colonne supprimée ou dont le type ne convient plus
        est marqué « obsolète », et un filtre qui ne correspond plus est ignoré, jusqu’à ce que vous les corrigiez. Un
        renommage, un rôle, une description ou un format de date n’ont aucun effet sur les dashboards. Les descriptions sont
        transmises à l’IA avec le schéma : n’y mettez aucune donnée réelle ni renseignement personnel.
      </p>

      {adding ? (
        <div className="add-columns">
          <p>
            Colonnes de « {adding.fileName} » absentes du schéma (type détecté automatiquement, modifiable ensuite) :
          </p>
          {adding.plan.candidates.map((c) => (
            <label className="inline" key={c.id}>
              <input
                type="checkbox"
                checked={adding.selected.includes(c.id)}
                onChange={(e) =>
                  setAdding({
                    ...adding,
                    selected: e.target.checked ? [...adding.selected, c.id] : adding.selected.filter((x) => x !== c.id),
                  })
                }
              />
              {c.name} <span className="muted small">({TYPES.find((t) => t.value === c.type)?.label})</span>
              {adding.plan.restoredIds.includes(c.id) && (
                <span className="restored-tag" title="Elle reprend son id d’origine : les widgets et filtres qui l’utilisaient redeviennent valides">
                  colonne supprimée, restaurée
                </span>
              )}
            </label>
          ))}
          <p className="hint">Les lignes de ce fichier remplaceront les lignes actuelles, comme une mise à jour des données.</p>
          <div className="actions">
            <button onClick={() => setAdding(null)}>Annuler</button>
            <button className="primary" disabled={!!busy || !adding.selected.length} onClick={() => void addColumns()}>
              Ajouter et mettre à jour les données
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="data schema">
              <thead>
                <tr>
                  <th>Colonne et description</th>
                  <th>Type</th>
                  <th title="Format des dates dans le fichier source">Format de date</th>
                  <th>Rôle</th>
                  <th>Supprimer</th>
                </tr>
              </thead>
              <tbody>
                {live.map((e) => {
                  const c = meta.columns.find((x) => x.id === e.id)!;
                  return (
                    <tr key={e.id} className={e.removed ? 'removed' : undefined}>
                      <td>
                        <input
                          value={e.name}
                          maxLength={100}
                          disabled={e.removed}
                          aria-label={`Nom de la colonne ${c.name}`}
                          onChange={(ev) => set(e.id, { name: ev.target.value })}
                        />
                        {c.computed && <div className="muted small">Colonne calculée</div>}
                        {c.sourceName && <div className="muted small">Dans le fichier : « {c.sourceName} »</div>}
                        <textarea
                          className="col-description"
                          rows={2}
                          maxLength={COLUMN_DESCRIPTION_MAX}
                          value={e.description ?? ''}
                          disabled={e.removed}
                          placeholder="Description pour l’IA (ex. montant de la vente, taxes incluses)"
                          aria-label={`Description de la colonne ${c.name}`}
                          onChange={(ev) => set(e.id, { description: ev.target.value })}
                        />
                      </td>
                      <td>
                        <select
                          value={e.type}
                          disabled={e.removed || !!c.computed}
                          aria-label={`Type de la colonne ${c.name}`}
                          onChange={(ev) => set(e.id, { type: ev.target.value as ColumnType })}
                        >
                          {TYPES.map((t) => (
                            <option key={t.value} value={t.value}>
                              {t.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        {e.type === 'date' && !c.computed && (
                          <>
                            <input
                              list="schema-date-patterns"
                              value={e.datePattern ?? ''}
                              disabled={e.removed}
                              placeholder="natif Excel"
                              aria-label={`Format de date de ${c.name}`}
                              onChange={(ev) => set(e.id, { datePattern: ev.target.value || null })}
                            />
                            <div className="muted small">
                              {c.type === 'date'
                                ? 'Sert à lire les prochains fichiers'
                                : 'Sert à convertir les valeurs actuelles'}
                            </div>
                          </>
                        )}
                      </td>
                      <td>
                        <select
                          value={e.role}
                          disabled={e.removed}
                          aria-label={`Rôle de la colonne ${c.name}`}
                          onChange={(ev) => set(e.id, { role: ev.target.value as ColumnRole })}
                        >
                          {ROLES.map((r) => (
                            <option key={r.value} value={r.value}>
                              {r.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="center">
                        {c.computed ? (
                          <span className="muted small" title="Supprimez une colonne calculée depuis le schéma">
                            —
                          </span>
                        ) : (
                          <input
                            type="checkbox"
                            checked={e.removed}
                            aria-label={`Supprimer la colonne ${c.name}`}
                            onChange={(ev) => set(e.id, { removed: ev.target.checked })}
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <datalist id="schema-date-patterns">
              {KNOWN_PATTERNS.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </div>

          {problems.map((p) => (
            <p key={p} className="error small">
              {p}
            </p>
          ))}

          {!!meta.removedColumns?.length && (
            <div className="removed-columns">
              <h5>Colonnes supprimées</h5>
              <p className="hint">
                Une colonne restaurée reprend son id d’origine : les widgets et filtres qui l’utilisaient redeviennent valides.
              </p>
              <ul>
                {meta.removedColumns.map((r) => (
                  <li key={r.id}>
                    <strong>{r.name}</strong>
                    {r.removedAt && (
                      <span className="muted small"> · supprimée le {new Date(r.removedAt).toLocaleDateString('fr-CA')}</span>
                    )}{' '}
                    {canRestoreValues(meta, r) ? (
                      <button
                        className="link"
                        disabled={!!busy || dirty}
                        title={dirty ? 'Appliquez ou annulez d’abord les modifications en cours' : 'Remettre la colonne et ses valeurs'}
                        onClick={() => void restore(r.id, r.name)}
                      >
                        Restaurer
                      </button>
                    ) : (
                      <span className="muted small">
                        — valeurs non disponibles (
                        {r.column ? 'les données ont été remplacées depuis' : 'supprimée avant la conservation des valeurs'}) :
                        restaurez-la avec « + Colonnes depuis un fichier », à partir d’un fichier qui la contient.
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preview && (
            <div className="schema-impacts">
              <h5>Conséquences</h5>
              <ul>
                {preview.change.removed.length > 0 && (
                  <li>Colonnes supprimées : {preview.change.removed.map((c) => `« ${c.name} »`).join(', ')}.</li>
                )}
                {preview.change.rejected.map((r) => (
                  <li key={r.column} className="warn">
                    {r.column} : {fmtInt(r.count)} valeur{r.count > 1 ? 's' : ''} non convertible{r.count > 1 ? 's' : ''}, qui
                    deviendr{r.count > 1 ? 'ont' : 'a'} vide{r.count > 1 ? 's' : ''}.
                  </li>
                ))}
                {preview.change.brokenComputed.map((c) => (
                  <li key={c.id} className="warn">
                    La colonne calculée « {c.name} » utilise une colonne supprimée : elle sera vide.
                  </li>
                ))}
                {preview.impacts.map((i, k) => (
                  <li key={k} className={i.kind === 'review' ? undefined : 'warn'}>
                    <strong>{KIND_LABEL[i.kind]}</strong> — {i.label} ({i.dashboardName}) : {i.reasons.join(' ; ')}.
                  </li>
                ))}
                {!preview.change.removed.length &&
                  !preview.change.rejected.length &&
                  !preview.change.brokenComputed.length &&
                  !preview.impacts.length && <li>Aucun impact sur les données ni sur les dashboards.</li>}
              </ul>
            </div>
          )}

          <div className="actions">
            <button onClick={onClose}>Annuler</button>
            <button className="primary" disabled={!!busy || !preview || previewPending} onClick={() => void apply()}>
              Appliquer les modifications
            </button>
          </div>
        </>
      )}
      {busy && <p className="muted small">{busy}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
