/**
 * Bac à sable des colonnes calculées en JavaScript.
 *
 * Le code est généré par une IA : il est traité comme non fiable. Il s'exécute dans un Web Worker créé à l'intérieur
 * d'une iframe `sandbox="allow-scripts"` :
 * - origine opaque : aucun accès au stockage de l'application (IndexedDB, localStorage), ni à la page ;
 * - politique de sécurité `default-src 'none'` : aucune requête réseau (fetch, XHR, WebSocket, images…), héritée
 *   par le Worker ;
 * - le Worker tourne hors du fil principal : une boucle infinie ne bloque pas l'application. Au-delà du délai,
 *   l'iframe est supprimée, ce qui arrête son Worker.
 * Seules les valeurs calculées en ressortent.
 */
import type { CellValue } from '../../../shared/types';

export interface SandboxResult {
  values: CellValue[];
  /** Lignes où la fonction a levé une erreur (valeur vide). */
  errorCount: number;
  /** Première erreur rencontrée (type et message), pour la corriger. */
  firstError: string | null;
}

const WORKER_SOURCE = `
self.onmessage = (e) => {
  const { code, rows } = e.data;
  let fn;
  try {
    fn = new Function('row', '"use strict";\\n' + code);
  } catch (err) {
    self.postMessage({ syntaxError: (err && err.name ? err.name + ' : ' : '') + (err && err.message) });
    return;
  }
  const values = new Array(rows.length);
  let errorCount = 0;
  let firstError = null;
  for (let i = 0; i < rows.length; i++) {
    try {
      let v = fn(Object.freeze(rows[i]));
      if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) v = null;
      else if (v instanceof Date) v = Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
      else if (typeof v === 'bigint') v = Number(v);
      else if (v !== null && typeof v === 'object') v = JSON.stringify(v);
      else if (typeof v === 'function' || typeof v === 'symbol') v = null;
      values[i] = v;
    } catch (err) {
      values[i] = null;
      errorCount++;
      if (firstError === null) firstError = (err && err.name ? err.name + ' : ' : '') + String(err && err.message);
    }
  }
  self.postMessage({ values, errorCount, firstError });
};`;

// L'iframe relaie le travail à un Worker (hors du fil principal) et renvoie le résultat.
const FRAME_SOURCE = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:">
<script>
const workerUrl = URL.createObjectURL(new Blob([${JSON.stringify(WORKER_SOURCE)}], { type: 'text/javascript' }));
addEventListener('message', (e) => {
  if (e.source !== parent) return;
  const { id, code, rows } = e.data;
  let worker;
  try {
    worker = new Worker(workerUrl);
  } catch (err) {
    parent.postMessage({ id, failure: 'Bac à sable indisponible : ' + (err && err.message) }, '*');
    return;
  }
  worker.onmessage = (m) => { parent.postMessage({ id, ...m.data }, '*'); worker.terminate(); };
  worker.onerror = (ev) => { parent.postMessage({ id, failure: ev.message || 'Erreur du bac à sable' }, '*'); worker.terminate(); };
  worker.postMessage({ code, rows });
});
parent.postMessage({ ready: true }, '*');
</script>`;

let frame: Promise<HTMLIFrameElement> | null = null;

function getFrame(): Promise<HTMLIFrameElement> {
  frame ??= new Promise((resolve, reject) => {
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', 'allow-scripts');
    el.setAttribute('aria-hidden', 'true');
    el.style.display = 'none';
    el.srcdoc = FRAME_SOURCE;
    const onReady = (e: MessageEvent) => {
      if (e.source !== el.contentWindow || !(e.data as { ready?: boolean })?.ready) return;
      window.removeEventListener('message', onReady);
      resolve(el);
    };
    window.addEventListener('message', onReady);
    setTimeout(() => {
      window.removeEventListener('message', onReady);
      reject(new Error('Le bac à sable JavaScript n’a pas démarré.'));
    }, 10_000);
    document.body.appendChild(el);
  });
  frame.catch(() => (frame = null));
  return frame;
}

/** Supprime l'iframe (et donc son Worker) : utilisé quand un calcul dépasse le délai. */
function resetFrame() {
  void frame?.then((el) => el.remove()).catch(() => undefined);
  frame = null;
}

let nextId = 0;

/**
 * Exécute le corps de fonction `code` pour chaque ligne (objet clé = id de colonne). Le délai croît avec le nombre
 * de lignes ; au-delà, le calcul est abandonné.
 */
export async function runSandboxed(code: string, rows: Record<string, CellValue>[]): Promise<SandboxResult> {
  const el = await getFrame();
  const id = ++nextId;
  const timeoutMs = 10_000 + rows.length / 10;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      resetFrame();
      reject(new Error('Le calcul JavaScript a pris trop de temps (boucle infinie ?) et a été arrêté.'));
    }, timeoutMs);
    function onMessage(e: MessageEvent) {
      const data = e.data as Partial<SandboxResult> & { id?: number; syntaxError?: string; failure?: string };
      if (e.source !== el.contentWindow || data?.id !== id) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      if (data.syntaxError) reject(new Error(`Fonction JavaScript invalide : ${data.syntaxError}`));
      else if (data.failure) reject(new Error(data.failure));
      else resolve({ values: data.values ?? [], errorCount: data.errorCount ?? 0, firstError: data.firstError ?? null });
    }
    window.addEventListener('message', onMessage);
    el.contentWindow!.postMessage({ id, code, rows }, '*');
  });
}
