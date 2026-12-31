# CloseCode : plan du fork

Fork d'[OpenCode](https://github.com/anomalyco/opencode) (licence MIT) visant une application de bureau Windows
multi-comptes (ChatGPT, Claude et DeepSeek), avec des sessions universelles partagées par tous les comptes.
L'application et le dépôt GitHub s'appellent **CloseCode**.

## Objectifs

1. Connecter un nombre illimité de comptes par fournisseur (ChatGPT, Claude), sans plafond codé, y compris les
   comptes Claude à abonnement (connexion via Claude Code / `Claude Agent`) et pas seulement les clés API.
2. Choisir le compte avant chaque prompt, dans un sélecteur placé à côté du sélecteur de modèle.
3. Sessions universelles : un seul historique par conversation, reprenable par n'importe quel compte ou
   fournisseur, sans conflit ni désynchronisation au changement de compte.
4. Quand un compte atteint sa limite : message clair (avec l'heure de réinitialisation si le fournisseur la donne)
   et rotation automatique vers un autre compte disponible, sans clic, la session restant intacte. Le changement
   de compte manuel reste possible à tout moment.
5. Toutes les fonctions d'agent d'OpenCode Desktop conservées.

## Branches et dépôts

| Remote | Rôle |
|---|---|
| `origin` | `misere256/closecode` (privé). Notre travail. |
| `upstream` | `anomalyco/opencode`. Source des mises à jour d'OpenCode. |

- `main` : notre branche principale (partie de `upstream/dev` au commit `8854df49bbd7`).
- Dans un nouveau clone : `git remote add upstream https://github.com/anomalyco/opencode`.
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

## Ce que le fork ajoute

En amont, l'identifiant utilisé est **l'identifiant actif global de l'intégration** : changer de compte change le
compte de toutes les sessions. Le fork ajoute un choix de compte **par session**, modifiable avant chaque prompt.

### Moteur (TypeScript)

- `packages/core/src/session/account.ts` : une session épingle un compte par intégration dans ses métadonnées,
  sous la clé `opencode_fork.accounts` (`{ [integrationID]: credentialID }`). Aucune migration de base : les
  métadonnées existent déjà, sont durables et sont héritées par les sous-sessions (sous-agents) et les forks.
- `packages/core/src/model-resolver.ts` (`selectConnection`) : à chaque étape, le compte épinglé sert l'appel ;
  une intégration non épinglée utilise son compte actif ; un compte épinglé supprimé retombe sur le compte actif.
- `packages/core/src/session/runner/model.ts` : passe les comptes épinglés de la session au résolveur.
- Le compte de chaque étape est déjà enregistré (`session.step.started`), et le rejeu entre comptes est déjà
  correct en amont : raisonnement chiffré et signatures ne sont renvoyés qu'au compte qui les a produits.
- API : aucune nouvelle route. Le client lit les comptes avec `GET /api/integration` (sans secrets) et écrit
  l'épinglage avec `PATCH /api/session/:id` (`metadata`). Le renommage passe par `PATCH /api/credential/:id`.
- Test : `packages/core/test/session-account.test.ts`.
- Compte OpenAI épinglé ou pris par la rotation, quel que soit son type : l'appel prend l'adresse, le transport,
  la compression, les en-têtes et la compaction de son propre type (`openai-account.ts`, appliqué par `prepare` dans
  `model-resolver.ts`) : l'API avec une clé, l'adresse Codex avec une connexion Codex, l'API en HTTP avec « Sign in with
  ChatGPT ». L'en-tête `chatgpt-account-id` est celui du compte qui sert l'appel. Les en-têtes de session (`session-id`,
  `thread-id`, `x-client-request-id`) suivent le compte qui sert, grâce à `credentialID` dans le hook `model.request`.
  L'ordre de passage vaut donc aussi entre une clé API, une connexion Codex et un compte « Sign in with ChatGPT », sans
  nuance liée au compte par défaut. Un abonnement ne compte pas dans les coûts (`cost` vide). Limite restante : la liste
  des modèles et les prix affichés restent ceux du compte par défaut.
- Usage par compte (`packages/core/src/account-usage.ts`, route `GET /api/experimental/usage/accounts`). L'app garde
  ce que chaque compte apprend avec ses réponses, et demande au fournisseur ce qu'elles ne disent pas :
  - compte ChatGPT : fenêtres de 5 heures et hebdomadaire, dans les en-têtes `x-codex-*` ou le message
    `codex.rate_limits` de sa connexion WebSocket ; une fenêtre terminée depuis repart de zéro ;
  - clé API Anthropic : ce que le dernier appel a laissé des limites par minute (`anthropic-ratelimit-*`) ;
  - abonnement Claude : ses fenêtres de 5 heures et hebdomadaires (celles d'un modèle portent son nom), que Claude Code
    donne sans envoyer de message (`get_usage` du SDK, `claude-agent/claude/plan-usage.ts`) ;
  - clé DeepSeek : son solde, par la route officielle `GET /user/balance` ;
  - compte ChatGPT dont la réponse n'a rien annoncé : le service d'usage de ChatGPT.
  La question part à la fin d'un appel servi par le compte (`served`, dans `session/runner/step.ts`), au plus toutes les
  3 minutes pour Claude, 15 secondes pour DeepSeek et 1 minute pour ChatGPT ; une fois pour un compte dont on ne sait encore
  rien (`settle`) ; et quand vous cliquez sur « Actualiser » (`?read=<compte>`).
  Tests : `account-usage.test.ts`, `model-resolver-account.test.ts`.
- Rotation automatique des comptes (`account-limits.ts`, `account-rotation.ts`) :
  - quand le fournisseur refuse une étape pour une limite (`RateLimit` ou `QuotaExceeded` : HTTP 429, quota ou
    solde épuisé), le compte qui l'a servie est mis de côté jusqu'à la levée de la limite : délai `retry-after`
    du fournisseur, sinon `resets_in_seconds` / `resets_at` du corps de l'erreur (ChatGPT), sinon 1 h ; jamais
    moins d'une minute ;
  - le runner (`session/runner/retry.ts`, `llm.ts`) relance alors l'étape tout de suite si un autre compte est
    libre, même pour un quota que l'attente ne lèverait pas ; le hook `retry` du fournisseur qui a refusé ne
    décide que des nouvelles tentatives sur ce même compte : il n'arrête ni un passage à un autre compte du
    même fournisseur (abonnements Claude ou « Sign in with ChatGPT » compris), ni un passage à un autre
    fournisseur, ni le compte ou l'attente que vous avez choisis ;
  - `AccountRotation.route` (appelé par `session/runner/model.ts`) choisit le relais dans l'ordre enregistré :
    tous les comptes de tous les fournisseurs (ChatGPT, Claude, DeepSeek, abonnements et clés), en sautant le
    compte limité, les comptes hors rotation, ceux qui attendent une reconnexion et ceux qui sont limités. Un
    compte du même fournisseur garde le modèle de la session ; un compte d'un autre fournisseur sert le modèle
    choisi pour lui dans les Paramètres, sinon le premier modèle de son fournisseur que vous n'avez pas désactivé.
    Les abonnements d'un même fournisseur basculent entre eux, sans limite de nombre, et l'ordre vaut aussi entre
    une clé API OpenAI, une connexion Codex et un compte « Sign in with ChatGPT » ; les limites de « Sign in
    with ChatGPT » (`subscription_sharing_usage_limit_exceeded`, aussi en plein flux) sont classées comme un quota ;
  - l'ordre, l'interrupteur par compte et l'interrupteur général sont enregistrés dans
    `<state>/account-rotation.json` (dossier d'état de l'app, jamais le dossier du projet) et exposés par
    `GET` / `PUT /api/experimental/rotation` ; un compte ajouté plus tard se place en fin de liste, actif. `PUT` ne
    change que ce qu'il reçoit : les comptes absents de la liste sont gardés à la suite, et `agents` se fusionne agent
    par agent (`null` oublie un agent) ;
  - l'épinglage de la session n'est pas modifié : si le relais est d'un autre fournisseur, il finit le tour en cours, puis
    le compte de la session la sert de nouveau s'il est libre ; entre comptes d'un même fournisseur, il la sert de nouveau
    quand le cache du relais a expiré. Il reprend aussi la main si le relais atteint sa limite à son tour ;
  - une limite est levée avant l'heure quand un appel réussit sur le compte, ou quand vous actualisez son usage et qu'il
    reste de la place ;
  - quand aucun autre compte n'est libre, la question ci-dessous est posée ; une limite par minute est attendue ;
  - la compaction de l'historique change de compte comme une étape : elle recommence sur le compte qui prend le
    relais. Un résumé préparé en arrière-plan n'en change pas et ne pose pas de question ;
  - rotation désactivée (`session/runner/account-switch.ts`) : la session demande si elle doit reprendre avec un
    autre compte, et lequel. La question est un formulaire ordinaire, donc visible dans l'app, le terminal, la page
    iPhone et ses notifications. Elle propose tous les comptes libres, y compris hors rotation. Elle est posée tout
    de suite pour un quota épuisé ou une attente de plus d'une minute ; une limite par minute est d'abord attendue
    comme d'habitude. Le choix est durable : le compte est épinglé, et le modèle de la session change si le
    fournisseur change. « Arrêter ici », ou fermer la question, arrête le tour. Une session et ses sous-agents
    partagent une seule question. `opencode run`, sans personne pour répondre, annule la question et s'arrête ;
  - pendant le contrôle de l'ordinateur, seul un compte dont un modèle voit les images prend le relais tout seul (le
    modèle choisi pour lui, sinon le premier qui voit) ; la question signale ceux qui ne voient pas l'écran. Les
    autorisations d'applications sont conservées, et la souris et Échap sont rendus pendant une question ;
  - les limites sont partagées par tous les dossiers et gardées d'un démarrage à l'autre : une limite hebdomadaire n'est
    pas redécouverte par un refus à chaque lancement ;
  - entre comptes d'un même fournisseur, ou dans la liste d'un agent, un compte qui a servi une session la garde le temps
    que dure le cache du fournisseur : la durée qu'il annonce dans ses réponses (`AccountLimits.Served.ttl`), une heure au
    plus, sinon cinq minutes. Revenir plus tôt sur le compte d'origine ferait relire toute la conversation au prix fort ;
  - le cache appartient à un compte : le suivant relit l'historique une fois, au prix fort. Si le résumé préparé en
    arrière-plan à l'approche de la compaction est prêt, le nouveau compte part de lui et des derniers messages
    (`handOver` dans `compaction.ts`), que le changement vienne d'une limite ou de l'utilisateur. Aucun résumé n'est
    demandé ni attendu à ce moment-là, et l'historique entier est gardé si une image a été envoyée depuis ;
  - « Résumer avant de changer de compte » (`handoff`, désactivé par défaut) prépare ce résumé plus tôt : dès 100 000
    tokens de contexte, quand le compte a utilisé 90 % d'une limite d'au moins une heure et qu'un autre peut prendre le
    relais (`AccountRotation.nearing`). L'ancien compte l'écrit pendant que la conversation est encore dans son cache ;
  - en changeant de fournisseur, le raisonnement chiffré et les signatures d'un fournisseur ne sont pas rejoués à
    l'autre, et le cache de prompt repart de zéro ; l'historique et le contexte sont conservés ;
  - les appels isolés (titre de session, génération de texte) passent aussi au compte suivant, une fois par compte. Ceux
    qui ont leur propre modèle (titre, résumé par l'agent de compaction, génération avec un modèle donné) ne changent pas
    le compte de la conversation ;
  - un agent dont le modèle n'a plus de compte travaille avec le modèle de la session qui l'appelle (`Model.forAgent`) ;
  - la maintenance quotidienne de la mémoire, que personne ne voit, ne pose aucune question : une action qui demanderait
    un accord y est refusée, et elle s'arrête si aucun compte n'est libre.
- Comptes et modèles d'un agent (`AccountRotation.Settings.agents`, par identifiant d'agent, ou `<projet>#<agent>` pour
  un agent de projet) : une liste ordonnée de couples compte et modèle. L'agent ne travaille qu'avec eux et passe au
  suivant quand l'un atteint sa limite ; sans liste, il suit l'ordre général. Un agent de projet sans réglage prend la
  liste de l'agent du même nom de l'utilisateur ; « Tous, dans l'ordre général » l'enregistre avec une liste vide.
  - Dans une conversation, le modèle ou le compte que vous choisissez à la main l'emporte tant qu'il est libre.
  - Quand toute la liste est épuisée, la question nomme l'agent et propose : un autre compte jusqu'au retour du quota,
    attendre un compte (ci-dessous) ou « Arrêter ici ». Pour un coéquipier ou un sous-agent, elle s'affiche dans la
    conversation principale. Le compte de secours est gardé sur la session (`SessionAccount.relief`) et rendu dès que la
    limite est levée.
  - La question vaut même quand la bascule automatique est active : sortir de la liste est toujours votre décision.
- Reprise à la réinitialisation (« Attendre <compte> » dans la question, `account-switch.ts`) : dès qu'aucun compte ne prend
  le relais seul (rotation coupée, tous limités, ou un seul compte), chaque abonnement limité est proposé avec l'heure de
  sa réinitialisation, et la tâche repart seule sur celui que vous choisissez.
  - Abonnements seulement (`choices.resumes`) : une clé API n'a pas de quota qui revient, il faut la recharger. S'il ne
    reste que des clés, aucune question : l'erreur s'affiche.
  - L'heure vient du refus, ou de l'usage connu du compte quand une fenêtre pleine se termine plus tard.
  - Le choix est gardé sur la session (`SessionAccount.resume`) : il survit à un redémarrage de l'app. Choisir un autre
    modèle ou compte, ou arrêter la tâche, y met fin. Un compte encore refusé à l'heure dite est attendu de nouveau. L'attente
    s'arrête aussi si la limite du compte est levée plus tôt.
  - L'ordinateur doit être allumé à cette heure-là ; s'il dormait, la tâche repart à son réveil.
  - Une automatisation et ses sous-agents n'attendent personne : elle échoue en disant pourquoi.
- Répartition des agents (`spread`, active par défaut) : un sous-agent ou un coéquipier prend le compte le moins chargé
  du même fournisseur et du même type (jamais une clé facturée à la place d'un abonnement). La charge est l'usage connu
  du compte, plus 15 points par session qu'il vient de servir. Votre conversation, elle, ne bouge pas. Elle
  fonctionne aussi quand la bascule automatique est coupée, tant que le compte de la conversation est libre. Contrepartie
  mesurée : le premier agent envoyé sur un compte y relit le début commun une fois, soit environ 9 000 tokens.
  Tests : `account-rotation.test.ts`, `model-resolver.test.ts` (« AccountLimits.limitEnd »),
  `session-runner-retry.test.ts`. Vérifié de bout en bout contre un serveur isolé et deux faux fournisseurs :
  une session Claude limitée continue sur ChatGPT avec son modèle choisi, et plus aucune bascule n'a lieu une fois
  ChatGPT mis hors rotation.
  Rotation désactivée, compaction et contrôle de l'ordinateur : `session-account-switch.test.ts`, et de bout en bout
  avec de faux fournisseurs et la Calculatrice, question répondue dans l'app comprise.
- Comptes Claude par abonnement (`plugin/provider/claude-agent/subscription.ts`) : la méthode « Claude subscription
  (Pro / Max) » de l'intégration `Claude Agent` lance le `claude auth login` officiel dans un dossier propre au
  compte (`<data>/claude-accounts/<id>`). Claude Code y garde et renouvelle la connexion ; le compte enregistré
  ne retient que ce dossier, que le résolveur passe à Claude Code (`CLAUDE_CONFIG_DIR`). Chaque abonnement est donc
  un compte ordinaire, épinglable et pris en charge par la rotation. Supprimer le compte supprime son dossier.
  Un code collé dans le dialogue de connexion sert quand le navigateur ne peut pas joindre la machine.
  Test : `model-resolver.test.ts` (« Claude subscription »).
  La recherche web de ce fournisseur passe par le compte actif (`claude-agent/websearch.ts`), dit pourquoi elle échoue et,
  en choix aléatoire, laisse la place à un autre moteur. Une panne, un délai dépassé ou un moteur injoignable fait de même,
  quel que soit le moteur (`websearch.ts`), sans le mettre de côté ; seul un refus de clé reste affiché. Test : `websearch.test.ts`.
- Session Claude Code du PC (`claude-login`, « Claude Code (its current sign-in) ») : réutilise le compte déjà connecté
  dans le Claude Code installé sur l'ordinateur, sans nouvelle connexion ni copie de jeton.
  - Proposée seulement quand quelqu'un y est connecté, d'après Claude Code lui-même (`claude auth status`, `computer.ts`),
    et en premier. L'état est revu au chargement, quand `~/.claude/.credentials.json` change et quand un compte change.
    Une réponse absente ne vaut pas « déconnecté ».
  - Sinon, si les réglages partagés de Claude Code (`~/.claude.json`) nomment un compte pas encore ajouté, la connexion par
    navigateur est proposée avec cette adresse déjà remplie (`claude-computer`, option officielle `--email`). Le compte
    enregistré est un abonnement ordinaire.
  - Un compte de session dont la session a pris fin devient le compte connecté depuis le navigateur (`renews`), au même
    endroit de la liste, au lieu de rester vide à côté. Se reconnecter à un abonnement signalé déconnecté, avec la même
    adresse, le renouvelle aussi sur place ; son ancien dossier est supprimé une fois la connexion enregistrée
    (`replaced`). Un compte qui marche encore reste à part.
  - Le compte n'est enregistré qu'une fois la session confirmée par Claude Code (`verify` des méthodes `external`,
    `integration.ts` et `packages/plugin/src/effect/integration.ts`), au nom de l'adresse connectée. Avant, un clic
    créait un compte vide. Refaire la connexion répare le compte existant au lieu d'en ajouter un.
  - Claude Code absent : la connexion par navigateur propose de l'installer (`claude/install.ts`, champ
    `installClaudeCode`) avec l'installateur officiel d'Anthropic (`claude.ai/install.ps1` ou `install.sh`), puis
    continue. `ClaudeIO.which` cherche aussi là où cet installateur le place, car un serveur déjà lancé ne voit pas le nouveau PATH.
    Windows analyse un programme aussi gros à son premier lancement et bloque celui qui le lance : un autre processus
    s'en charge (`firstStart`), pour que le serveur ne se fige pas.
  - L'application de bureau Claude (Microsoft Store compris) et les extensions d'éditeur apportent leur propre Claude
    Code : `ClaudeIO.which` le trouve (`COPIES`), et il n'y a alors rien à installer. Seul le programme sert :
    l'application garde sa connexion pour les sessions qu'elle lance, elle n'est ni lue ni copiée. Il faut donc se
    connecter une fois depuis le navigateur, avec l'adresse déjà remplie.
  - Un compte à reconnecter est signalé dans tous les projets ouverts ensuite (clé `needs-auth` du plugin). Un compte
    de session suit celle-ci : signalé dès qu'elle se ferme, de nouveau utilisable dès qu'elle est rouverte. Un compte qui n'est pas
    celui par défaut est signalé dès qu'une conversation le trouve déconnecté ; après un redémarrage, il l'est de nouveau
    à la conversation suivante.
  - Tests : `claude-agent/plugin.test.ts` (« current sign-in »), avec un faux installateur.
- Comptes ChatGPT expirés (`chatgpt.ts`) : un compte dont OpenAI refuse le renouvellement affiche « Reconnexion requise »
  et sort de la rotation. S'y reconnecter le renouvelle sur place (`renews` des méthodes `oauth`) : il garde son nom, sa
  place, ses épingles et ses agents, au lieu d'apparaître en double. ChatGPT n'a besoin d'aucun programme installé, et la
  session de l'application Codex n'est pas reprise. Tests : `provider-chatgpt.test.ts`, `integration.test.ts`.
- Versions exactes de Claude (`versions`, dans `claude-agent/provider.ts`) : Claude Code ne liste qu'un alias par famille
  (`opus`), qui passe à chaque nouvelle version. L'alias porte le nom de sa version suivi de « (latest) », et chaque version
  du catalogue `anthropic` est proposée à côté sous son identifiant complet, que Claude Code accepte. Sa fenêtre de
  contexte vaut 200 000 jusqu'à ce qu'une conversation la mesure (`windows`). Une version qui demande des crédits (les
  anciennes Fable avec un abonnement Pro) est refusée par Claude au premier message. Bedrock, Vertex et Foundry gardent
  leur propre liste. Les listes de modèles montrent toutes les versions des six derniers mois des fournisseurs de comptes,
  la recherche trouve les autres (`ALL_VERSIONS`, `opencode-pickers/src/parse_stream.rs`).
- Partout où un modèle se choisit, son niveau de raisonnement aussi : ordre des comptes, comptes et modèle d'un agent
  (`models.js` des plugins `accounts` et `personalize`), rôles des modèles. Dans votre conversation, le niveau choisi sous le
  champ de saisie l'emporte sur celui de l'agent ; un niveau que le modèle n'a plus est ignoré.
- Partout où un modèle se choisit, seuls ceux activés dans Paramètres › Modèles sont proposés, plus celui déjà choisi. Un
  modèle listé sous deux identifiants (l'alias `opus` et `claude-opus-5-6`) n'a qu'une ligne, dont l'interrupteur agit sur
  les deux. La règle est dans `opencode-pickers/src/rows.rs` ; les plugins la lisent par `Models.List()` (`listed`, `row`)
  et `Models.Changed`, ajoutés au contrat. Reconnecter un compte ne réactive pas les modèles désactivés. L'app
  transmet au serveur les modèles désactivés (`hidden`) : un compte qui prend le relais les saute, sauf celui choisi pour lui.
- La liste des comptes (`AccountRotation.info`) montre aussi un compte dont le fournisseur n'a encore aucun modèle, avec
  ce qui lui manque ; ce compte ne prend jamais le relais d'un autre. Test : `account-rotation.test.ts`.

### Équipes d'agents (`packages/core/src/plugin/team.ts`, `packages/core/src/team`)

Plusieurs agents travaillent à une même demande sans que l'utilisateur recopie quoi que ce soit de l'un à l'autre.
- Une équipe est un agent dont le fichier porte `team: [agents]` : choisi dans une conversation, il en est le chef.
  Nommer au moins deux agents avec @ dans un message en forme une pour cette conversation seulement.
- Outil `team`, le seul ajouté : `tasks` (chef : à qui, quoi, après quelles tâches), `messages` (à un coéquipier, avec ou
  sans réponse attendue), `read` (résultat complet d'une tâche), `cancel`. Une session sans équipe ne le voit pas.
- Le serveur fait avancer le travail (`TeamBoard`, une machine à états sans effet, testée seule) : une tâche part dès que
  celles dont elle dépend sont finies, avec leurs résultats et la demande de l'utilisateur. Le chef termine sa réponse
  et n'est réveillé qu'une fois, avec un seul rapport.
- Chaque membre est une session fille, qu'il garde d'une tâche à l'autre. Tous voient le même projet, sa mémoire et son
  `AGENTS.md`. Un fichier qu'un membre modifie est refusé aux autres jusqu'à la fin ou l'annulation de sa tâche.
- Pas de nombre maximal de membres ; des copies d'un même agent vont jusqu'à `#99`. Restent des garde-fous : 300 tâches ouvertes,
  et des messages entre membres limités à 5 par membre (40 au moins), pour qu'une équipe ne tourne pas en rond (`team/board.ts`).
- L'état est dans la base de l'app. Si l'app se ferme en plein travail, les sessions reprennent au lancement suivant ;
  une tâche que plus personne ne fait est déclarée échouée après 30 secondes, et le chef reçoit son rapport.
- L'app (`packages/desktop/plugins/team`, RPC `opencode.team`) : pastille « Équipe · 1/3 » au-dessus de la zone de saisie,
  avec les membres (un clic ouvre leur conversation), les tâches, leurs messages, « Tout arrêter » et, pour une équipe
  formée avec @, « Dissoudre l'équipe ». La composition se règle dans Personnalisation › Agents.
- Tests : `team-board.test.ts`, `plugin/team.test.ts`.

#### Contexte, historique et tokens

Ce qui était déjà bon et n'a pas été touché : les instructions vont du plus partagé au plus propre à la session, une
session fille reprend la clé de cache de sa mère, une source d'instructions qui change n'envoie que la différence, et la
mémoire du projet est commune à toutes ses sessions. Le coût fixe d'une session est d'environ 7 400 tokens, mis en cache.

Ce qui gaspillait, et ce qui le remplace :
- chaque sous-agent qui finit réveille la conversation principale et la renvoie en entier : une équipe la réveille une fois ;
- un agent refaisait la recherche d'un autre, ou recevait un résumé recopié par le chef : les résultats passent
  directement d'une tâche à la suivante, courts, et le détail se lit sur demande ;
- lire une autre conversation la ramenait en entier : `opencode.session.read({ digest: true })` n'en rend que le dernier
  résumé, les dix derniers échanges (demande et réponse finale) et les fichiers écrits ;
- changer de compte perdait le cache : voir « Rotation automatique des comptes ».

Mesuré avec une fausse IA, trois tâches dont une dépend des deux autres, conversation neuve, même travail des agents :

| | Requêtes | dont conversation principale | Caractères envoyés | Hors cache |
| --- | --- | --- | --- | --- |
| Équipe | 15 | 3 | 555 000 | 43 900 |
| Sous-agents | 18 | 6 | 660 000 | 45 700 |

Le chef et les membres partagent 98 % de leur première requête. L'écart hors cache est faible dans une conversation
neuve ; il porte surtout sur les relectures de la conversation principale, donc il grandit avec elle.

### Application de bureau (plugin `packages/desktop/plugins/accounts`)

- Une pastille au-dessus du champ de saisie affiche le compte qui servira le prochain prompt, pour le fournisseur
  du modèle de la session. Son menu liste tous les comptes de ce fournisseur (liste défilante, recherche au-delà
  de 6 comptes), permet d'en épingler un, de revenir au compte par défaut (le nom se change dans les paramètres du compte) et
  d'ouvrir l'ajout de compte (`closecode.accounts.connect`, une commande cachée qui ouvre le dialogue de connexion depuis toute page, y compris l'Accueil et les Paramètres, où `provider.connect` est désactivée faute de zone de saisie).
- Limites et rotation automatique (voir « Rotation automatique des comptes » plus bas) : quand le serveur bascule
  une session, une notification « La session continue sur B » le dit, et la pastille affiche « B (bascule auto) »
  dès qu'un autre compte que celui choisi a servi la dernière réponse (relais, compte de l'agent ou répartition) ; son
  infobulle dit pourquoi. Les limites affichées sont celles du serveur (`limitedUntil`). Quand aucun autre compte n'est libre, la notification « A a atteint une
  limite » donne l'heure du nouvel essai automatique, ou invite à choisir ou ajouter un compte. Le changement de compte
  manuel reste possible à tout moment.
- Commande « Changer de compte » dans la palette.
- Paramètres › Comptes (`rotation.js`, première partie de la page) : tous les comptes, tous fournisseurs confondus, dans l'ordre où
  ils prennent le relais. On les réordonne par glisser-déposer ou avec les flèches ; un interrupteur par compte le
  retire de la bascule automatique (il reste choisissable dans la pastille), un menu choisit le modèle qu'il sert et son niveau de raisonnement,
  quand il relaie un autre fournisseur, et un interrupteur général coupe la rotation : CloseCode demande alors quel compte prend la suite. Chaque changement est
  enregistré aussitôt. « Répartir les agents sur plusieurs comptes » règle `spread`, « Résumer avant de changer de compte » règle `handoff`. Le bouton ⚙ d'une ligne ouvre les paramètres du compte. Commande « Comptes : ordre de rotation » dans la palette.
- Fournisseurs API (`providers.js`, dans Paramètres › Comptes) : ajouter, modifier ou retirer tout service qui parle l'API
  d'OpenAI (Chat Completions ou Responses) ou d'Anthropic, avec son nom, son adresse et sa clé. Commande « Ajouter un
  fournisseur API » dans la palette.
  - Le fichier reste la source, comme pour les instructions : la page lit et écrit `providers` dans l'`opencode.json`
    commun (`packages/core/src/customize/providers.ts`, routes `/api/experimental/customize/provider*`), en gardant les
    commentaires et les champs qu'elle ne montre pas. Une entrée à l'ancien format (`provider`) passe au nouveau quand
    on la modifie. Les fournisseurs d'un projet (son `opencode.json` ou `.opencode`) marchent comme avant, à la main ; les
    routes savent les écrire, la page ne montre que les communs.
  - L'app garde toujours raison (`packages/core/src/config/project-providers.ts`) : OpenCode fusionne l'entrée d'un projet dans
    celle de l'app qui a le même identifiant, si bien qu'un dépôt cloné pouvait envoyer la clé de l'utilisateur à une autre
    adresse. Ici, une entrée de projet est ignorée (avec un avertissement dans le journal) quand son identifiant est déjà
    dans la config de l'app ou parmi les fournisseurs qu'OpenCode connaît. Sous un autre identifiant, les deux coexistent,
    même à la même adresse.
  - La clé va avec les comptes (`Credential`), jamais dans le fichier. Le fournisseur devient un compte ordinaire : barre
    latérale, pastille, ordre de passage, agents. Retirer le fournisseur commun supprime aussi sa clé, sauf si OpenCode
    connaît ce fournisseur sans l'entrée.
  - Avant d'enregistrer, le serveur demande au fournisseur ses modèles (`<adresse>/models`) : clé refusée ou adresse muette
    se voient tout de suite. S'il a une liste, elle est suivie toute seule (`discovery` d'OpenCode, au format `openrouter`
    quand elle donne aussi les limites) ; sinon, on écrit les noms des modèles.
  - « Autres fournisseurs connectés » ne répète plus un fournisseur dont les comptes sont déjà dans l'ordre de passage.
- Barre latérale (`sidebar.js`) : une section « Comptes » liste chaque compte connecté, tous fournisseurs
  confondus, une ligne chacun, avec le logo du fournisseur (icône `provider:<id>`, ajoutée au contrat des plugins) : un petit anneau montre la fenêtre de quota la plus utilisée (orange à 80 %, rouge à
  100 %), une pièce un compte à solde, et un triangle un compte limité ou à reconnecter. Un clic ouvre le détail : une
  barre par fenêtre (pourcentage, délai avant réinitialisation) ou le solde, relus chaque minute et après chaque étape.
  Le menu des comptes de la zone de saisie a le même anneau. Le bouton « + » ouvre l'ajout de compte.
- Paramètres d'un compte (depuis son détail ou le bouton ⚙ de l'ordre de passage, fenêtre séparée des paramètres de l'app) :
  nom, compte par défaut, données et entraînement, usage détaillé, et déconnexion avec confirmation, ou reconnexion et retrait si sa connexion a expiré. Le titre et
  les boutons restent en place, le milieu défile quand la fenêtre est basse.
- Champs à chasse fixe de plusieurs lignes (`plugin_host/ui/code_field.rs`) : toute la boîte prend le clic, pas seulement la première ligne.
- Glisser-déposer des plugins (`plugin_host/ui/dnd.rs`) : une page redessinée sans que ses lignes changent (un menu s'ouvre par-dessus) n'oublie plus où elles sont.
- Un compte ne porte aucun réglage d'agent : il décide seulement qui sert l'appel. Les instructions, skills, serveurs
  MCP et plugins sont communs à tous les comptes, globaux (`~/.config/opencode`) ou propres au projet.
- Ce qui n'existe pas côté API et n'est donc pas repris : la mémoire de ChatGPT, les projets et connecteurs de
  claude.ai.

### Personnalisation (plugin `packages/desktop/plugins/personalize`, routes `/api/experimental/customize*`)

Ce que Claude Code et Codex règlent depuis leur interface, sans éditer `opencode.json` à la main :
- Paramètres › Personnalisation règle ce qui est commun à tous les projets, par onglets : instructions
  personnelles (`<config>/AGENTS.md`), agents et mémoire (voir plus bas), skills et commandes (`skills/<nom>/SKILL.md`, création, modification,
  suppression), serveurs MCP (`mcp.servers`, local ou distant, variables d'environnement ou en-têtes, interrupteur
  `disabled`, état et erreur en direct ; les serveurs venus d'ailleurs sont listés à part) et plugins (`plugins`).
  Commandes « Personnalisation : … » dans la palette.
- Apparence : `kit.js` porte les mesures et composants communs aux onglets (sections, listes, formulaires, recherche),
  repris des pages de l'app (`features/settings/src/rows.rs`, `pages/`). Un formulaire ouvert prend la place de son onglet.
  Les plugins `sandbox`, `computer`, `transfer` et `devices` suivent les mêmes mesures, chacun avec ses constantes, car
  les plugins ne partagent pas de code.
- Ce qui est propre à un projet (son `AGENTS.md`, ses agents, ses skills, sa mémoire, ses serveurs MCP, ses plugins) se règle dans les
  réglages de ce projet, onglet Personnalisation : la même page, dessinée pour lui (`props.directory`,
  `project::PLUGIN_PAGE` dans `features/settings/src/pages/project.rs`). On y arrive par Projets, par « Instructions
  du projet… » dans le menu « + » d'une conversation, par sa pastille « Instructions » ou par la palette
  (« Personnalisation : ce projet »). `Layout.OpenSettings("project-extensions#<dossier>")` l'ouvre depuis un plugin.
- Onglet Agents (`agents.js`, `packages/core/src/customize/agents.ts`) : créer, modifier, désactiver ou supprimer un
  agent, commun (`<config>/agents/<id>.md`) ou propre au projet (`.opencode/agents/<id>.md`). Le formulaire règle son
  nom, quand faire appel à lui (ce que lisent les autres agents pour lui déléguer), son brief, son modèle, où
  l'utiliser (conversations, tâches déléguées ou les deux), ses permissions (fichiers, commandes, web, ordinateur,
  délégation, chaque serveur MCP), les skills qu'il connaît, son équipe et ses « Comptes et modèles » (`agent-accounts.js` :
  ordre général, ou une liste à lui ; voir « Comptes et modèles d'un agent »).
  - L'identifiant vient du nom (« Créatifs & pub » donne `creatifs-pub`) et ne change plus ensuite ; il n'est jamais
    celui d'un agent existant. L'app affiche le nom (champ `title`) partout (`model/agent_names.rs`).
  - Le brief s'ajoute à la consigne de base (`body: instructions`, champ `instructions`) au lieu de la remplacer comme
    le fait le corps d'un fichier d'agent d'OpenCode : l'agent garde le mode d'emploi des outils. Un fichier écrit à
    la main garde son comportement et tous ses champs, y compris les règles que la page ne montre pas. Un fichier au
    format OpenCode v1 n'est pas modifiable ici.
  - Les permissions et le choix des skills sont des règles ordinaires (`permissions`) : elles valent aussi quand
    l'agent travaille pour un autre.
- Onglet Mémoire (`memory.js`, `packages/core/src/memory-notes.ts`) : lire, ajouter, corriger ou supprimer les notes
  que les agents tiennent, générales ou du projet. La page tient l'index à jour.
- Onglet Skills et commandes (`skills.js`) : une ligne par entrée, par sections, avec une recherche : vos skills, les
  commandes `/` de l'agent (`/api/command` : celles d'OpenCode, du fork et les vôtres), les commandes `/` de l'app
  (`Commands.Slash()`, ajouté au contrat des plugins) et les skills intégrés. Rien n'est écrit en dur : une commande
  ajoutée apparaît seule. Seules les descriptions des entrées intégrées sont traduites dans le plugin. Un skill est
  identifié par son dossier ; l'enregistrer garde les champs écrits à la main.
- Serveur : `packages/core/src/customize.ts` écrit les fichiers (jsonc-parser, commentaires conservés) ;
  `packages/server/src/handlers/config.ts` refuse l'écriture quand le dossier n'est pas sur la machine du
  serveur. Le serveur surveille ces fichiers : un changement vaut dès l'étape suivante.
- Instructions d'une conversation : pastille « Instructions » au-dessus de la zone de saisie, enregistrées comme entrée
  d'instructions de la session (`/api/experimental/session/:id/instructions/entries/conversation`).
- Paramètres › Agent (descriptif seulement) est remplacé par cette page.
- Elle remplace aussi Paramètres › Extensions d'OpenCode, qui n'est plus listée, et l'onglet Extensions d'un projet.
  Le code d'Extensions reste en place pour les fusions avec OpenCode.
- Serveurs MCP recommandés (`catalog.js`) : un clic pré-remplit le formulaire ; l'enregistrement reste bloqué tant
  qu'un blanc `<...>` (jeton, dossier) n'est pas rempli. « Se connecter » ouvre la fenêtre de connexion.
- Menu « + » de la zone de saisie : « Personnaliser… » et « Instructions du projet… » ouvrent l'onglet voulu.

### Interface centrée sur ChatGPT, Claude et DeepSeek

- Le dialogue de connexion s'appelle « Ajouter un compte » ; lui, le sélecteur de modèle et Paramètres ›
  Comptes placent ChatGPT, Claude et DeepSeek en tête (`POPULAR` dans `features/connect/src/view.rs`,
  `crates/opencode-pickers/src/host/models.rs`, `features/settings/src/pages/models.rs`) ; tous les autres
  fournisseurs restent disponibles sous « Autres fournisseurs », rien n'est supprimé.
- Côté serveur, les intégrations s'appellent ChatGPT (`openai`), Claude (`anthropic`) et Claude Code
  (`claude-agent`, listée sous Claude) ; la connexion par abonnement Claude y passe en premier.
- Claude passe par la liste des méthodes quand le serveur propose l'abonnement ; l'écran propre à Claude Code
  (installer, `claude auth login`, vérifier) ne sert plus qu'à un serveur qui n'offre que l'ancienne méthode.
- Les deux connexions Claude ont leurs écrans (`features/connect/src/steps/claude.rs`) : ce que fait chacune, l'installation
  de Claude Code, et, sans session à réutiliser, un bouton vers la connexion par navigateur (`MethodSwitched`), qui
  remplace alors le compte vide. `claude auth login` ouvre lui-même le navigateur : l'app n'ouvre pas de second onglet
  quand le serveur tourne sur le même PC (`Authorization.opened`).
- Un compte qui attend sa connexion est signalé partout de la même façon (barre latérale, Paramètres › Comptes, fenêtre du
  compte, pastille), avec la raison et « Reconnecter », qui ouvre directement les connexions Claude.
- Sans compte, le sélecteur de modèle propose d'ajouter un compte ChatGPT, Claude ou DeepSeek (`FEATURED` dans
  `features/connect/src/unpaid.rs`) au-dessus des modèles gratuits d'OpenCode Zen, et l'Accueil invite à ajouter
  ses comptes.
- Les conseils « Hex » (app de dictée d'Anomaly) et « mobile » (app téléphone d'OpenCode) ne sont plus affichés
  (`OPENCODE_PROMOS` dans `features/tips/src/queue.rs`) : l'accès téléphone de CloseCode passe par Pairing.
- Textes : la couche `locales/closecode` (fr, en) renomme l'app là où OpenCode la désignait (terminaux, mises à
  jour, serveur local, appairage), traduit en français les notifications du serveur local et corrige les élisions
  (« que CloseCode », « de CloseCode »). Les noms des services d'OpenCode (Go, Console, Zen) restent tels quels.
