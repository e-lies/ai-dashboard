# TQ Dashboard

Outil de reporting : on téléverse un fichier Excel ou CSV, le schéma est détecté (heuristique, puis IA locale facultative), on construit des widgets (tableau, tarte, colonnes, timeline, indicateur) qu'on regroupe dans des dashboards, et un chatbot répond aux questions sur les données.

## Démarrage

```bash
npm install
cp .env.example .env   # renseigner ANTHROPIC_API_KEY, et LOCAL_LLM_URL / LOCAL_LLM_MODEL pour l'IA locale
npm run dev            # Vite (5176, fixe) + proxy API (8787)
npm test
```

### Avec pm2

pm2 fait tourner la version compilée en continu et la relance en cas d'arrêt. Il s'installe une fois, globalement : `npm install -g pm2`.

```bash
npm run pm2:start    # compile, puis démarre (ou redémarre) l'API et l'interface
npm run pm2:logs     # journaux des deux processus
npm run pm2:stop     # arrête sans retirer de pm2
npm run pm2:delete   # retire les deux processus de pm2
```

La configuration est dans `ecosystem.config.cjs`. On y trouve deux processus :

- `tq-dashboard-api` : l'API, lancée par Node avec le chargeur tsx, sans rechargement à chaud.
- `tq-dashboard-web` : `vite preview`, qui sert `dist/` et redirige `/api` vers l'API.

L'interface utilise le même port et le même hôte qu'en développement (`WEB_PORT`, 5176). Elle retrouve donc les mêmes données dans le navigateur. Pour la même raison, `npm run dev` et pm2 ne peuvent pas tourner en même temps : le second refuse de démarrer, car le port est pris.

Après une modification du code, relancez `npm run pm2:start` pour recompiler et redémarrer. Une modification du `.env` demande aussi ce redémarrage.

Pour un redémarrage automatique avec Windows, enregistrez la liste des processus avec `pm2 save`. Faites ensuite exécuter `pm2 resurrect` à l'ouverture de session, par exemple dans le Planificateur de tâches. La commande `pm2 startup` ne fonctionne pas sous Windows.

## Architecture

```
web/src/lib/ingest.ts    Lecture xlsx (SheetJS) / csv (PapaParse, UTF-8 ou Windows-1252), ligne d'en-tête
web/src/lib/profile.ts   Typage heuristique, rôles, masquage des renseignements personnels, statistiques
web/src/lib/dates.ts     Format source (ex. DD/MM/YYYY) → regex → AAAA-MM-JJ
web/src/lib/importer.ts  Orchestration : heuristique → IA locale (facultative) → normalisation
web/src/lib/sql.ts       QuerySpec → SQL DuckDB ; validation du SQL du chatbot
web/src/lib/db.ts        DuckDB-WASM (Web Worker) : chargement et exécution
web/src/lib/storage.ts   IndexedDB : jeux de données et dashboards
web/src/store.ts         État Zustand (métadonnées et specs seulement)
server/                  Proxy LLM (Fastify) : Claude pour le SQL, Ollama (server/llm/ollama.ts) pour le reste
shared/                  Types et contrats Zod communs
```

Un widget est une **spécification** (`WidgetSpec` → `QuerySpec`), jamais des données. Les lignes vivent dans DuckDB et IndexedDB, pas dans React.

## Règles de calcul

