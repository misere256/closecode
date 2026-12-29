<p align="center">
  <img src=".github/assets/closecode/logo.svg" width="96" alt="Logo CloseCode">
</p>

<h1 align="center">CloseCode</h1>

<p align="center">
  L'agent de code de bureau pour Windows qui réunit tous vos comptes ChatGPT, Claude et DeepSeek.
</p>

![Une conversation dans CloseCode](.github/assets/closecode/conversation.png)

CloseCode est un fork d'[OpenCode](https://github.com/anomalyco/opencode). Il en garde le moteur, les outils et les
sessions, et ajoute ce qu'il faut pour travailler avec plusieurs abonnements : le compte se choisit par conversation, et
quand l'un atteint sa limite, un autre prend la suite sans perdre l'historique.

## CloseCode et OpenCode en un coup d'œil

|                                       | OpenCode                                                   | CloseCode                                                             |
| ------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| Comptes                               | Plusieurs comptes, un seul actif à la fois par fournisseur | Un compte choisi par conversation, autant que vous voulez             |
| Limite atteinte                       | Vous changez de compte à la main                           | Un autre compte continue, ou le travail reprend à la réinitialisation |
| Agents                                | Des sous-agents pour déléguer                              | Des équipes qui se coordonnent, avec leurs comptes et leurs modèles   |
| Réglages des agents, skills et MCP    | Surtout dans des fichiers                                  | Dans l'app, et toujours dans les mêmes fichiers                       |
| Programmes d'un projet                | Lancés dès l'ouverture                                     | Lancés seulement avec votre accord                                    |
| Commandes de l'agent                  | Sans bac à sable                                           | Bac à sable Windows en option                                         |
| Retour en arrière                     | Conversation et code ensemble                              | L'un, l'autre, ou les deux                                            |
| Conversations de Claude Code et Codex | –                                                          | Importées et reprises avec n'importe quel compte                      |

Tout le reste d'OpenCode est là : ses outils, ses sessions, son terminal, son navigateur intégré, ses plugins.

## Ce que CloseCode ajoute à OpenCode

### Vos comptes travaillent ensemble

![La page Comptes](.github/assets/closecode/comptes.png)

- **Autant de comptes que voulu** : abonnements ChatGPT, abonnements Claude (par la connexion officielle de Claude Code)
  et clés API OpenAI, Anthropic et DeepSeek.
- **Un compte par conversation**, modifiable à tout moment. L'historique appartient à la conversation, pas au compte.
- **Rotation automatique** : à la limite d'un compte, le suivant de votre liste continue le travail, avec le modèle et le
  niveau de raisonnement choisis pour lui. Rotation coupée, CloseCode vous demande qui prend la suite.
- **Reprise à la réinitialisation** : si aucun compte n'est libre, choisissez l'abonnement à attendre. Le travail repart
  seul à l'heure de sa réinitialisation, tant que CloseCode tourne et que le PC reste allumé.
- **Quotas et soldes** de chaque compte dans la barre latérale, et une alerte quand l'un doit être reconnecté.
- **Vos autres fournisseurs** : tout service compatible avec l'API d'OpenAI ou d'Anthropic s'ajoute depuis Comptes, avec
  son adresse et sa clé, pour tous vos projets. CloseCode vérifie la clé et trouve les modèles quand le service en donne la
  liste.
- **Des fournisseurs protégés** : un projet peut déclarer les siens, jamais modifier les vôtres.

### Des agents spécialisés, seuls ou en équipe

![La page Agents](.github/assets/closecode/agents.png)

- **Équipes d'agents** : un chef répartit la demande, les agents avancent dans le même projet et se passent leurs résultats.
  Deux agents ne modifient pas le même fichier en même temps. Citez deux agents avec `@` pour former une équipe sur-le-champ.
- **Création d'agents dans l'app** : leur rôle, leurs permissions, leurs skills et leur équipe, sans écrire de fichier.
- **Des comptes et des modèles par agent**, et une répartition automatique du travail entre vos comptes.

### Tout se personnalise au même endroit

- **Instructions, agents, skills, commandes, mémoire, serveurs MCP et plugins**, pour tous vos projets ou pour un seul.
- **Instructions d'une conversation**, qui ne valent que pour elle.
- **Mémoire automatique**, générale et par projet : l'agent retient ce qui sert d'une conversation à l'autre, quel que soit
  le compte. Vous pouvez lire, corriger ou supprimer ses notes.
- **Serveurs MCP recommandés**, préremplis en un clic.