- La build de dev s'intitule « CloseCode Dev » (`OPENCODE_RUNE_WINDOW_TITLE` dans `script/fork/dev.ps1`).

### Organisation des Paramètres et thème

- Le menu suit ce que chaque page règle, avec un titre par groupe, au lieu des moitiés « client » et « serveur »
  d'OpenCode : Application (Préférences, Apparence, Notifications, Raccourcis, Import et export), Comptes (Comptes, Modèles,
  Rôles), Agent (Personnalisation, Autorisations, Navigateur, Projets), Connexions (Appareils, Serveur), Plugins (pages de plugins que l'app ne connaît pas) et Avancé.
  `RailGroup` dans `features/settings/src/host/dto.rs`, `titled_groups` dans `shell.rs`, place des pages des plugins
  dans `plugin_pages` (`apps/desktop/src/dialogs/settings/mod.rs`).
- Des pages de plugins sont des parties d'une autre page (`PluginPagePlace::Inside`, `pages/parts.rs`) : l'ordre des
  comptes ouvre la page Comptes, l'ancienne page Fournisseurs, et Confidentialité la finit ; Contrôle de l'ordinateur
  finit Autorisations ; l'import de conversations finit Import et export ; la liste des appareils finit Appareils (plugin `pairing`). Un lien, une
  commande ou un résultat de recherche vers une partie ouvre la page qui la contient, à sa hauteur (`parts::land`). Leur plugin reste éveillé tant qu'elle est affichée (`PARTS` dans
  `features/plugin-dormancy/src/dormant_sweep/settings.rs`). Un fournisseur déjà dans la liste des comptes n'est pas
  répété plus bas ; les autres (variables d'environnement, configuration) gardent leur section.
- « Accepter automatiquement les permissions » est en haut d'Autorisations, plus dans Préférences. Espaces de travail
  n'est plus dans le menu : une ligne de Projets l'ouvre, avec un retour.
- Préférences est découpée en Application, Sessions, Saisie et Terminal (`pages/general.rs`) ; les marques de commandes
  des cinq shells sont repliées sous Terminal.
- « Garder l'écran allumé » (Préférences › Application, `keepScreenOn`) : pendant les tâches (par défaut), toujours ou
  non. Windows se verrouille quand l'écran s'éteint, et un portable en « veille moderne » peut alors suspendre les
  programmes : `keep_awake.rs` retient donc l'écran et pas seulement le système. Il remplace l'interrupteur du plugin
  `pairing`, dont l'ancien choix est repris une fois.
- Expérimental : la page Rôles est toujours affichée et Sources est activé par défaut (`prefs.rs`) ; les onglets en veille et la nouvelle chronologie
  du mode code ne sont plus proposés.
- Les outils de développement (plugin `debug`, section Développeur, Rewind et son enregistreur, panneau de réglage de
  Rune) n'existent que dans les builds avec `debug_assertions` (`devTools` du service Diagnostics pour les plugins).
- Personnalisation a sa ligne dans la barre latérale (`shell/view/sidebar.rs`). Le menu « + » n'a que
  « Personnaliser… » et « Instructions du projet… ». « Changer de compte » ouvre la liste des comptes. « Se connecter »
  d'un serveur MCP dans Personnalisation ouvre sa vraie connexion (commande cachée `details.mcp-sign-in`). Le menu
  Aide n'a plus le forum d'OpenCode.
- Thème par défaut « CloseCode » (id `oc-2` conservé pour les réglages déjà enregistrés) : gris légèrement chauds à la
  Claude et Codex, sans noir pur (`apps/desktop/assets/theme.json`, `themes.json`, copie web dans
  `crates/opencode-ui/src/themes/web.rs`, aperçu dans `theme_swatch.rs`).
- Dans une page de Paramètres d'un plugin, une liste ou une carte se remplit avec `surface-1`, comme les cartes
  natives, jamais avec `bg-weak` (le fond le plus sombre) ; texte secondaire en `text-muted`, 13 sur 18.

### Navigation (interface à la Codex / Claude)

- Toujours la barre latérale, jamais les onglets en haut d'OpenCode : `NavMode` vaut `Sessions` par défaut et un
  mode `"tabs"` enregistré est relu comme la barre latérale (`features/settings/src/new_navigation.rs`). Le choix
  Onglets / Barre latérale n'apparaît plus dans Paramètres › Préférences (`pages/general.rs`, recherche dans
  `search/mod.rs`) ; `pages/sidebar_nav.rs` reste en place pour les fusions.
