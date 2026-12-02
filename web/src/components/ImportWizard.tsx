/**
 * Assistant d'import : fichier → onglet et ligne d'en-tête → profilage
 * (heuristique, puis IA locale si elle est configurée) → validation du schéma → chargement.
 *
 * Avec `draft`, il reprend un nouveau fichier détecté dans un dossier surveillé : le fichier est lu
 * dans ce dossier, les réglages sont conservés d'une visite à l'autre, et le jeu publié reste lié au
 * fichier (ses remplacements mettront les données à jour). Le brouillon peut aussi servir à mettre à
 * jour un jeu existant, qui devient alors lié à ce fichier.
 */
import { useEffect, useMemo, useState } from 'react';
import type { ColumnSchema } from '../../../shared/types';
import { api } from '../lib/api';
import { buildDataset, profile, refineWithAi } from '../lib/importer';
import { guessHeaderRow, readFile, toTable, type RawCell, type RawWorkbook } from '../lib/ingest';
import { fmtInt, fmtLines } from '../lib/format';
import { prepareRefresh } from '../lib/refresh';
import type { DraftDataset } from '../lib/watch';
import { useWatch } from '../lib/watcher';
import { useApp } from '../store';
import { SchemaEditor } from './SchemaEditor';

function cellText(v: RawCell): string {
  if (v === null) return '';
  if (v instanceof Date) return v.toLocaleDateString('fr-CA');
  return String(v);
}

