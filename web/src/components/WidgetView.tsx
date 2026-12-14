import { useEffect, useState } from 'react';
import type { DatasetMeta, Filter, QueryResult, SortSpec, WidgetSpec } from '../../../shared/types';
import { ensureDashboardView, runSpec, runUntrustedSql } from '../lib/db';
import { dashboardViewName } from '../lib/sql';
import { widgetIssues } from '../lib/validity';
import { useApp } from '../store';
import { ResultView } from './ResultView';

interface Props {
  widget: WidgetSpec;
  meta: DatasetMeta;
  globalFilters?: Filter[];
  height?: number;
  showSql?: boolean;
  /** Dashboard hôte : les widgets SQL qui interrogent sa vue filtrée suivent ses filtres. */
  dashboardId?: string;
  /**
   * Fourni par l'éditeur de widget : le tri choisi en cliquant sur un en-tête devient le tri enregistré du widget.
   * Sans lui (dashboard), le tri choisi ne vaut que pour l'affichage en cours.
   */
  onSortChange?(sort: SortSpec | null): void;
}

export function WidgetView({ widget, meta, globalFilters = [], height, showSql, dashboardId, onSortChange }: Props) {
  const viewName = dashboardId ? dashboardViewName(dashboardId) : null;
  const usesView = !!(widget.sql && viewName && widget.sql.includes(viewName));
  const dataVersion = useApp((s) => s.dataVersion);
  const ensureLoaded = useApp((s) => s.ensureLoaded);
  const [state, setState] = useState<{ result?: QueryResult; error?: string; loading: boolean }>({ loading: true });

  // Tri des tableaux définis par spec : appliqué par DuckDB, donc sur toutes les données et non sur les lignes affichées.
  // Les widgets SQL (réponses du chatbot) sont triés sur leur résultat, dans ResultView.
  const savedSort = widget.query.sort?.[0] ?? null;
  const savedSortKey = JSON.stringify(savedSort);
  const [localSort, setLocalSort] = useState<SortSpec | null>(savedSort);
  useEffect(() => setLocalSort(savedSort), [savedSortKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const specTable = widget.kind === 'table' && !widget.sql;
  const sort = onSortChange ? savedSort : localSort;
  const query = specTable ? { ...widget.query, sort: sort ? [sort] : undefined } : widget.query;
  const changeSort = (s: SortSpec | null) => (onSortChange ? onSortChange(s) : setLocalSort(s));

  // Widget qui ne correspond plus au schéma (colonne supprimée, type modifié…) : il n'est pas calculé.
  const issues = widgetIssues(widget, meta);

  // La spec est sérialisée pour ne relancer la requête que si elle change réellement.
  const key = JSON.stringify([query, widget.sql, globalFilters, dataVersion, issues]);

  useEffect(() => {
    if (issues.length) return;
    let cancelled = false;
    setState((s) => ({ ...s, loading: true }));
    (async () => {
      try {
        await ensureLoaded(meta.id);
        if (usesView) await ensureDashboardView(dashboardId!, meta, globalFilters);
        const result = widget.sql
          ? await runUntrustedSql(widget.sql)
          : await runSpec(query, meta, globalFilters);
        if (!cancelled) setState({ result, loading: false });
      } catch (e) {
        if (!cancelled) setState({ error: (e as Error).message, loading: false });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, meta]);

  if (issues.length) {
    return (
      <div className="obsolete" role="status">
        <strong>Widget obsolète</strong> : le schéma du jeu de données a changé.
        <ul>
          {issues.map((i) => (
            <li key={i}>{i.charAt(0).toUpperCase() + i.slice(1)}.</li>
          ))}
        </ul>
        <span className="small">Modifiez-le (✎) ou retirez-le (×).</span>
      </div>
    );
  }
  if (state.error) return <p className="error">{state.error}</p>;
  if (!state.result) return <p className="muted">Calcul en cours…</p>;

  return (
    <div className={state.loading ? 'loading' : undefined}>
      <ResultView
        kind={widget.kind}
        result={state.result}
        nDims={widget.sql ? undefined : widget.query.groupBy.length}
        height={height}
        fill
        subtitle={widget.subtitle}
        suffix={widget.suffix}
        {...(specTable ? { sort, onSort: changeSort } : {})}
      />
      {state.result.truncated && (
        <p className="hint">
          Seuls les {widget.query.groupLimit ?? 10} groupes principaux sont affichés.
        </p>
      )}
      {widget.sql && !usesView && globalFilters.length > 0 && (
        <p className="hint">Les filtres du dashboard ne s’appliquent pas à ce widget (requête du chatbot).</p>
      )}
      {showSql && (
        <details>
          <summary>SQL</summary>
          <pre className="sql">{state.result.sql}</pre>
        </details>
      )}
    </div>
  );
}