- **Nulls** : ils forment un groupe « (vide) » ; « Nombre de lignes » les inclut ; « Nombre de vides » les compte ; somme, moyenne, min et max les ignorent (standard SQL). « ≠ » et « hors de » conservent les nulls.
- **Groupes** : chaque dimension catégorielle est limitée à N groupes (10 par défaut), classés selon la première mesure, sans catégorie « Autres ». L'axe temporel n'est jamais tronqué.
- **Tableaux** : un widget tableau accepte jusqu'à 6 regroupements (un graphique : 2, axe et série ; une tarte : 1). Chaque en-tête de colonne est triable (croissant, décroissant, puis ordre par défaut), les valeurs vides restant à la fin. Pour un tableau défini dans l'éditeur, le tri est fait par DuckDB sur toutes les données ; cliquer dans l'aperçu de l'éditeur définit le tri enregistré, alors que sur le dashboard le tri ne vaut que pour l'affichage en cours. Les tableaux issus du chatbot sont triés sur leur résultat affiché.
- **Dates** : normalisées en AAAA-MM-JJ à l'import ; ambiguïté jour/mois résolue par l'IA locale si elle est configurée, sinon jour en premier et colonne signalée pour vérification.
- **Portée du chatbot** : sur un dashboard, le chat interroge la vue DuckDB `dash_<id>`, soit le jeu restreint par les filtres du dashboard (recréée quand ils changent). Le LLM apprend quelles colonnes sont filtrées et par quel opérateur, sans les valeurs. Les réponses épinglées interrogent la même vue et suivent donc les filtres. Sur la page d'un jeu de données, le chat interroge la table complète, sans filtre.
- **Réponses épinglées** : un widget épinglé garde la requête SQL du chatbot. Son titre, sa largeur et sa hauteur (et, pour un indicateur, son sous-titre et son unité) sont modifiables, mais pas son type ni sa requête. Cliquer sur son titre ouvre le chat sur la discussion et le message d'origine, mis en évidence : pour garder ce lien, épingler enregistre la discussion (sous un nom par défaut si elle ne l'était pas). Les widgets épinglés avant ce lien retrouvent leur message par son SQL, si la discussion a été enregistrée. Le lien est local au navigateur et n'est pas exporté.
- **Valeurs demandées au chatbot** : l'IA déclare les valeurs texte filtrées par son SQL (`literals`). Le navigateur vérifie qu'elles existent (`web/src/lib/valueMatch.ts`). Une valeur absente mais identique aux accents et à la casse près, ou très proche sans concurrente, est corrigée automatiquement (remplacement dans le SQL, sans appel à l'IA) et signalée. Sinon, les valeurs proches (Jaro-Winkler, Levenshtein, inclusion de mot, dans `web/src/lib/fuzzy.ts`) sont proposées en boutons lorsque le résultat est vide. Les valeurs réelles ne sont jamais envoyées à l'IA infonuagique : si le littéral ne peut pas être remplacé dans le SQL, l'utilisateur est invité à reformuler avec la valeur existante.
- **Réponses de Claude sans SQL** : si la question est ambiguë mais qu'une précision suffirait, Claude pose une question de précision ; la réponse de l'utilisateur repart avec cet échange dans l'historique. Si aucune précision ne permettrait de répondre avec les colonnes disponibles (information absente, question sans rapport), Claude l'indique (`kind=unanswerable`) en expliquant ce qui manque, et propose si possible une question voisine, posable d'un clic. Dans les deux cas, aucune requête n'est exécutée et l'IA locale n'est pas appelée.
- **Discussions du chatbot** : sur un dashboard, une discussion n'est enregistrée que sur demande (bouton « Enregistrer », avec un nom proposé à partir de la première question). Une fois enregistrée, elle n'est mise à jour que sur un nouvel « Enregistrer » ; les modifications en attente sont signalées et une confirmation est demandée avant de quitter la discussion. Une discussion reprise renvoie ses derniers échanges à l'IA infonuagique comme contexte (questions, phrases et SQL qu'elle a produits, sans les résultats ni les réponses rédigées localement), les nouvelles questions suivent les filtres actuels du dashboard, et les résultats déjà affichés restent tels qu'enregistrés. Elles sont stockées dans IndexedDB (`thread:<dashboard>:<id>`, avec les résultats affichés) et supprimées avec leur dashboard. Elles ne sont pas incluses dans l'export de dashboard. Le chat de la page d'un jeu de données n'en enregistre pas. Chaque résultat garde la date de son calcul et les filtres en vigueur : si les données ont été mises à jour depuis, ou si les filtres ont changé, un avertissement propose **Actualiser les résultats**. Le SQL enregistré (déjà validé et corrigé localement) est alors réexécuté sur les données et les filtres actuels, sans appel à l'IA infonuagique ; l'IA locale, si elle est configurée, rédige de nouveau la réponse. L'actualisation n'est enregistrée qu'au prochain « Enregistrer ».

## Données et IA

Deux IA, deux niveaux de confiance. Les lignes ne quittent jamais le navigateur.