export function ImportWizard({ draft }: { draft?: DraftDataset }) {
  const { addDataset, replaceDatasetData, datasets, setView } = useApp();
  const watch = useWatch();
  /** Fichier lu (pour un brouillon : sa date et sa taille servent de référence au suivi). */
  const [file, setFile] = useState<File | null>(null);
  const [targetId, setTargetId] = useState('');
  const [wb, setWb] = useState<RawWorkbook | null>(null);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [headerRow, setHeaderRow] = useState(0);
  const [name, setName] = useState('');
  const [useAi, setUseAi] = useState(true);
  const [columns, setColumns] = useState<ColumnSchema[] | null>(null);
  const [ambiguous, setAmbiguous] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Modèle de l'IA locale ; l'analyse par IA n'est proposée que s'il y en a une (jamais l'IA infonuagique). */
  const [localModel, setLocalModel] = useState<string | null>(null);

  useEffect(() => {
    void api.capabilities().then((c) => setLocalModel(c.localModel));
  }, []);

  const sheet = wb?.sheets[sheetIdx];
  const table = useMemo(() => (sheet ? toTable(sheet.matrix, headerRow) : null), [sheet, headerRow]);

  async function onFile(f: File, saved?: DraftDataset['saved']) {
    setError(null);
    setColumns(null);
    setBusy('Lecture du fichier…');
    try {
      const book = await readFile(f);
      setFile(f);
      setWb(book);
      const idx = saved && saved.sheetIdx < book.sheets.length ? saved.sheetIdx : 0;
      const hr = saved ? saved.headerRow : guessHeaderRow(book.sheets[idx]?.matrix ?? []);
      setSheetIdx(idx);
      setHeaderRow(hr);
      setName(saved?.name || f.name.replace(/\.[^.]+$/, ''));
      // Schéma déjà vérifié lors d'une visite précédente : repris s'il correspond toujours aux en-têtes du fichier.
      const headers = book.sheets[idx] ? toTable(book.sheets[idx]!.matrix, hr).headers : [];
      if (saved?.columns.length && saved.columns.map((c) => c.name).join('\u0000') === headers.join('\u0000')) {
        setColumns(saved.columns);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  // Brouillon : lecture du fichier dans le dossier surveillé, avec les réglages enregistrés.
  const draftId = draft?.id;
  useEffect(() => {
    if (!draft) return;
    watch
      .draftFile(draft)
      .then((f) => onFile(f, draft.saved))
      .catch((e: Error) => setError(e.message));
    // Relu seulement à l'ouverture du brouillon (ou si son fichier change).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId, draft?.lastModified]);

  // Brouillon : les réglages sont conservés au fil des modifications.
  useEffect(() => {
    if (!draft || !columns) return;
    void watch.saveDraft({ ...draft, saved: { name, sheetIdx, headerRow, columns } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns, name, sheetIdx, headerRow]);

  /** Met à jour un jeu existant avec le fichier du brouillon ; le jeu devient lié à ce fichier. */
  async function updateExisting() {
    const target = datasets.find((d) => d.id === targetId);
    if (!draft || !wb || !file || !target) return;
    setError(null);
    const plan = prepareRefresh(target, wb);
    if (!plan.ok) {
      setError(`Ce fichier ne contient pas toutes les colonnes de « ${target.name} ». Colonnes manquantes : ${plan.missing.join(', ')}.`);
      return;
    }
    const lines = [
      `Remplacer les données de « ${target.name} » (${fmtLines(target.rowCount)}) par celles de ce fichier (${fmtLines(plan.meta.rowCount)}) ?`,
      plan.extra.length ? `\nColonnes ignorées (absentes du schéma) : ${plan.extra.join(', ')}.` : '',
      plan.rejected.length
        ? `\nValeurs non convertibles, qui seront vides :\n${plan.rejected.map((r) => `  ${r.column} : ${fmtInt(r.count)}`).join('\n')}`
        : '',
      '\nLe jeu suivra ensuite ce fichier : ses prochains remplacements mettront les données à jour.',
    ];
    if (!window.confirm(lines.join('\n'))) return;
    setBusy('Mise à jour des données…');
    try {
      await replaceDatasetData(
        { ...plan.meta, watchedFile: { folderId: draft.folderId, path: draft.path, lastModified: file.lastModified, size: file.size } },
        plan.rows,
      );
      await watch.consumeDraft(draft.id);
      setView({ kind: 'dataset', id: target.id });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function analyze() {
    if (!table) return;
    setError(null);
    setNotice(null);
    const heuristics = profile(table);
    setAmbiguous(new Set(heuristics.filter((h) => h.dateAmbiguous).map((h) => h.schema.id)));
    setColumns(heuristics.map((h) => h.schema));
    if (!useAi || !localModel) return;
    setBusy(`Analyse des colonnes par l’IA locale (${localModel})…`);
    try {
      setColumns(await refineWithAi(name, table, heuristics));
    } catch (e) {
      setNotice(`L’analyse par l’IA locale a échoué (${(e as Error).message}). Le typage heuristique est conservé.`);
    } finally {
      setBusy(null);
    }
  }

  async function confirm() {
    if (!table || !columns || !wb) return;
    setBusy('Chargement des données…');
    try {
      const built = buildDataset(name || wb.fileName, wb.fileName, sheet?.name, table, columns);
      const rejected = columns
        .filter((c) => (built.rejected[c.id] ?? 0) > 0)
        .map((c) => `${c.name} : ${fmtInt(built.rejected[c.id]!)}`);
      if (
        rejected.length &&
        !window.confirm(`Certaines valeurs n’ont pas pu être converties et seront vides :\n${rejected.join('\n')}\n\nContinuer ?`)
      ) {
        return;
      }
      if (draft && file) {
        // Jeu publié depuis un brouillon : il reste lié à son fichier.
        const watchedFile = { folderId: draft.folderId, path: draft.path, lastModified: file.lastModified, size: file.size };
        await addDataset({ ...built.meta, watchedFile }, built.rows);
        await watch.consumeDraft(draft.id);
      } else {
        await addDataset(built.meta, built.rows);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="page">
      {draft ? (
        <div className="page-header">
          <h2>Brouillon : {draft.name}</h2>
          <button
            className="danger"
            onClick={async () => {
              if (window.confirm('Supprimer ce brouillon ? Le fichier sera ignoré jusqu’à sa prochaine modification.')) {
                await watch.deleteDraft(draft.id);
                setView({ kind: 'folders' });
              }
            }}
          >
            Supprimer le brouillon
          </button>
        </div>
      ) : (
        <h2>Importer des données</h2>
      )}
      {draft && (
        <p className="muted small">
          Nouveau fichier détecté dans le dossier surveillé « {watch.folders.find((f) => f.id === draft.folderId)?.name} » :{' '}
          {draft.path}. Vérifiez le schéma puis importez-le : le jeu de données restera lié à ce fichier, et ses
          remplacements mettront les données à jour.
        </p>
      )}
      <p className="muted">
        Les données restent dans votre navigateur.{' '}
        {localModel
          ? 'Pour l’analyse des colonnes, les noms et un court échantillon masqué (aucun pour les colonnes sensibles) sont transmis à l’IA locale du réseau interne. '
          : 'L’analyse des colonnes se fait localement (aucune IA locale n’est configurée). '}
        Le chatbot n’envoie au service infonuagique que le schéma : noms, types, rôles et descriptions des colonnes.
      </p>

      {!draft && (
        <input type="file" accept=".xlsx,.xls,.xlsm,.ods,.csv,.tsv,.txt" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
      )}

      {draft && wb && datasets.length > 0 && (
        <section className="card">
          <h4>Ou mettre à jour un jeu existant</h4>
          <p className="muted small">
            Si ce fichier est une nouvelle version d’un jeu de données existant, il peut le mettre à jour (toutes les
            colonnes du jeu doivent y figurer). Le jeu suivra ensuite ce fichier.
          </p>
          <div className="row">
            <select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              <option value="">— choisir un jeu de données —</option>
              {datasets.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <button disabled={!targetId || !!busy} onClick={() => void updateExisting()}>
              Mettre à jour ce jeu
            </button>
          </div>
        </section>
      )}

      {wb && sheet && table && (
        <section className="card">
          <div className="row wrap">
            <label>
              Nom du jeu de données
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            {wb.sheets.length > 1 && (
              <label>
                Onglet
                <select
                  value={sheetIdx}
                  onChange={(e) => {
                    const i = Number(e.target.value);
                    setSheetIdx(i);
                    setHeaderRow(guessHeaderRow(wb.sheets[i]?.matrix ?? []));
                    setColumns(null);
                  }}
                >
                  {wb.sheets.map((s, i) => (
                    <option key={s.name} value={i}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Ligne d’en-tête
              <input
                type="number"
                min={1}
                value={headerRow + 1}
                onChange={(e) => {
                  setHeaderRow(Math.max(0, Number(e.target.value) - 1));
                  setColumns(null);
                }}
              />
            </label>
            {localModel && (
              <label className="inline" title={`Modèle local : ${localModel}`}>
                <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
                Analyse par l’IA locale
              </label>
            )}
          </div>

          <p className="muted small">
            {fmtLines(table.rows.length)} · {table.headers.length} colonnes — aperçu :
          </p>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  {table.headers.map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.slice(0, 5).map((r, i) => (
                  <tr key={i}>
                    {r.map((v, j) => (
                      <td key={j}>{cellText(v)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="actions">
            <button className="primary" disabled={!!busy} onClick={analyze}>
              Analyser les colonnes
            </button>
          </div>
        </section>
      )}

      {busy && <p className="muted">{busy}</p>}
      {error && <p className="error">{error}</p>}
      {notice && <p className="warn">{notice}</p>}

      {columns && (
        <section className="card">
          <h3>Schéma détecté</h3>
          <p className="muted small">
            Vérifiez les types, les formats de date et les rôles avant d’importer. Relisez aussi les descriptions : elles
            sont transmises au service infonuagique avec le schéma et ne doivent contenir aucune donnée réelle. Vous
            pourrez les modifier plus tard sur la page du jeu de données.
          </p>
          <SchemaEditor columns={columns} onChange={setColumns} ambiguousDates={ambiguous} />
          <div className="actions">
            <button className="primary" disabled={!!busy} onClick={confirm}>
              Importer
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
