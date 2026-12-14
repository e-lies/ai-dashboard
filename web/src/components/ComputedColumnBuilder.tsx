/**
 * Création d'une colonne calculée, sous forme de petit chatbot.
 *
 * L'utilisateur donne un nom, un type et décrit le calcul. L'IA infonuagique (schéma seulement, jamais de valeurs)
 * propose une expression SQL — ou, si le SQL ne suffit pas, une fonction JavaScript — ou demande une précision.
 * Chaque proposition est aussitôt appliquée localement à quelques lignes (aperçu) ; l'utilisateur peut demander des
 * modifications, puis valide. Les erreurs d'exécution sont renvoyées à l'IA, expurgées des valeurs des données.
 */
import { nanoid } from 'nanoid';
import { useEffect, useRef, useState } from 'react';
import type { ColumnPlanRequest, ColumnPlanResponse } from '../../../shared/contracts';
import type { ColumnType, DatasetMeta } from '../../../shared/types';
import { api } from '../lib/api';
import { redactDbError, schemaContext } from '../lib/chatThreads';
import { makeComputedColumn, nameProblem } from '../lib/computed';
import { previewComputed, type ComputedPreview } from '../lib/db';
import { fmt, fmtInt, fmtLines } from '../lib/format';
import { tableName } from '../lib/sql';
import { useApp } from '../store';

const TYPES: { value: ColumnType; label: string }[] = [
  { value: 'number', label: 'Nombre' },
  { value: 'integer', label: 'Entier' },
  { value: 'string', label: 'Texte' },
  { value: 'date', label: 'Date' },
  { value: 'boolean', label: 'Booléen' },
];

const MAX_ATTEMPTS = 3;

type Proposal = { kind: 'sql' | 'js'; expression: string };

interface Turn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  proposal?: Proposal;
  preview?: ComputedPreview;
  /** Message produit localement (erreur, aperçu) : jamais renvoyé à l'IA. */
  local?: boolean;
  error?: boolean;
}

/** Historique envoyé à l'IA : les demandes de l'utilisateur et ses propres réponses (phrase et expression), sans données. */
function historyOf(turns: Turn[]): ColumnPlanRequest['history'] {
  return turns
    .filter((t) => !t.local)
    .map((t) => ({
      role: t.role,
      content: t.proposal ? `${t.text}\n(${t.proposal.kind === 'sql' ? 'SQL' : 'JavaScript'} : ${t.proposal.expression})` : t.text,
    }))
    .slice(-20);
}

