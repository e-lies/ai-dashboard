/**
 * Dossiers surveillés : ajout, autorisations, brouillons, mises à jour en attente et journal.
 */
import { useState } from 'react';
import { fmtLines } from '../lib/format';
import { SCAN_INTERVAL_MS, useWatch } from '../lib/watcher';
import type { WatchEventKind } from '../lib/watch';
import { useApp } from '../store';

const KIND_LABEL: Record<WatchEventKind, string> = {
  updated: 'Mise à jour',
  draft: 'Brouillon',
  pending: 'À valider',
  refused: 'Refusée',
  missing: 'Introuvable',
  error: 'Erreur',
  access: 'Accès',
};

const when = (iso?: string) =>
  iso ? new Date(iso).toLocaleString('fr-CA', { dateStyle: 'short', timeStyle: 'short' }) : 'jamais';

export function FoldersView() {
  const w = useWatch();
  const { datasets, setView } = useApp();
  const [recursive, setRecursive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pending = w.pending.filter((p) => datasets.some((d) => d.id === p.datasetId));

  const guard = (fn: () => Promise<void>) => () => {
    setError(null);
    fn().catch((e: Error) => setError(e.message));
  };

  return (
    <div className="page">
      <h2>Dossiers surveillés</h2>
      <p className="muted">
        L’application parcourt ces dossiers{' '}
        {SCAN_INTERVAL_MS === 60_000 ? 'chaque minute' : `toutes les ${Math.round(SCAN_INTERVAL_MS / 60_000)} minutes`} tant
        qu’elle est ouverte, et
        à chaque retour sur l’onglet. Un fichier lié à un jeu de données qui est remplacé met ses données à jour ; un
        nouveau fichier crée un brouillon à vérifier. Les fichiers sont lus par votre navigateur et ne transitent par
        aucun serveur.
      </p>

      {!w.supported && (
        <p className="warn" role="alert">
          Ce navigateur ne permet pas de surveiller des dossiers. Utilisez Chrome ou Edge.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <section className="card">
        <div className="page-header">
          <h4>Dossiers</h4>
          <div className="row">
            <label className="inline small">
              <input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} />
              Inclure les sous-dossiers
            </label>
            <button className="primary" disabled={!w.supported} onClick={guard(() => w.addFolder(recursive))}>
              + Ajouter un dossier
            </button>
            <button disabled={w.scanning || !w.folders.length} onClick={guard(() => w.scanAll())}>
              {w.scanning ? 'Analyse en cours…' : 'Analyser maintenant'}
            </button>
          </div>
        </div>
        {w.folders.length === 0 ? (
          <p className="muted small">Aucun dossier surveillé.</p>
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>Dossier</th>
                <th>Sous-dossiers</th>
                <th>Accès</th>
                <th>Dernière analyse</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {w.folders.map((f) => {
                const access = w.access[f.id];
                return (
                  <tr key={f.id}>
                    <td>
                      <strong>{f.name}</strong>
                    </td>
                    <td>{f.recursive ? 'Oui' : 'Non'}</td>
                    <td>
                      {access === 'granted' ? (
                        <span className="success">Autorisé</span>
                      ) : (
                        <button className="link" onClick={guard(() => w.requestAccess(f.id))}>
                          Autoriser l’accès
                        </button>
                      )}
                    </td>
                    <td className="small">{when(f.lastScanAt)}</td>
                    <td>
                      <button
                        className="link danger-text"
                        onClick={guard(async () => {
                          if (
                            window.confirm(
                              `Ne plus surveiller « ${f.name} » ? Ses brouillons seront supprimés et les jeux de données ` +
                                'liés à ses fichiers ne seront plus mis à jour (leurs données sont conservées).',
                            )
                          ) {
                            await w.removeFolder(f.id);
                          }
                        })}
                      >
                        Retirer
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {w.folders.some((f) => w.access[f.id] !== 'granted') && (
          <p className="hint">
            Le navigateur redemande l’autorisation de lire chaque dossier à chaque session : cliquez sur « Autoriser
            l’accès ».
          </p>
        )}
      </section>

      <section className="card">
        <h4>Brouillons ({w.drafts.length})</h4>
        {w.drafts.length === 0 ? (
          <p className="muted small">Aucun nouveau fichier en attente.</p>
        ) : (
          <ul className="plain-list">
            {w.drafts.map((d) => (
              <li key={d.id} className="row">
                <button className="link" onClick={() => setView({ kind: 'draft', id: d.id })}>
                  {d.name}
                </button>
                <span className="muted small">
                  {w.folders.find((f) => f.id === d.folderId)?.name} / {d.path} · détecté le {when(d.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {pending.length > 0 && (
        <section className="card">
          <h4>Mises à jour à valider ({pending.length})</h4>
          <ul className="plain-list">
            {pending.map((p) => (
              <li key={p.datasetId} className="row">
                <button className="link" onClick={() => setView({ kind: 'dataset', id: p.datasetId })}>
                  {datasets.find((d) => d.id === p.datasetId)?.name}
                </button>
                <span className="muted small">
                  {fmtLines(p.rowCount)} · {p.path}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card">
        <h4>Journal</h4>
        {w.events.length === 0 ? (
          <p className="muted small">Aucun événement.</p>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 360 }}>
            <table className="data">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Fichier</th>
                  <th>Détail</th>
                </tr>
              </thead>
              <tbody>
                {w.events.slice(0, 100).map((e) => (
                  <tr key={e.id}>
                    <td className="small">{when(e.at)}</td>
                    <td className={`small event-${e.kind}`}>{KIND_LABEL[e.kind]}</td>
                    <td className="small">
                      {e.folderName}
                      {e.path ? ` / ${e.path}` : ''}
                    </td>
                    <td className="small">{e.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