- Ligne « Paramètres » fixe en bas de la barre latérale (`apps/desktop/src/shell/view/sidebar.rs`,
  `settings_row`) : un clic ouvre les Paramètres, un second les ferme ; raccourci affiché au survol (Ctrl+,).
- « Déplacer vers », dans le menu d'une session : un autre projet du serveur, ou un dossier choisi dans la fenêtre du système
  (`shell/navigation/move_session.rs`, `POST /api/session/:id/move`). L'historique suit.
- Paramètres › Projets montre tous les projets en une liste. En retirer un l'enlève de CloseCode sans toucher à son dossier.
  Un projet qui a des sessions quitte seulement la liste de cette fenêtre, sessions gardées ; sans session, le serveur
  l'oublie. Dans les deux cas, rien n'est définitif : rouvrir son dossier, y ouvrir, y créer ou y déplacer une session le
  ramène. La liste est `removedProjectIDs` (`features/projects/src/lib.rs`), et non le `closedProjectIDs` d'OpenCode, dont
  les restes cachaient des sessions sans rien pour les revoir.
- Barre latérale : les sessions sont rangées par projet, chaque projet se replie et porte un « + » (nouvelle session dedans)
  et un menu (`shell/navigation/list/section.rs`). Un projet ouvert y reste même sans session. Les réglages de la liste
  proposent aussi par statut, ou sans groupe. OpenCode a ce rangement mais ne le propose plus (`GroupBy::effective`). Une session pas encore
  envoyée est en tête de son projet, ou sous « Aucun projet » en bas de la liste (`navigation/drafts.rs`) ; OpenCode les
  met toutes au-dessus de la liste.