### Du contrôle sur ce que fait l'agent

- **Approbations automatiques** : une IA relit les actions et ne vous demande que celles qu'elle juge risquées, avec la
  raison. Elle peut se tromper.
- **Programmes d'un projet sur accord** : les plugins, serveurs MCP et commandes qu'un dépôt lance tout seul attendent votre
  autorisation, demandée une fois par projet.
- **Bac à sable Windows** : les commandes de l'agent n'écrivent que là où vous l'autorisez. Il ne bloque pas les
  suppressions.
- **Contrôle de l'ordinateur** : l'agent voit l'écran et utilise les applications Windows que vous autorisez une par une.
  Échap l'arrête.
- **Retour en arrière au choix** : la conversation, le code, ou les deux.
- **`/security-review`** cherche les failles de vos changements ; **`/merge-worktree`** fusionne le travail d'une session
  lancée dans sa propre copie du projet.

### Au quotidien

- **Import des conversations** de Claude Code et de Codex, pour les reprendre avec n'importe quel compte.
- **Sur votre iPhone** : appairez-le pour suivre et piloter vos sessions depuis l'app web, avec des notifications. Vous
  voyez chaque appareil connecté et le déconnectez séparément.
- **Écran allumé pendant les tâches**, pour qu'une mise en veille ne coupe pas le travail.
- **Interface repensée** : barre latérale, paramètres regroupés par thème, thème CloseCode, sélecteurs centrés sur ChatGPT,
  Claude et DeepSeek. Les autres fournisseurs d'OpenCode restent disponibles.
- **En français et en anglais** pour tout ce que CloseCode ajoute.
- **Aucune télémétrie** : les envois annexes qui restaient dans OpenCode et Claude Code sont coupés.

Le détail de chaque fonction, avec ses limites et ses fichiers, est dans [FORK.md](FORK.md).

## Installer

CloseCode vise Windows 64 bits (utilisé et testé sur Windows 11). L'installeur se construit depuis ce dépôt (voir ci-dessous) et s'installe sans
droits d'administrateur. Il n'est pas signé : Windows peut afficher un avertissement SmartScreen au premier lancement.

Au premier démarrage, ouvrez **Comptes** dans la barre latérale et ajoutez un compte. Un abonnement Claude demande
[Claude Code](https://code.claude.com/docs) sur le PC ; CloseCode vous guide s'il manque.

### Où sont vos données

| Contenu                                 | Dossier                                             |
| --------------------------------------- | --------------------------------------------------- |
| Application                             | `%LOCALAPPDATA%\Programs\CloseCode`                 |
| Réglages de l'interface                 | `%APPDATA%\CloseCode` et `%LOCALAPPDATA%\CloseCode` |
| Conversations, comptes et configuration | `%LOCALAPPDATA%\opencode-server`                    |

La désinstallation les garde, sauf si vous cochez leur suppression. Le dossier `projects` de `opencode-server` est
conservé dans tous les cas.

## Développer

Il faut Git, [Bun](https://bun.sh), [Rust](https://rustup.rs), PowerShell 7 et Visual Studio Build Tools avec la charge
de travail C++. Clonez dans un chemin court : certains fichiers dépassent sinon la limite de 260 caractères de Windows.

```powershell
git clone https://github.com/misere256/closecode C:\src\closecode
cd C:\src\closecode
bun install
powershell -ExecutionPolicy Bypass -File script/fork/engines.ps1        # une fois : navigateur intégré et aperçus Office
powershell -ExecutionPolicy Bypass -File script/fork/dev.ps1            # application de développement
```

Pour construire l'installeur dans `dist/fork` :

```powershell
pwsh -ExecutionPolicy Bypass -File script/fork/build-windows.ps1 -Version 0.1.4 -Fast
```

`-Fast` allège l'optimisation finale ; sans cette option, la compilation prend plusieurs heures. L'architecture, les
choix et la synchronisation avec OpenCode sont décrits dans [FORK.md](FORK.md), les règles de code dans
[AGENTS.md](AGENTS.md).

## Licence et marques

CloseCode est distribué sous [licence MIT](LICENSE), comme OpenCode, dont il reprend le code.

CloseCode n'est pas développé par l'équipe d'OpenCode et n'est affilié ni à elle, ni à OpenAI, Anthropic ou DeepSeek.
Leurs noms et marques leur appartiennent. Les conditions de ces fournisseurs encadrent l'usage de leurs comptes et
interdisent de contourner leurs limites : l'usage de plusieurs comptes reste sous votre responsabilité.