| Tâche | IA | Ce qu'elle reçoit |
|---|---|---|
| Génération du SQL du chatbot (`/api/chat/plan`) | Infonuagique (Claude, `LLM_MODEL`) | La question, le schéma (id, nom, type, rôle, description), les filtres actifs sans leurs valeurs, l'historique limité aux questions et à ce qu'elle a produit |
| Analyse des colonnes à l'import (`/api/infer-types`) | Locale (Ollama, `LOCAL_LLM_MODEL`) | Noms de colonnes, et 12 valeurs par colonne, masquées (courriels, téléphones, codes postaux, NAS) ; aucune pour les colonnes sensibles |
| Rédaction de la réponse du chatbot (`/api/chat/answer`) | Locale | La question, le SQL, le résultat (50 lignes au plus), les filtres avec leurs valeurs |

- Les routes `/api/infer-types` et `/api/chat/answer` n'utilisent que l'IA locale : sans elle, elles répondent 503 et ne sont jamais redirigées vers l'IA infonuagique. L'interface ne les appelle que si `/api/capabilities` annonce une IA locale. Sans IA locale, l'import reste heuristique et le chat affiche le résultat sous la phrase de présentation du SQL ; si l'IA locale ne répond pas, même repli, avec une note.
- Le contrat de `/api/chat/plan` est strict (`shared/contracts.ts`) : le serveur refuse tout champ supplémentaire, comme des statistiques ou un résultat. Les corrections de valeurs se font dans le navigateur ; le SQL corrigé, les valeurs choisies parmi les suggestions et les réponses rédigées localement ne sont pas renvoyés à l'IA infonuagique. Les messages d'erreur de DuckDB transmis pour corriger une requête sont expurgés des valeurs citées.
- Les descriptions de colonnes, proposées par l'IA locale à l'import (consigne : ne citer aucune valeur) et modifiables dans l'éditeur de schéma, sont transmises telles quelles à l'IA infonuagique : à relire, elles ne doivent contenir aucune donnée réelle. Ce que l'utilisateur tape dans ses questions est aussi transmis tel quel.
- Le SQL généré est traité comme non fiable : une seule requête SELECT, aucune fonction de lecture de fichier ni URL, exécution enveloppée et plafonnée.
- IA locale sur un Mac : Ollama doit écouter sur le réseau (`OLLAMA_HOST=0.0.0.0`), et `LOCAL_LLM_URL` pointe vers ce Mac (ex. `http://<adresse-du-mac>:11434`). Le trafic reste sur le réseau interne mais n'est pas chiffré (HTTP).

## Persistance

Les jeux de données et les dashboards sont enregistrés dans IndexedDB, dans le navigateur. IndexedDB est propre à chaque origine : `http://localhost:5176` et `http://localhost:5173` sont deux bases distinctes, tout comme `localhost` et `127.0.0.1`, ou deux navigateurs ou profils différents. Le port de l'interface est donc fixe (`WEB_PORT`, 5176 par défaut) et strict : si le port est occupé, Vite s'arrête au lieu d'en prendre un autre. Une fenêtre de navigation privée efface ses données à la fermeture.

## Mise à jour des données

Le bouton **Mettre à jour les données**, sur la page d'un jeu de données, remplace toutes ses lignes par celles d'un nouveau fichier (Excel ou CSV), sans changer le schéma : ids, types, formats de date, rôles, descriptions et colonnes sensibles sont conservés, si bien que les dashboards, filtres et widgets restent valides et sont recalculés (`web/src/lib/refresh.ts`).

- Le fichier n'est accepté que si **toutes les colonnes du schéma** y figurent, retrouvées par leur nom (à la casse, aux accents et aux espaces près), dans n'importe quel ordre. Sinon, la mise à jour est refusée et les colonnes manquantes sont nommées. Les colonnes en trop sont ignorées.
- L'onglet d'origine est cherché en premier, puis les autres ; la ligne d'en-tête est cherchée dans les 20 premières lignes.
- Les valeurs sont converties selon le schéma actuel ; celles qui ne peuvent pas l'être deviennent vides. Une confirmation résume le nombre de lignes, les colonnes ignorées et les valeurs non convertibles avant le remplacement, qui est irréversible.
- Les statistiques des colonnes sont recalculées, et les valeurs proposées dans les filtres et vérifiées par le chatbot sont rafraîchies.

## Description et modification du schéma

**Description du jeu de données** : sur la page d'un jeu, un champ libre décrit le jeu (contexte métier, sens des colonnes, règles). Elle est transmise à l'IA avec le schéma, pour le chatbot et les colonnes calculées, comme contexte : elle ne change pas les règles de l'IA. Comme les descriptions de colonnes, elle ne doit contenir aucune donnée réelle.