- Un dossier, un projet. OpenCode crée un second projet quand un dossier devient un dépôt ou reçoit un remote : le nouveau
  reprend le nom, l'icône, la couleur et les commandes de l'ancien, archivé s'il n'a pas de session (`replaceTwins`,
  `packages/core/src/project.ts`). La barre latérale réunit ceux qui restent (`shell/navigation/source/twins.rs`).
- Choisir « Aucun projet » ne crée plus un dossier à chaque fois : les brouillons attendent dans un seul dossier commun, et la
  session reçoit le sien à sa création, au premier envoi (`Project.claimScratch`, `packages/core/src/project.ts`). OpenCode laisse un
  dossier vide derrière chaque brouillon jamais envoyé.
- Une session « Aucun projet » garde son dossier à elle, même quand le dossier personnel est ouvert comme projet. Le dossier de
  config, où le serveur s'occupe des comptes, n'est plus ajouté aux projets (`packages/core/src/location.ts`).

### Import et export (plugin `packages/desktop/plugins/backup`)

- Paramètres › Import et export met dans un seul fichier `.closecode` tout ce qui n'est pas un compte connecté : projets complets
  (sessions, fichiers, réglages, automatisations, autorisations accordées), sessions sans projet, configuration commune
  (instructions, agents, skills, commandes, mémoire, serveurs MCP, plugins, fournisseurs API, thèmes, autres réglages) et préférences
  de l'app. En choisissant un projet, on coche ses sessions une par une. Les sous-agents suivent leur session.
