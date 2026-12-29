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

## Ce que CloseCode ajoute à OpenCode

### Vos comptes travaillent ensemble

![La page Comptes](.github/assets/closecode/comptes.png)

- **Autant de comptes que voulu** : abonnements ChatGPT, abonnements Claude (par la connexion officielle de Claude Code)
  et clés API OpenAI, Anthropic et DeepSeek.
- **Vos autres fournisseurs** : tout service compatible avec l'API d'OpenAI ou d'Anthropic s'ajoute depuis Comptes avec son
  adresse et sa clé, ou dans `opencode.json`, pour tous les projets ou un seul.
- **Un compte par conversation**, modifiable à tout moment. L'historique appartient à la conversation, pas au compte.
- **Rotation automatique** : à la limite d'un compte, le suivant de votre liste continue le travail, avec le modèle et le
  niveau de raisonnement choisis pour lui. Rotation coupée, CloseCode vous demande qui prend la suite.
- **Reprise à la réinitialisation** : si aucun compte n'est libre, choisissez l'abonnement à attendre. Le travail repart
  seul à l'heure de sa réinitialisation, tant que CloseCode tourne et que le PC reste allumé.
- **Quotas et soldes** visibles dans la barre latérale.

### Des agents spécialisés

![La page Agents](.github/assets/closecode/agents.png)

- **Équipes d'agents** : un chef répartit la demande, les agents avancent dans le même projet et se passent leurs résultats.
- **Des comptes et des modèles par agent**, et une répartition des agents entre vos comptes.
- **Personnalisation au même endroit** : instructions, agents, skills, commandes, mémoire, serveurs MCP et plugins, pour
  tous vos projets ou pour un seul. Une conversation peut aussi avoir ses propres instructions.
- **Mémoire de projet** : l'agent retient ce qui sert d'une conversation à l'autre.

### Du contrôle sur ce que fait l'agent

- **Approbation automatique** : une IA relit les actions et ne vous demande que celles qui le méritent.
- **Bac à sable Windows** : les commandes de l'agent n'écrivent que là où vous l'autorisez. Il ne bloque pas les
  suppressions.
- **Contrôle de l'ordinateur** : l'agent peut utiliser les applications Windows, avec votre accord.
- **Retour en arrière au choix** : la conversation, le code, ou les deux.
- **Commandes intégrées**, dont `/security-review` et `/merge-worktree`.

### Au quotidien

- **Import des conversations** de Claude Code et de Codex, pour les reprendre avec n'importe quel compte.
- **Sur votre iPhone** : appairez-le pour suivre et piloter vos sessions, avec des notifications. Chaque appareil se
  déconnecte séparément.
- **Automatisations** programmées, et maintien de l'écran allumé pendant le travail.
- **Interface en français et en anglais**, recentrée sur ChatGPT, Claude et DeepSeek. Les autres fournisseurs d'OpenCode
  restent disponibles.
- **Aucune télémétrie.**

Le détail de chaque fonction, avec ses limites et ses fichiers, est dans [FORK.md](FORK.md).

## Installer

CloseCode vise Windows 64 bits (utilisé et testé sur Windows 11). L'installeur se construit depuis ce dépôt (voir ci-dessous) et s'installe sans
droits d'administrateur. Il n'est pas signé : Windows peut afficher un avertissement SmartScreen au premier lancement.

Au premier démarrage, ouvrez **Comptes** dans la barre latérale et ajoutez un compte. Un abonnement Claude demande
[Claude Code](https://code.claude.com/docs) sur le PC ; CloseCode vous guide s'il manque.

### Où sont vos données

| Contenu | Dossier |
|---|---|
| Application | `%LOCALAPPDATA%\Programs\CloseCode` |
| Réglages de l'interface | `%APPDATA%\CloseCode` et `%LOCALAPPDATA%\CloseCode` |
| Conversations, comptes et configuration | `%LOCALAPPDATA%\opencode-server` |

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