**Modifier le schéma** (bouton sous le schéma, à côté de « + Colonne calculée ») permet de renommer des colonnes, d'en changer le type, le format de date, le rôle ou la description, ou d'en supprimer, avec un aperçu des conséquences avant d'appliquer (`web/src/lib/schemaChange.ts`) :

- les ids des colonnes ne changent jamais, et ceux des colonnes supprimées ne sont jamais réutilisés ;
- un renommage n'a aucun effet sur les dashboards ; l'en-tête d'origine est retenu, pour retrouver la colonne dans les prochains fichiers (sous l'un ou l'autre nom) ;
- un changement de type convertit les valeurs déjà chargées ; celles qui ne se convertissent pas deviennent vides (leur nombre est indiqué avant d'appliquer) ;
- **+ Colonnes depuis un fichier** ajoute des colonnes absentes du schéma (type détecté automatiquement) : le fichier doit contenir toutes les colonnes actuelles, et ses lignes remplacent les lignes actuelles.

Une colonne supprimée peut être **restaurée** depuis l'éditeur (section « Colonnes supprimées ») : ses valeurs sont conservées à part dans IndexedDB, et elle reprend sa place et son id d'origine, ce qui rend de nouveau valides les widgets et filtres qui l'utilisaient. C'est possible tant que les lignes n'ont pas été remplacées par un nouveau fichier ; ensuite, ou pour une colonne supprimée avant cette fonction, « + Colonnes depuis un fichier » la reconnaît par son nom et la restaure de même, avec les valeurs du fichier.

Les dashboards ne sont jamais modifiés automatiquement (`web/src/lib/validity.ts`). Un widget qui utilise une colonne supprimée, ou dont le type ne convient plus (ex. une somme sur une colonne devenue texte), est marqué **obsolète** : il n'est plus calculé et explique pourquoi. Un filtre de dashboard qui ne correspond plus est **ignoré** dans les calculs et signalé, avec un bouton pour le retirer. Un bandeau en haut du dashboard en fait le compte. Les widgets du chatbot dont la requête utilise une colonne dont le type change sont signalés « à vérifier » dans l'aperçu.

**Cloner** crée une copie indépendante d'un jeu (schéma, colonnes calculées, description et lignes), sans ses dashboards ni son lien avec un dossier surveillé, pour expérimenter un autre schéma sans toucher à l'original.

## Colonnes calculées

Sur la page d'un jeu de données, **+ Colonne calculée** ouvre un petit chatbot : on donne un nom, un type et on décrit le calcul. L'IA infonuagique (route `/api/column/plan`) ne reçoit que le schéma (noms, types, rôles et descriptions des colonnes) et la demande, jamais de valeurs. Elle répond par :

- une **expression SQL** DuckDB évaluée pour chaque ligne (fonctions de fenêtre permises : part du total, rang, cumul…), à privilégier ;
- ou, si le SQL ne suffit pas, le corps d'une **fonction JavaScript** `(row) => valeur` ;
- ou une question de précision, ou l'explication d'un calcul impossible.

Chaque proposition est aussitôt appliquée localement à quelques lignes (aperçu), avec le nombre de valeurs vides ou non convertibles au type demandé ; on peut demander des modifications, puis enregistrer. Une expression qui échoue est renvoyée à l'IA avec le message d'erreur, expurgé des valeurs, jusqu'à trois essais. La colonne n'est enregistrée qu'après avoir été calculée sur toutes les lignes.

Les valeurs ne sont pas stockées : les colonnes calculées sont recalculées, dans leur ordre de création, à chaque chargement et à chaque mise à jour des données (le nouveau fichier n'a pas à les contenir). Un calcul qui échoue au chargement donne une colonne vide, signalée dans le schéma. Une colonne calculée ne peut être supprimée que si aucun widget, filtre ou autre colonne calculée ne l'utilise (`web/src/lib/computed.ts`).

Les fonctions JavaScript, générées par une IA, s'exécutent dans un **bac à sable** (`web/src/lib/sandbox.ts`) : un Web Worker dans une iframe `sandbox="allow-scripts"` à origine opaque, avec une politique de sécurité `default-src 'none'`. Elles n'ont accès ni au réseau, ni au stockage de l'application, ni à la page ; une boucle infinie est arrêtée après un délai sans bloquer l'application.

## Dossiers surveillés

La page **Dossiers surveillés** permet d'ajouter des dossiers (avec ou sans sous-dossiers) que l'application parcourt chaque minute tant qu'elle est ouverte et visible, ainsi qu'à chaque retour sur l'onglet (`web/src/lib/watch.ts`, `web/src/lib/watcher.ts`). Les fichiers sont lus par le navigateur (API d'accès aux fichiers de **Chrome et Edge** ; Firefox n'est pas pris en charge) et ne transitent par aucun serveur.

- **Nouveau fichier** (Excel ou CSV, hors fichiers temporaires `~$…`) : un **brouillon** apparaît dans la barre latérale. Il s'ouvre dans l'assistant d'import ; les réglages (onglet, ligne d'en-tête, schéma, nom) sont conservés d'une visite à l'autre. Une fois importé, le jeu de données reste lié à son fichier. Le brouillon peut aussi servir à mettre à jour un jeu existant, qui suit alors ce fichier. Un brouillon supprimé est ignoré jusqu'à la prochaine modification du fichier ; un brouillon dont le fichier disparaît est retiré.
- **Fichier lié remplacé** : la mise à jour des données (voir ci-dessus) est appliquée **automatiquement** si toutes les colonnes du schéma sont présentes et qu'aucune valeur n'est rejetée. Avec des valeurs non convertibles, ou un fichier sans ligne, elle **attend une validation** sur la page du jeu. S'il manque des colonnes, elle est **refusée**. Chaque version d'un fichier n'est traitée qu'une fois.
- **Fichier lié disparu** : le jeu et ses données sont conservés, et marqués « source introuvable » jusqu'au retour du fichier. « Ne plus suivre » détache un jeu de son fichier.
- Un fichier modifié depuis moins de 5 secondes est laissé pour l'analyse suivante (copie en cours). Le parcours est plafonné à 2 000 fichiers et 6 niveaux de sous-dossiers.
- Le navigateur conserve les dossiers choisis, mais redemande l'autorisation de les lire à chaque session : un clic sur « Autoriser l'accès » suffit. Un badge dans la barre latérale signale les brouillons, les mises à jour à valider et les autorisations manquantes. Un journal garde les 200 derniers événements.
- La surveillance ne fonctionne que pendant que l'application est ouverte : les changements survenus entre-temps sont traités à la réouverture. Chaque utilisateur surveille ses propres dossiers, pour ses propres données.

## Disposition des widgets

Un widget se déplace en le faisant glisser par sa poignée ⠿ (à gauche de son titre) et se dépose à la place du widget survolé, encadré en bleu ; les autres ne bougent qu'au dépôt. Sa largeur (1 à 4 colonnes) se règle en tirant son bord droit, et sa hauteur (petite, moyenne, grande, très grande) en tirant son bord inférieur ; la hauteur se choisit aussi dans l'éditeur du widget. Par défaut, un indicateur est petit et les autres widgets moyens. Chaque widget garde sa propre hauteur, même à côté d'un widget plus haut. Au clavier : Espace sur la poignée, flèches, puis Espace (Échap annule) ; flèches gauche et droite sur le bord droit pour la largeur, haut et bas sur le bord inférieur pour la hauteur. L'ordre et la taille sont enregistrés aussitôt dans le dashboard, et donc repris à l'export (`web/src/components/WidgetGrid.tsx`, `web/src/lib/layout.ts`). Sous 1 100 px de large, la grille passe à 2 colonnes puis à 1 et seule la hauteur reste réglable.

## Export et import de dashboards

Le bouton **Exporter** d'un dashboard télécharge un fichier `.tqdash.json` : nom, filtres, widgets et leurs paramètres (y compris le SQL des réponses épinglées), ainsi que le nom et le type des colonnes utilisées. Il ne contient aucune ligne de données ni statistique, mais les valeurs saisies dans les filtres y figurent ; une confirmation est demandée si un filtre porte sur une colonne sensible.

Le bouton **Importer un dashboard**, sur la page d'un jeu de données, crée un nouveau dashboard rattaché à ce jeu (`web/src/lib/transfer.ts`). Chaque colonne utilisée est retrouvée par son nom (à la casse et aux accents près), ou par son id si c'est le même jeu ; les ids de colonnes, de table et de vue sont réécrits, y compris dans le SQL, qui est revalidé. L'import est refusé si une colonne manque ou si son type est incompatible (entier et décimal sont interchangeables).