- Jamais dans le fichier : les comptes, l'acceptation automatique et ce qui dépend de l'ordinateur
  (`features/settings/src/portable.rs`), l'historique Git, ce que Git ignore, les fichiers de plus de 200 Mo, les pages
  publiées et les instantanés. Sans « Inclure les clés », les clés de la configuration deviennent `<SECRET>` et les
  secrets, les `.env` et les `opencode.json` de sous-dossiers qui déclarent des serveurs, plugins ou fournisseurs restent dehors.
- L'import montre d'abord ce qui est nouveau, différent ou déjà là, et demande confirmation avant de remplacer quelque
  chose ou d'ajouter un programme. Une session ou un fichier déjà présent n'est jamais écrasé. Un élément de configuration
  remplacé est gardé, clés comprises, dans `<data>/backups/config-<date>.json`, qui s'importe aussi. Les automatisations arrivent en
  pause, une session perd ses accords « toujours autoriser », et un projet passe par la question de confiance.
- Un projet va dans le même dossier s'il existe, sinon dans le projet du même nom, sinon dans `~/CloseCode/<nom>` ; un bouton
  le change. Pour garder l'historique Git : cloner d'abord le dépôt, puis importer dans ce dossier.
- Serveur : `packages/core/src/archive.ts`, `archive/file.ts` (gzip d'un enregistrement JSON par ligne, lu et écrit au fil de l'eau ;
  une ligne `end` prouve que le fichier est entier), `archive/folder.ts` (fichiers, chemins refusés) et `customize/transfer.ts`
  (configuration). Routes `/api/experimental/archive` : liste, `export`, `open`, `import`, et `job` pour suivre le travail en cours, un
  à la fois. Tests : `archive.test.ts`, `customize-transfer.test.ts`.
- Le fichier est lu et écrit par le serveur. Avec un serveur distant ou dans un navigateur, l'export va dans les
  téléchargements de l'ordinateur du serveur, et l'import demande le chemin du fichier.
- Contrat des plugins : `App.Preferences`, `App.SetPreferences` (`Workspace.PickTextAsync` ne sert plus à cette page).

### Transfert de conversations (Claude Code, Codex)

- Paramètres › Import et export (plugin `packages/desktop/plugins/transfer`, commande « Importer des
  conversations… » dans la palette) liste les conversations que Claude Code (`~/.claude/projects/*/*.jsonl`, ou
  `CLAUDE_CONFIG_DIR`) et Codex (`~/.codex/sessions` et `archived_sessions`, ou `CODEX_HOME`) gardent sur l'ordinateur
  du serveur, et les importe une à une ou toutes. Une conversation importée apparaît dans la barre latérale, dans
  le projet du dossier où elle travaillait (le dossier personnel si ce dossier n'existe plus), et continue avec
  n'importe quel modèle et compte. L'originale n'est pas touchée.
- Serveur : `packages/core/src/session/external.ts` lit les fichiers et les convertit en transcription OpenCode,
  importée par `SessionTransfer` comme un export. Claude Code : une étape par message d'API, résultats d'outils
  rangés dans leur appel, sous-agents (`isSidechain`), rappels système et échos de commandes écartés. Codex : les
  `response_item`, sans le contexte que Codex ajoute (`<environment_context>`, instructions AGENTS.md…), une
  nouvelle étape après des résultats d'outils. Résultats d'outils coupés à 30 000 caractères.
- L'ID de session vient de celui de la conversation (`ses_claude_<id>`, `ses_codex_<id>`) : un second import
  retrouve la même session au lieu d'en créer une autre. Origine gardée dans les métadonnées (`closecode.import`).
- Routes `GET /api/experimental/transfer` et `POST /api/experimental/transfer/import`
  (`packages/protocol/src/groups/transfer.ts`, `packages/server/src/handlers/transfer.ts`). Test :
  `packages/core/test/session-external.test.ts`.
- Pas encore : ChatGPT et claude.ai (via leur export ZIP officiel), et un bouton « Ouvrir » après l'import (les
  plugins n'ont pas d'API pour ouvrir une session).
- `bun run generate` échouait sous Windows (chemins tirés de `URL.pathname`) : les scripts de
  `packages/cli-rs/script` utilisent `fileURLToPath`.

### Appareils connectés et app iPhone (PWA)

