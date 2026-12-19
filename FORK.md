# opencode_fork : plan du fork

Fork d'[OpenCode](https://github.com/anomalyco/opencode) (licence MIT) visant une application de bureau Windows
multi-comptes (ChatGPT et Claude), avec des sessions universelles partagées par tous les comptes.

## Objectifs

1. Connecter un nombre illimité de comptes par fournisseur (ChatGPT, Claude), sans plafond codé.
2. Choisir le compte avant chaque prompt, dans un sélecteur placé à côté du sélecteur de modèle.
3. Sessions universelles : un seul historique par conversation, reprenable par n'importe quel compte ou
   fournisseur, sans conflit ni désynchronisation au changement de compte.
4. Quand un compte atteint sa limite : message clair (avec l'heure de réinitialisation si le fournisseur la donne)
   et changement de compte en un clic, la session restant intacte.
5. Toutes les fonctions d'agent d'OpenCode Desktop conservées.

## Branches et dépôts

| Remote | Rôle |
|---|---|
| `origin` | `misere256/opencode_fork` (privé). Notre travail. |
| `upstream` | `anomalyco/opencode`. Source des mises à jour d'OpenCode. |

- `main` : notre branche principale (partie de `upstream/dev` au commit `8854df49bbd7`).
- Pour récupérer les nouveautés d'OpenCode : `git fetch upstream` puis `git merge upstream/dev` dans `main`.
  Garder nos modifications localisées (nouveaux fichiers plutôt que réécritures) limite les conflits de fusion.

## Ce qu'OpenCode fournit déjà (constaté dans le code)

| Besoin | Existant | Où |
|---|---|---|
| Plusieurs comptes par fournisseur | Table `credential` sans limite, plusieurs identifiants par intégration, un seul « actif » à la fois | `packages/core/src/credential.ts` |
| Connexion ChatGPT (abonnement) | Méthode officielle « Sign in with ChatGPT » (partage de jetons OpenAI) | `packages/core/src/plugin/provider/chatgpt.ts` |
| Claude par clé API | Fournisseur Anthropic standard | catalogue models.dev + `packages/ai` |
| Claude via le CLI officiel | Fournisseur « Claude Agent » qui lance le binaire `claude` local, avec plusieurs dossiers de configuration | `packages/core/src/plugin/provider/claude-agent/` |
| Sessions indépendantes du fournisseur | Historique événementiel en SQLite ; chaque étape enregistre le modèle **et** l'identifiant utilisé | `packages/core/src/session/` |
| Pas de conflit au changement de compte | Raisonnement chiffré, signatures et IDs d'items ne sont rejoués que si modèle **et** identifiant sont identiques ; sinon ils sont retirés proprement | `packages/core/src/session/runner/to-llm-message.ts`, `session/history.ts` |
| Un seul écrivain par session | `SessionRunCoordinator` + réclamation d'exécution (reprise après crash) | `packages/core/src/session/` |
| Rafraîchissement des jetons sans course | Verrou par identifiant, partagé entre processus | `Credential.refresh` |
| Application de bureau Windows | OpenCode Desktop (Rust / Rune, natif GPU, installeur Windows) | `packages/desktop/` |

Note : le fournisseur « Claude Agent » d'OpenCode contient déjà, en amont, un passage d'un dossier de configuration
`claude` à l'autre en cas d'erreur (`claude-agent/claude/accounts.ts`). Ce code vient d'OpenCode, il n'a pas été
écrit pour ce fork ; il est laissé tel quel.

## Ce qu'il reste à construire

Le point central : aujourd'hui, l'identifiant utilisé est **l'identifiant actif global de l'intégration**
(`ModelResolver.prepare` → `integrations.connection.active(...)`). Changer de compte change donc le compte de
toutes les sessions. Il faut un choix de compte **par session / par prompt**.

### Phase 1 : choix du compte par prompt (cœur, TypeScript)

- Ajouter un `credentialID` optionnel à la sélection de modèle d'une session (à côté de `Model.Ref`) et au prompt.
  Changement de schéma additif uniquement (règle SQLite de `packages/core/AGENTS.md`).
- `ModelResolver.prepare` : si un `credentialID` est fourni, résoudre cet identifiant (en vérifiant qu'il
  appartient bien à l'intégration du modèle) au lieu de l'actif global ; sinon comportement actuel.
- Le `credentialID` est déjà enregistré dans chaque étape (`Step.Started`) : l'historique sait qui a produit quoi,
  et le rejeu inter-comptes est déjà correct. Pas de travail supplémentaire sur la cohérence des sessions.
- API : exposer le choix du compte dans le protocole / serveur (route expérimentale d'abord, voir `AGENTS.md`),
  puis `bun run generate` dans `packages/client` (régénère aussi le client Rust).
- Libellés de comptes : utiliser le champ `label` existant (« Perso », « Pro », adresse e-mail…) ; permettre
  plusieurs connexions ChatGPT sans écraser la précédente (`activate: false` à la création).

### Phase 2 : interface (Rust / Rune, `packages/desktop`)

- Sélecteur de compte dans le compositeur, à côté du sélecteur de modèle (`crates/opencode-pickers`,
  `apps/desktop/src/session/composer`). Liste virtualisée et recherche, pour rester utilisable avec des centaines
  de comptes.
- Écran de gestion des comptes (ajout, renommage, suppression, état de connexion) dans `features/settings` /
  `features/connect`.
- Compte par défaut par session ; le compte de chaque réponse visible dans la timeline.

### Phase 3 : gestion des limites

- Classer les erreurs de quota (HTTP 429, quota d'abonnement épuisé) et extraire l'heure de réinitialisation
  quand le fournisseur la donne (`packages/core/src/model-retry.ts`, `usage-limits.ts`).
- Afficher l'état « limité jusqu'à HH:MM » sur le compte dans le sélecteur ; bouton « relancer avec un autre
  compte » qui relance le dernier prompt avec le compte choisi par l'utilisateur.

### Phase 4 : build Windows et CI

- Build local : `cd packages/desktop && cargo run -p opencode-desktop` (prérequis : Rust via `rustup`, Bun,
  Visual Studio Build Tools avec C++).
- Installeur : `packages/desktop/apps/installer`.
- GitHub Actions : build Windows sur `main`, artefact d'installeur. Désactiver les workflows d'OpenCode qui
  publient vers leurs propres services.
- Renommer l'application (nom, icône, identifiant d'application, canal de mise à jour) pour ne pas entrer en
  conflit avec une installation d'OpenCode officielle ni pointer vers leurs serveurs de mise à jour.

## Points d'extension (sans code)

Deux endroits portent un commentaire indicatif, sans aucune implémentation :

- `packages/core/src/model-resolver.ts`, dans `prepare` : l'endroit où l'identifiant d'un appel est choisi ;
  d'autres stratégies de sélection de compte pourraient y être ajoutées.
- `packages/plugin/src/effect/integration.ts`, au-dessus de `IntegrationOAuthMethodRegistration` : une nouvelle
  méthode de connexion s'ajoute comme un module enregistrant une méthode d'intégration.

## Conformité

- Les comptes sont ceux de l'utilisateur ; les conditions d'utilisation d'OpenAI et d'Anthropic s'appliquent
  (notamment sur l'usage des abonnements dans des applications tierces et le contournement des quotas).
- Les marques « OpenCode », « Claude » et « ChatGPT » appartiennent à leurs détenteurs : l'application dérivée
  doit porter son propre nom et sa propre icône. Conserver le fichier `LICENSE` (MIT) d'OpenCode.