export function ComputedColumnBuilder({ meta, onClose }: { meta: DatasetMeta; onClose(): void }) {
  const ensureLoaded = useApp((s) => s.ensureLoaded);
  const addComputedColumn = useApp((s) => s.addComputedColumn);
  const [name, setName] = useState('');
  const [type, setType] = useState<ColumnType>('number');
  const [description, setDescription] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const started = turns.length > 0;
  const latest = [...turns].reverse().find((t) => t.proposal && t.preview);
  // Toute nouvelle réponse rend la proposition précédente caduque tant qu'elle n'a pas été prévisualisée.
  const current = turns.at(-1)?.role === 'assistant' && turns.at(-1)?.proposal ? turns.at(-1) : null;
  const nameError = nameProblem(name, meta);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [turns.length]);

  /** Demande une proposition à l'IA, l'applique à l'aperçu, et réessaie (jusqu'à 3 fois) si elle échoue localement. */
  async function ask(request: string) {
    const history = historyOf(turns);
    setTurns((t) => [...t, { id: nanoid(6), role: 'user', text: request }]);
    setError(null);
    setBusy('Génération du calcul…');
    try {
      await ensureLoaded(meta.id);
      let previousError: ColumnPlanRequest['previousError'] = null;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const plan: ColumnPlanResponse = await api.columnPlan({
          table: tableName(meta.id),
          columns: schemaContext(meta),
          datasetDescription: meta.description?.trim() || null,
          target: { name: name.trim(), type },
          history,
          request,
          previousError,
        });
        if (plan.kind === 'clarify' || plan.kind === 'unanswerable' || !plan.expression) {
          setTurns((t) => [...t, { id: nanoid(6), role: 'assistant', text: plan.message, error: plan.kind === 'unanswerable' }]);
          return;
        }
        const proposal: Proposal = { kind: plan.kind, expression: plan.expression };
        setBusy('Calcul de l’aperçu…');
        try {
          const preview = await previewComputed(meta, proposal, { name: name.trim(), type });
          if (proposal.kind === 'js' && preview.checked > 0 && preview.failed === preview.checked) {
            throw new Error(`La fonction échoue sur toutes les lignes : ${preview.firstError ?? 'erreur inconnue'}`);
          }
          setTurns((t) => [...t, { id: nanoid(6), role: 'assistant', text: plan.message, proposal, preview }]);
          return;
        } catch (e) {
          // Les messages d'erreur peuvent citer des valeurs des données : elles sont retirées avant l'envoi.
          previousError = { kind: proposal.kind, expression: proposal.expression, error: redactDbError((e as Error).message) };
          if (attempt === MAX_ATTEMPTS - 1) {
            setTurns((t) => [
              ...t,
              { id: nanoid(6), role: 'assistant', text: plan.message, proposal },
              { id: nanoid(6), role: 'assistant', text: `Ce calcul ne s’exécute pas : ${(e as Error).message}`, local: true, error: true },
            ]);
          }
          setBusy('Correction du calcul…');
        }
      }
    } catch (e) {
      setTurns((t) => [...t, { id: nanoid(6), role: 'assistant', text: (e as Error).message, local: true, error: true }]);
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (!current?.proposal || nameError) return;
    setBusy('Calcul de la colonne sur toutes les lignes…');
    setError(null);
    try {
      const prompt = turns.filter((t) => t.role === 'user').map((t) => t.text).join('\n');
      await addComputedColumn(
        meta.id,
        makeComputedColumn(meta, {
          name,
          type,
          description,
          computed: { ...current.proposal, prompt, createdAt: new Date().toISOString() },
        }),
      );
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card computed-builder">
      <div className="page-header">
        <h4>Nouvelle colonne calculée</h4>
        <button className="icon" title="Fermer" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="hint">
        Décrivez le calcul à partir des colonnes existantes. L’IA ne reçoit que le schéma (noms, types et descriptions des
        colonnes) et votre demande, jamais les données ; l’aperçu est calculé dans votre navigateur.
      </p>

      <div className="computed-fields">
        <label>
          Nom
          <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Type
          <select value={type} disabled={started} onChange={(e) => setType(e.target.value as ColumnType)}>
            {TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {name.trim() && nameError && <p className="error small">{nameError}</p>}

      {!started ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!nameError && description.trim()) void ask(description.trim());
          }}
        >
          <label>
            Description du calcul
            <textarea
              rows={3}
              maxLength={2000}
              value={description}
              placeholder="Ex. : montant avant taxes, soit le montant divisé par 1,14975, arrondi au cent"
              onChange={(e) => setDescription(e.target.value)}
            />
            <span className="hint">
              Elle devient aussi la description de la colonne pour le chatbot : n’y mettez aucune donnée réelle ni
              renseignement personnel.
            </span>
          </label>
          <div className="actions">
            <button type="button" onClick={onClose}>
              Annuler
            </button>
            <button className="primary" disabled={!!busy || !!nameError || !description.trim()}>
              Générer le calcul
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="computed-turns">
            {turns.map((t) => (
              <div key={t.id} className={`msg ${t.role}${t.error ? ' error' : ''}`}>
                <div className="msg-text">{t.text}</div>
                {t.proposal && (
                  <details open={t === latest}>
                    <summary>{t.proposal.kind === 'sql' ? 'Expression SQL' : 'Fonction JavaScript (bac à sable)'}</summary>
                    <pre className="sql">{t.proposal.expression}</pre>
                  </details>
                )}
                {t.preview && t === latest && <PreviewTable preview={t.preview} kind={t.proposal!.kind} />}
              </div>
            ))}
            {busy && <p className="muted small">{busy}</p>}
            <div ref={endRef} />
          </div>

          <form
            className="chat-input"
            onSubmit={(e) => {
              e.preventDefault();
              const text = input.trim();
              if (!text || busy) return;
              setInput('');
              void ask(text);
            }}
          >
            <input
              value={input}
              placeholder={current ? 'Demander une modification…' : 'Répondre ou préciser…'}
              onChange={(e) => setInput(e.target.value)}
            />
            <button disabled={!!busy || !input.trim()}>Envoyer</button>
          </form>

          {/* Le calcul a pu changer au fil de la discussion : la description enregistrée reste modifiable. */}
          <label>
            Description de la colonne
            <textarea rows={2} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />
            <span className="hint">
              Transmise au chatbot avec le schéma : n’y mettez aucune donnée réelle ni renseignement personnel.
            </span>
          </label>

          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <button onClick={onClose}>Annuler</button>
            <button
              className="primary"
              disabled={!!busy || !current?.preview || !!nameError}
              title={current?.preview ? 'Ajouter la colonne au jeu de données' : 'Aucun calcul valide à enregistrer'}
              onClick={() => void save()}
            >
              Enregistrer la colonne
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function PreviewTable({ preview, kind }: { preview: ComputedPreview; kind: 'sql' | 'js' }) {
  const scope = preview.checked < preview.total ? `sur les ${fmtInt(preview.checked)} premières lignes` : `sur ${fmtLines(preview.total)}`;
  return (
    <div className="computed-preview">
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              {preview.columns.map((c) => (
                <th key={c.key} className={c.key === '__value' ? 'computed-col' : undefined}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.rows.map((r, i) => (
              <tr key={i}>
                {preview.columns.map((c) => (
                  <td key={c.key} className={c.key === '__value' ? 'computed-col' : undefined}>
                    {r[c.key] === null || r[c.key] === undefined ? <span className="muted">(vide)</span> : fmt(r[c.key]!)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Aperçu des premières lignes. {fmtInt(preview.empty)} valeur{preview.empty > 1 ? 's' : ''} vide
        {preview.empty > 1 ? 's' : ''} {scope}.
        {preview.unconverted > 0 &&
          ` Attention : ${fmtInt(preview.unconverted)} valeur${preview.unconverted > 1 ? 's ne sont' : ' n’est'} pas du type demandé et ${preview.unconverted > 1 ? 'seront vides' : 'sera vide'}.`}
        {kind === 'js' &&
          preview.failed > 0 &&
          ` La fonction a échoué sur ${fmtLines(preview.failed)} (${preview.firstError ?? 'erreur'}) : ces valeurs seront vides.`}
      </p>
    </div>
  );
}