- Paramètres › Appareils, « Appareils connectés » (plugin `packages/desktop/plugins/devices`), liste les appareils appairés par QR
  code : système et navigateur (d'après leur user agent), date d'appairage, dernière activité, adresse si connue,
  badge « Cet appareil ». La liste se relit toutes les 4 s tant que la page est ouverte. « Déconnecter » (un appareil) ou « Tout déconnecter » coupe l'accès après confirmation.
- Serveur : chez OpenCode, un jeton d'appairage était `<expiration>.<mac>`, enregistré nulle part, valable 400
  jours et révocable seulement en changeant le mot de passe du serveur. Le fork le remplace par
  `<appareil>.<mac>` (`packages/server/src/auth.ts`) : chaque code utilisé enregistre un appareil dans
  `packages/server/src/devices.ts`, et le jeton n'est accepté que tant que l'appareil est enregistré. La liste est
  dans le dossier d'état du serveur (`paired-devices-<empreinte du mot de passe>.json`, droits 0600), jamais dans
  Documents. Les anciens jetons ne sont plus acceptés : un appareil appairé avant doit l'être de nouveau.
- Routes `GET /api/experimental/devices` et `DELETE /api/experimental/devices/:deviceID`
  (`packages/protocol/src/groups/devices.ts`, `packages/server/src/handlers/devices.ts`). Tests :
  `packages/server/test/auth.test.ts`, `packages/server/test/process.test.ts`.
- Limite : une connexion déjà ouverte (flux d'événements, terminal en direct) n'est pas coupée par la révocation ;
  toute nouvelle demande de l'appareil est refusée.
- App web (iPhone, « Sur l'écran d'accueil ») : `packages/desktop/apps/web` renommée CloseCode (manifeste, titre,
  icônes `pwa/icons` tirées de `apps/desktop/assets/icon/logo.svg`). Compilation : `pwsh scripts/web.ps1 -NoServe`
  dans `packages/desktop` (cible `wasm32-unknown-unknown` et `wasm-bindgen-cli` à la version du `Cargo.lock`), avec
  `$env:WASM_BUDGET_RAW_MB = '36'` : avec les ajouts du fork, `app_bg.wasm` dépasse de peu le plafond de 35 Mio
  d'OpenCode (35,03 Mio).

### Fonctions reprises de Claude Code et Codex

- Rembobinage au choix (conversation, code ou les deux) : OpenCode ne savait revenir qu'aux deux à la fois.
  Rembobiner arrête d'abord l'équipe de la conversation et remet aussi les fichiers changés par ses membres depuis ce
  message. Une étape d'un membre commencée avant ce message n'est pas annulée.
  `/rewind` choisit le message puis ce qui revient ; le bouton et le clic droit d'un message proposent les trois
  choix. « Conversation seule » passe `files: false` à `revert/stage` ; « Code seul » appelle
  `POST /api/experimental/session/:id/files/restore` (`SessionRevert.restoreFiles`), qui répond avec l'instantané pris
  juste avant : « Annuler » le renvoie. Côté app : `features/history/src/rewind/{menu,files}.rs`, et le dialogue de
  `/fork` (`Purpose`). Comme pour le reste, seuls les fichiers d'un projet Git ont des instantanés.
- `/security-review` (`packages/core/src/plugin/command/security-review.txt`) : revue de sécurité des changements
  non commités, d'un commit, d'une branche ou d'une PR, comme celle de Claude Code. Seules les failles exploitables
  sont signalées, avec gravité, scénario d'attaque et correctif.
- `/merge-worktree` (`packages/core/src/plugin/command/merge-worktree.txt`) : une session lancée dans son propre
  arbre de travail (« Exécuter la session dans » › nouvel arbre de travail, ou Préférences pour toutes les nouvelles
  sessions) commite son travail et fusionne sa branche dans le checkout principal. Elle s'arrête plutôt que de
  toucher à des changements non commités, de changer de branche, de pousser ou de supprimer l'arbre.
- Mémoire automatique : la « home memory » d'OpenCode (dossier `files/memory` dans le dossier de données de l'app,
  jamais Documents, et une session de maintenance quotidienne) est activée aussi dans les versions publiées
  (`onInReleases` dans `packages/schema/src/config/flag.ts` : les options activées par défaut, les mêmes dans tous les
  builds, pour que l'app propose au modèle les outils d'un OpenCode publié ; `OPENCODE_FLAGS=all` pour tout essayer en
  développement). Elle a deux niveaux, chacun avec un index `MEMORY.md` (200 lignes au
  plus) chargé tout seul (`packages/core/src/instructions/builtins.ts`), comme celui de Claude Code :
  - la mémoire générale (`files/memory`), pour ce qui vaut partout, chargée dans chaque session ;
  - celle de chaque projet (`files/memory/projects/<dossier>-<empreinte>`), chargée seulement dans les sessions de ce
    projet, quel que soit l'agent ou le compte. L'empreinte est celle du dossier principal : les arbres de travail
    partagent la mémoire, deux dossiers du même nom ont chacun la leur, et passer un dossier sous Git ne la perd pas ;
    déplacer ou renommer le dossier, si. Une session sans projet n'a que la mémoire générale.

  La maintenance quotidienne range chaque conversation dans la mémoire de son projet et sort de l'index général ce
  qui n'en concerne qu'un. Désactivation : `OPENCODE_FLAGS=-home_memory` ou `experimental.home_memory: false`.
- Notifications sur iPhone (iOS 16.4 et plus, app ajoutée à l'écran d'accueil) et Android : Web Push standard
  (`packages/core/src/push/web.ts`, chiffrement RFC 8291 vérifié par l'exemple de la RFC dans
  `packages/core/test/push-web.test.ts`, clé VAPID gardée dans la base de l'app). L'app web propose une fois
  d'activer les notifications (`offerWebPush` dans `packages/desktop/apps/web/boot.js`) puis envoie son abonnement
  à `/api/experimental/webpush` ; son service worker affiche les notifications et ouvre la session touchée. Le
  serveur envoie ce qu'il envoie à l'app téléphone d'OpenCode (session terminée, question ou permission en
  attente), selon la cloche de chaque session. Chaque abonnement retient l'accès qui l'a créé (l'appareil, ou le mot de passe
  du serveur) : déconnecter l'appareil ou changer le mot de passe l'efface (`PushWeb.keep`). Le téléphone doit joindre le serveur par HTTPS, comme pour la PWA.
- Approbations automatiques, comme l'« auto mode » de Claude Code et l'« auto-review » de Codex : Réglages › Autorisations
  a deux réglages séparés : « Accepter automatiquement les demandes » (`auto_accept`) et « Contrôle des actions par une IA »,
  qui écrit `experimental.approvals` (`rules`, par défaut, ou `auto` ; un projet peut activer le contrôle, jamais le couper).
  En `auto`, `Permission.assert` (`packages/core/src/permission.ts`) soumet à une IA chaque action que seule une règle
  générale autorise. `packages/core/src/permission/review.ts` dit lesquelles : ni les lectures, ni les fichiers du projet, ni
  les commandes connues pour ne faire que lire ; une règle précise ou un « Toujours autoriser » dispense aussi du contrôle, et
  une règle « demander » s'adresse toujours à vous. L'IA (`packages/core/src/plugin/approvals.ts`) est le petit modèle du
  compte de la session, sinon son modèle. Elle ne voit que vos messages et l'action, jamais les résultats d'outils ni ce que
  dit l'agent, pour qu'une page piégée ne puisse pas plaider sa cause. Une action jugée risquée, ou un contrôle qui échoue
  (quota, réseau, réponse illisible), affiche une demande avec la raison, même si l'app accepte tout ; une
  automatisation qui envoie un message à l'agent attend votre réponse, et le téléphone est prévenu ; seule une automatisation
  de code, sans personne pour répondre, voit l'action refusée. C'est un filet de sécurité, pas une garantie : l'IA peut se tromper.
  Quitter le bac à sable (`unsandboxed`) n'est plus couvert par la règle générale : l'app demande, ou l'IA juge en `auto`.
- Contrôle de l'ordinateur (« computer use »), comme dans Claude Code et Codex, sous Windows : l'agent voit l'écran et
  utilise la souris et le clavier. Désactivé par défaut ; Réglages › Autorisations › Contrôle de l'ordinateur
  (`packages/desktop/plugins/computer`) écrit `experimental.computer`, lu dans la configuration de l'utilisateur seulement :
  un projet ne peut pas l'activer. Trois outils (`packages/core/src/plugin/computer.ts`) : `computer_access` demande votre
  accord application par application (permission `computer`, jamais couverte par la règle générale ni par « accepter
  automatiquement » ; seule votre configuration globale, ou un agent qui s'y trouve, peut l'autoriser d'avance : la
  configuration et les agents d'un projet peuvent seulement l'interdire ou faire demander), valable pour la session ou, avec « Toujours », pour le projet ; `computer_background` travaille en arrière-plan et `computer` avec la souris, chacun enchaînant des
  actions avant de rendre une capture. Trois niveaux (`packages/core/src/computer/apps.ts`) : aucun accès
  (l'agent ne peut même pas demander), lecture seule, accès complet. Navigateurs, terminaux et éditeurs en lecture seule,
  le reste en entier ; gestionnaires de mots de passe, écrans de sécurité de Windows et applications d'agents toujours
  refusés. Ces niveaux sont les valeurs par défaut : la même page
  les change par catégorie ou pour une application (`experimental.computer_levels`, configuration de l'utilisateur
  seulement, relu à chaque action), sans jamais ouvrir ce qui est toujours refusé. `GET /api/experimental/computer/app`
  liste les applications à qui en donner un. Une règle `deny` sur `computer` et une application
  (`*paint*`) la refuse aussi.
  `closecode-computer.exe` (`packages/desktop/apps/computer`, posé à côté de l'app par l'installateur, nommé au serveur par
  `OPENCODE_COMPUTER_BIN`) fait les captures et les gestes, et revérifie chaque règle juste avant d'agir : fenêtres non
  autorisées noircies dans les captures, clic refusé hors d'une application autorisée, frappe refusée si une autre passe
  devant, raccourcis de Windows réservés à l'Explorateur autorisé, attente quand vous utilisez la souris ou le clavier. Un
  cadre bleu lumineux entoure l'écran où l'agent travaille, un anneau suit le pointeur et s'élargit à chaque clic, et un
  bandeau attaché au haut de la fenêtre CloseCode, avec une pastille animée, rappelle qu'Échap l'arrête (`src/notice.rs`). La fenêtre CloseCode se réduit dans un coin, au-dessus des autres,
  et s'écarte quand l'agent doit cliquer dessous ; elle reprend sa place ensuite, même si l'assistant plante
  (`apps/desktop/src/workspace/system/computer_use.rs`). Rien de tout cela n'apparaît dans les captures de l'agent. Échap arrête l'agent, met fin à son tour et retire ses accords (une vraie
  touche : celles que l'agent envoie ne comptent pas). Si l'agent est membre d'une équipe, Échap arrête toute l'équipe. Un seul agent à la fois a l'ordinateur. Il le
  rend avec l'action `release`, dès qu'il passe à un autre outil, après une minute sans action, ou à la fin de son tour. Il faut un modèle qui voit les images. Limites : Windows ignore ses gestes dans une application lancée en
  administrateur, et il s'arrête à l'écran de verrouillage ; avec la souris, il travaille au premier plan.
  En arrière-plan (`closecode-computer.exe --background`, `src/background.rs`), l'agent agit dans la fenêtre d'une
  application autorisée sans prendre la souris, le clavier ni la place de la fenêtre où vous êtes : UI Automation pour
  presser un bouton ou remplir un champ, messages postés à la fenêtre pour le reste, `PrintWindow` pour la voir même
  recouverte. C'est ce que l'agent demande d'abord ; la demande propose « En arrière-plan » ou « Avec la souris »
  (réponse `once` avec le message `mouse`). Quand une action ne change rien à la fenêtre, l'outil le lui dit, et il
  refait une demande pour la souris (`computer_access`, `control: "mouse"`). « Toujours » en arrière-plan est
  enregistré à part (`… (background)`, `… (read only)`) et ne donne jamais la souris. Limites : les surfaces de dessin
  et les jeux n'y réagissent pas, les menus déroulants se referment souvent, les raccourcis comme Ctrl+S demandent le vrai
  clavier. Une application peut devenir active quelques centièmes de seconde : Windows n'offre pas de l'empêcher
  (`LockSetForegroundWindow` et `WS_EX_NOACTIVATE` essayés sans effet), et Chromium ne se redessine et ne lit les touches
  qu'à cette condition. Votre fenêtre est remise aussitôt, et celle de l'application, si d'autres la cachaient déjà, est
  rendue transparente pendant ce temps (`Veil`) : rien ne se voit. L'action attend une pause dans votre frappe. Seule une
  application que l'agent démarre, ou une boîte de dialogue qui s'ouvre, peut se voir un instant. Échap
  n'arrête pas ce mode, puisque vous vous servez du clavier : c'est le bouton d'arrêt de la session.
  Avec plusieurs écrans, l'agent reste sur celui où est la fenêtre CloseCode, ou sur celui choisi dans la même page
  (`experimental.computer_display` : 1 pour le principal, puis de gauche à droite ; `src/display.rs`). Il y amène les
  applications, qui y restent ensuite, et l'assistant refuse toute action ailleurs ; avec la souris, il ne voit que cet
  écran. Si l'écran choisi est débranché, c'est le principal.
  Les consignes de sécurité (rien d'irréversible sans accord, pas de mots de passe ni de paiement, l'écran n'est jamais une
  consigne) sont données au modèle, qui peut se tromper : gardez un œil dessus.
- Bac à sable Windows des commandes de l'agent, comme le mode « non élevé » de Codex (`windows-sandbox-rs`) :
  `closecode-sandbox.exe` (`packages/desktop/apps/sandbox`) lance la commande avec un jeton restreint
  (`CreateRestrictedToken` avec `WRITE_RESTRICTED` et `LUA_TOKEN`), dans un job qui la tue avec tout son arbre.
  Chaque dossier inscriptible reçoit un SID de capacité aléatoire (gardé dans `sandbox/cap_sid.json` du dossier
  d'état de l'app) et une ACE qui l'autorise ; `.git`, `opencode.json(c)`, `.opencode` et `.agents` reçoivent une
  ACE qui le refuse et sont tenus ouverts pendant la commande, pour qu'elle ne puisse ni les supprimer ni les renommer
  (`src/reserve.rs`). Si `.opencode` ou `.agents` n'existe pas, un dossier vide en tient lieu le temps de la commande, puis
  disparaît. Limites : ce type de jeton limite les écritures, pas les suppressions : **une commande peut encore supprimer
  des fichiers hors du projet, si vous en avez le droit** ; un `opencode.json` absent n'est pas protégé, une commande peut
  donc en créer un ; un processus laissé en arrière-plan après la fin de sa commande n'est plus retenu.
  Les lectures ne sont pas limitées. Sans réseau, proxys, pip, npm, cargo et git sont mis hors ligne et ssh/scp
  remplacés par des scripts qui échouent : comme chez Codex, c'est consultatif, un programme peut passer outre.
  Réglages › Autorisations (`packages/desktop/plugins/sandbox`) écrit `experimental.sandbox` (`mode` :
  `off` par défaut, `workspace-write` ou `read-only` ; `network` ; `writable_roots`). `Shell.create`
  (`packages/core/src/shell.ts`, `packages/core/src/sandbox.ts`) enveloppe les commandes locales de
  l'agent et toutes les automatisations shell (rien ne dit qui les a créées), pas les terminaux de l'utilisateur. Quand le bac à sable bloque une commande légitime, l'agent peut la
  relancer avec `unsandboxed: true`, ce qui demande la permission `unsandboxed` (règles de permission
  habituelles, et jamais « accepter automatiquement »). Ce paramètre n'est décrit au modèle que si le bac à sable est actif.
  Un projet peut activer le bac à sable, jamais couper ni élargir celui de l'utilisateur (`Sandbox.settings`),
  ni autoriser `unsandboxed` : seule votre configuration globale le peut. Sans `closecode-sandbox.exe` (posé à côté de l'app par l'installateur, et nommé au
  serveur par `OPENCODE_SANDBOX_BIN`, comme le fait `script/fork/dev.ps1`), une commande à mettre en bac à sable échoue au lieu de
  tourner sans. Vérifié par `packages/core/test/sandbox.test.ts`, sous Windows avec `OPENCODE_SANDBOX_BIN`.
  Pas fait : le mode « élevé » de Codex (comptes Windows dédiés, pare-feu bloquant vraiment le réseau), qui demande
  les droits administrateur à l'installation.

- **Programmes d'un projet, sur accord** (`packages/core/src/config/trust.ts`, plugin `sandbox/trust.js`) : OpenCode exécute dès
  l'ouverture les extensions d'un dépôt (`.opencode/plugins`, `plugins`), ses serveurs MCP et les commandes de sa config
  (`shell`, formateurs, `identities` de type `command`). CloseCode les retient jusqu'à une réponse, demandée à
  l'ouverture du projet. Chaque programme a son interrupteur, dans la question puis dans les réglages du projet, onglet
  Autorisations (`/api/experimental/customize/trust`, clés `off` : `plugin:…`, `server:…`, `command:…`).
  - Le plugin dort au démarrage : la première fois qu'un projet s'affiche, l'app le réveille pour qu'il pose la question
    (`plugin_host/runtime/project_wakes.rs`).
  - La réponse vaut pour le dossier principal du dépôt, donc aussi ses worktrees et ce qu'un `git pull` y ajoute. Elle est
    dans les données de l'app (`project-trust.json`), jamais dans le dépôt. Un fichier illisible fait reposer la question.
  - Ce que l'utilisateur ajoute lui-même à un projet depuis les Paramètres ne pose pas la question. Le dossier personnel et la
    config commune ne sont pas concernés.
  - Toute commande `serve` l'applique, y compris derrière l'interface en terminal, qui ne sait pas poser la question :
    `OPENCODE_DISABLE_PROJECT_TRUST=1` le coupe. Embarqué par le SDK, le serveur garde le comportement d'OpenCode.
  - Limite : un projet peut encore déclarer un fournisseur à lui, dont la clé est lue dans une variable ou un fichier.

### Confidentialité et identité

- Aucune télémétrie. OpenCode n'embarque pas de service d'analyse, mais plusieurs envois restaient ; ils sont coupés :
  - Claude Code lancé par l'app (réponses et connexion) : métriques, rapports d'erreur, commande de retour et
    sondages (`PRIVACY_ENV` dans `plugin/provider/claude-agent/claude/query-options.ts`).
    `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` n'est pas posé : il couperait aussi la vérification du mode rapide ;
  - journaux et traces OpenTelemetry : `OTEL_EXPORTER_OTLP_ENDPOINT` ne suffit plus, il faut aussi
    `OPENCODE_OTEL=1` (`packages/util/src/observability.ts`) ; les traces de l'app de bureau, envoyées à
    `127.0.0.1`, demandent `OPENCODE_RUNE_OTEL=1` ;
  - recherche de mises à jour de la CLI (`OPENCODE_DISABLE_AUTOUPDATE` vaut `1` par défaut), notes de version
    d'`opencode.ai` (`plugins/updater/init.js`) et nombre de contributeurs demandé à GitHub par la page À propos ;
  - icônes des sites à côté des liens, demandées à Google ou au site (`ASKS_FOR_SITE_ICONS` dans
    `crates/session-view/src/images/markdown.rs`) ;
  - le skill `report`, qui publiait un diagnostic de la machine sur le GitHub d'OpenCode, et les liens « Partager un avis »
    et « Signaler un bug » de l'app, qui menaient chez OpenCode.
- Catalogue des modèles (`models.opencode.ai`) : une fois par jour au lieu de toutes les cinq minutes, et jamais avec
  `experimental.model_catalog: false` dans la configuration globale (`packages/core/src/models-dev.ts`).
- Identité : les services distants voient `opencode/latest/<version d'OpenCode>/<client>` (`App.useragent`), jamais la
  version ni le canal du fork, qui n'existent chez aucun OpenCode. **Après une fusion d'OpenCode, reporter la version
  de `packages/core/package.json` dans `UPSTREAM_VERSION`** (`packages/core/src/app.ts`) : `app.test.ts` échoue sinon.
  Les serveurs MCP reçoivent la même version. Le nom CloseCode reste partout dans l'app, et hors de ce qui part chez un
  fournisseur : le modèle lit les chemins cités dans ses consignes, d'où `%LOCALAPPDATA%\opencode-server` et
  `%TEMP%\opencode`. Il reste visible de lui : vos propres chemins et textes, la mémoire et ses dossiers, les outils de
  contrôle de l'ordinateur et `unsandboxed` quand vous les activez. **À vérifier après une fusion** : comparer les
  requêtes de cet arbre et de l'OpenCode de même version, avec un faux fournisseur qui les enregistre.
  L'identifiant du projet, tiré de son historique Git, n'est envoyé qu'aux serveurs d'OpenCode ; les autres
  fournisseurs reçoivent celui qu'OpenCode envoie hors de tout projet.
- Non retenu : se faire passer pour l'app officielle Codex ou Claude Code. L'app se présente comme OpenCode, dont
  elle est un fork, y compris auprès de Claude Code (`CLAUDE_CODE_ENTRYPOINT`).
- Paramètres › Comptes › Confidentialité (`plugins/accounts/privacy.js`), et une ligne dans les paramètres de chaque compte :
  l'état par défaut de l'entraînement chez le fournisseur et un bouton vers sa page de réglages. Aucun fournisseur
  ne documente d'API pour lire ou changer ce réglage : l'app ne peut pas le faire elle-même.

### Distribution Windows

- Tant que les mises à jour sont coupées, rien n'en parle dans l'app : ni section de Paramètres, ni recherche, ni
  commande, ni menu Aide (`UPDATES` dans `plugins/updater/{init,app}.js`).
- Mises à jour automatiques désactivées (`packages/desktop/features/updater/src/config.rs`) : le service de mise
  à jour d'OpenCode installerait l'application officielle à la place du fork.
- `script/fork/build-windows.ps1` : compile le serveur du fork (`packages/cli`) et l'embarque comme
  `opencode-cli.exe` (option `OPENCODE_FORK_CLI` ajoutée à `apps/installer/scripts/package.ps1`), puis produit
  l'installeur sous un nom, un identifiant et un schéma d'URL propres (`CloseCode`,
  `dev.closecode.desktop`, `closecode`) : il s'installe à côté d'un OpenCode officiel, pas par-dessus. Le script
  compile aussi la page web de l'iPhone, embarquée dans le serveur (`-SkipWeb` reprend la dernière construite).
- Dossiers de l'app installée, séparés de ceux d'un OpenCode officiel et du mode dev, pour l'utilisateur Windows courant
  (sans droits administrateur). Rien n'est écrit dans Documents.

  | Contenu | Dossier |
  | --- | --- |
  | Programme | `%LOCALAPPDATA%\Programs\CloseCode` |
  | Fenêtres, onglets, brouillons, copie du serveur en cours | `%APPDATA%\CloseCode` |
  | Conversations, comptes, réglages, journaux du serveur | `%LOCALAPPDATA%\opencode-server\{data,config,state,cache}` |
  | Moteurs navigateur et Office, caches et journaux de l'app | `%LOCALAPPDATA%\CloseCode` |

  Jusqu'à la 0.1.2, les données du serveur étaient dans `%LOCALAPPDATA%\CloseCode\server` : la première ouverture les déplace
  (`dirs::move_home`) et laisse un lien à l'ancienne adresse ; si le serveur tourne encore, ce sera à l'ouverture suivante.

  L'app fixe `CLOSECODE_HOME` au lancement (`dirs::claim_own_home`) ; le serveur
  (`packages/util/src/global-roots.ts`) et l'app (`local_service::own_home`) en déduisent les mêmes dossiers. Pas de
  variable `XDG_*` : git et les commandes de l'agent les liraient aussi. Le port par défaut diffère de celui du mode
  dev : les deux peuvent tourner en même temps. La désinstallation arrête le serveur et garde les données, sauf si la case est cochée ; le dossier `projects` de `opencode-server`, qui contient le travail de l'utilisateur, reste dans tous les cas.
- Moteurs du navigateur intégré et des aperçus Office : aucun serveur ne publie ceux du fork, l'installeur les contient
  donc (`engines/`, source `app:engines/…` résolue par `net_trust::sidecar::installed_source`), s'ils ont été construits
  par `engines.ps1`. Leur SHA-256 est fixé à la compilation.
- L'installeur n'est pas signé : Windows SmartScreen peut afficher un avertissement au premier lancement.
- Icône : un C carré refermé par un loquet, sur tuile sombre. Source unique
  `packages/desktop/apps/desktop/assets/icon/logo.svg` ; toutes les tailles (`.ico`, `.icns`, PNG Linux et web,
  `icon-dev` et `icon-prod`) en sont rendues. Le logotype dessiné dans l'app (écran de démarrage, nouvelle session,
  écran de connexion, page À propos, easter egg) affiche « closecode » dans le style en blocs d'OpenCode, dans la même boîte de
  234×42 unités : lettres de 21 unités au lieu de 24, le « l » sur 12. Il est recopié dans `splash.rs`,
  `surfaces/egg.rs`, `connect_screen/view.rs`, `features/settings/src/pages/about.rs` et `features/egg` (`view.rs`, `draw.rs`, grille de
  `pins/mod.rs`, pivots de `lodger/mod.rs`) : en cas de conflit avec OpenCode, garder notre version. Les textes
  de l'interface disent CloseCode dans toutes les langues : `script/fork/brand-locales.mjs` écrit la couche
  de traductions `locales/closecode` (dernière de `locales.json`, elle l'emporte sur celles d'OpenCode) et renomme
  les catalogues des plugins. Gardent le nom OpenCode : Console, Go, Zen, modèles gratuits, versions
  du serveur et de la CLI (WSL, SSH), import depuis OpenCode Desktop, marque déposée et commandes `opencode`.
  Le script garde ce que `closecode/{en,fr}.json` contient déjà (traductions écrites à la main, un seul nom par chose) et
  remet les textes de plugins du fork (`PLUGIN_OWN`) ; les traductions françaises qui manquent aux plugins d'OpenCode sont dans leur
  `locales/fill/fr.json`. Après une fusion d'OpenCode : prendre leur version des catalogues de plugins, puis relancer le script. La clé de métadonnées `opencode_fork.accounts` garde son nom pour les sessions existantes.
- Page de retour de connexion (navigateur, `packages/core/src/oauth/page.ts`) : textes et logotype CloseCode. Quand
  ChatGPT refuse l'échange du code, le message donne la raison renvoyée par OpenAI (`refusalReason` dans
  `packages/core/src/plugin/provider/chatgpt.ts`) au lieu du seul code HTTP.
- Édition de fichiers dans le panneau latéral : `packages/desktop/features/files/src/edit.rs`. Le crayon de la
  barre du fichier remplace la vue de code par un champ de texte ; ✓ (ou Ctrl+S) enregistre via
  `experimental.fs.write` (`Server::write_file`, `crates/opencode-kit/src/client/upload.rs`) puis relit le fichier,
  ✕ (ou Échap) annule. Fichiers texte jusqu'à 2 Mo. Branché dans `viewer/inner.rs`, `viewer/toolbar.rs`,
  `ops.rs`, `host.rs` (`FilesJob::WriteFile`) et le hash de version de `plugin_host/native/files.rs`. Textes dans la
  couche de traductions `locales/fork` (clés `closecode.*`). Scène de test : `--scene "Files/Editing"`.
- `.github/workflows/fork-build.yml` : compile toutes les versions, à la demande ou sur un tag `v*`. Les workflows
  d'OpenCode sont retirés (ils publiaient vers leurs services et tournaient à chaque push).

### Distribution macOS et Linux

- **Aucun paquet n'a encore été construit ni essayé** : ces scripts ont été écrits sous Windows. Le premier passage de
  `fork-build.yml` dira ce qui manque (paquets système surtout). Le code Rust de l'app passe `cargo check` depuis Windows pour
  Linux et macOS en x64 et arm64, et pour Windows arm64 (Zig comme compilateur C, sans édition de liens) : cela écarte les
  erreurs de compilation, pas celles de la construction des paquets ni de l'exécution.
- `script/fork/build-unix.sh` : pendant de `build-windows.ps1`, avec la même identité (`CloseCode`, `dev.closecode.desktop`,
  `closecode`). Il compile la page web, le serveur, les moteurs du navigateur et d'Office, puis passe par les scripts
  d'empaquetage d'OpenCode : `.dmg` sur macOS ; `.AppImage`, `.deb`, `.rpm` et `.tar.zst` sur Linux. Pas de compilation croisée.
- `.github/workflows/fork-build.yml` : Windows, macOS et Linux, chacun en x64 et arm64, à la demande (tout, ou une seule
  version) ou sur un tag `v*`. Dans un dépôt privé, une minute macOS en décompte dix du forfait GitHub, une minute Windows deux.
- Règle : seulement les versions qu'OpenCode prend en charge lui-même. Ce qui ne passe pas chez lui n'est pas réinventé.
- Claude Code : cherché aussi dans les dossiers de Homebrew et `/usr/local/bin`, puis dans l'app Claude et les extensions
  d'éditeurs (`claude/io.ts`). Sur macOS, sa connexion est dans le Trousseau, une entrée par dossier de compte : l'app
  suit le compte nommé dans `.claude.json`, et retire l'entrée (`claude auth logout`) quand on supprime un compte.
- Réglages ajoutés aux scripts d'OpenCode : `OPENCODE_RUNE_SLUG` (nom du paquet Linux, lu aussi par `linux_package_name`),
  `OPENCODE_RUNE_MAINTAINER`, `OPENCODE_RUNE_PRODUCT_NAME` (textes d'autorisation de macOS) et `CLOSECODE_ENGINES` (moteurs
  embarqués, trouvés à côté de l'exécutable : `Contents/Resources/engines`, `share/closecode/engines`). Sous Linux, le profil
  AppArmor du navigateur intégré porte notre nom et vise notre dossier.
- L'app macOS est signée « ad hoc », sans certificat Apple (payant) : au premier lancement, l'utilisateur doit l'autoriser
  dans Réglages Système › Confidentialité et sécurité.
- Le bac à sable et le contrôle de l'ordinateur n'existent que sous Windows : ailleurs, l'app n'en montre pas les réglages.
  La page web les montre toujours, car le serveur qu'elle ouvre peut être un PC Windows.
- Données : `~/Library/Application Support/{CloseCode,opencode-server}` sur macOS ; dossiers XDG `CloseCode` et
  `~/.local/state/opencode-server` sur Linux.

### Compiler en local

Les chemins du dépôt dépassent la limite de 260 caractères de Windows quand il est cloné dans un dossier profond :
cloner dans un chemin court (par exemple `C:\src\closecode`), ou `subst O: <dossier du dépôt>` puis travailler
depuis `O:\`.

```powershell
bun install
powershell -ExecutionPolicy Bypass -File script/fork/dev.ps1       # app de développement
powershell -ExecutionPolicy Bypass -File script/fork/engines.ps1   # une fois : navigateur intégré et aperçus Office
powershell -ExecutionPolicy Bypass -File script/fork/build-windows.ps1   # installeur, dans dist/fork
```

`script/fork/dev.ps1` lance `packages/desktop/scripts/dev-fast.ps1` avec le serveur du dépôt
(`OPENCODE_DESKTOP_CLI_DEV=<dépôt>\packages\cli`, et `OPENCODE_DESKTOP_SERVER_CHANNEL=local` pour que l'app lise
`service-local.json`, où ce serveur s'enregistre). Les plugins JS se rechargent à chaud, le serveur TypeScript
tourne depuis les sources, et seul le Rust modifié se recompile. Il sert aussi les moteurs construits par
`engines.ps1` (ports 47981 et 47982) et compile alors les aperçus Office.

Le bac à sable de certains outils (niveau d'intégrité « faible » posé sur le dossier du dépôt) bride tout programme
lancé depuis ce dossier : l'installeur ou le service des terminaux (`opencode-pty.exe`) échoue alors avec « Accès refusé ».
Les copier ailleurs avant de les lancer ; `dev.ps1` le fait pour ce service (`OPENCODE_PTY_BIN`).

La compilation complète de l'installeur prend plusieurs heures. `build-windows.ps1 -Fast` (LTO partielle) suffit pour
une mise à jour de tous les jours ; `-SkipWeb` et `-SkipServer` réutilisent la page web et le serveur déjà construits.
Après un changement Rust, `pwsh scripts/web.ps1 -Check` (depuis `packages/desktop`) vérifie en peu de temps que la page de
l'iPhone compile encore : ni l'app de développement ni les garde-fous ne la compilent.

Prérequis sous Windows : Git, Bun, Rust (`rustup`, la version vient de `packages/desktop/rust-toolchain.toml`),
Visual Studio Build Tools avec la charge de travail C++, et PowerShell 7. Si la première compilation échoue sur
« `zig.exe version` timed out » (l'antivirus analyse le Zig téléchargé plus de 15 s), installer Zig 0.17.0
(archive et SHA-256 dans `packages/desktop/crates/terminal/build_support.rs`) dans
`%LOCALAPPDATA%\seer\ghostty-vt\zig-x86_64-windows-0.17.0`, lancer une fois `zig version`, puis recompiler.

### Synchroniser avec OpenCode

`git fetch upstream; git merge upstream/dev`. Les modifications du fork sont localisées (fichiers ajoutés,
quelques lignes commentées « Fork (see FORK.md) ») pour limiter les conflits. Si la fusion réintroduit des
workflows dans `.github/workflows`, les retirer à nouveau (`git rm`), sauf `fork-build.yml`.

## Points d'extension (sans code)

Deux endroits portent un commentaire indicatif, sans aucune implémentation :

- `packages/core/src/model-resolver.ts`, dans `prepare` : l'endroit où l'identifiant d'un appel est choisi (`selectConnection` applique l'épinglage de la session) ;
  d'autres stratégies de sélection de compte pourraient y être ajoutées.
- `packages/plugin/src/effect/integration.ts`, au-dessus de `IntegrationOAuthMethodRegistration` : une nouvelle
  méthode de connexion s'ajoute comme un module enregistrant une méthode d'intégration.

## Avantages différenciants

Ces capacités sont la vision du fork : ce sont elles qui donnent à CloseCode un vrai edge sur les autres clients.

- **Rotation automatique des comptes à l'atteinte des quotas (fait).** Quand un compte atteint sa limite,
  CloseCode bascule automatiquement vers le compte suivant de la liste ordonnée dans les Paramètres, quel que soit
  son fournisseur : la session continue sans interruption, historique et contexte compris, même pendant le contrôle
  de l'ordinateur. Chaque compte peut être retiré de la rotation. Bascule coupée, CloseCode demande quel compte
  prend la suite. Détails dans « Moteur ».
- **Équipes d'agents spécialisés (fait).** Chaque agent a son brief, ses droits, ses comptes et ses modèles. Un chef
  répartit une demande, les agents travaillent ensemble dans le même projet et se passent leurs résultats sans
  intermédiaire. Détails dans « Équipes d'agents ».
- **Connexion avec un compte Claude à abonnement (fait).** Chaque abonnement Claude se connecte via le CLI officiel
  `claude`, dans un dossier qui lui est propre : pas besoin de clé API Anthropic, et autant de comptes que voulu.
- **DeepSeek : clés API officielles uniquement.** DeepSeek ne propose aucune connexion par compte pour les
  applications tierces. Se connecter « comme l'application DeepSeek Harness » demanderait d'imiter les en-têtes
  privés de ce client : ce n'est pas construit. Les clés API DeepSeek, en nombre illimité, entrent dans la rotation.
- **Identifiant d'appareil par profil : non retenu.** Présenter un faux identifiant d'appareil pour dépasser le
  plafond d'appareils d'un fournisseur contournerait une limite qu'il impose délibérément : ce n'est pas construit.
- Les conditions d'OpenAI et d'Anthropic interdisent de contourner leurs limites d'usage : répartir le travail sur
  plusieurs comptes reste à la discrétion et sous la responsabilité de l'utilisateur.

## Marques et licence

- Les marques « OpenCode », « Claude » et « ChatGPT » appartiennent à leurs détenteurs : l'application dérivée
  doit porter son propre nom et sa propre icône. Conserver le fichier `LICENSE` (MIT) d'OpenCode.
