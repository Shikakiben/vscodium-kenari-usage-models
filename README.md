# Kenari Usage & Models for VS Code / VSCodium

*English first — [Français](#francais) en bas de page.*

## Usage tab (status bar + panel)

- Status bar: `Kenari: IDR 25,000 · 42%` (or `Kenari: <plan> · <used %>` when
  the balance is 0).
- Status bar hover: quota table with a **progress bar** (10 blocks, `█`/`░`),
  used, remaining, reset, coupon, today's usage, PAYG 24 h / 30 d, alert, and
  quick actions **Refresh / Open Kenari / Set key**; then an **OpenCode Console**
  section (USD balance + monthly budget with a bar).
- Click: panel with balance, 5 h / week / month quota, coupon, today's usage,
  **PAYG spending** (debited from balance, excluding plan quota and free models)
  over the last 24 hours and last 30 days, and an **OpenCode Console** card.
  - The 24 h / 30 d windows match the **PAYG balance limit** windows (Daily =
    rolling 24 h, Monthly = rolling 30 days). The cap itself is not exposed by
    the API key: the panel shows actual PAYG spending, not the cap or a
    percentage.
- **OpenCode Console** card: OpenCode account balance (`opencode.db`,
  `opencode` credential) and monthly budget via
  `https://opencode.ai/console/api/billing/status` and
  `/api/policies/current-budgets` (Bearer OAuth + `x-org-id`), with a
  spent / cap gauge and reset date. Hidden when there is no OpenCode account or
  the session has expired.
- Automatically finds the Kenari key configured in OpenCode: VS Code
  SecretStorage, then `opencode.db` (`credential`, `integration_id = 'kenari'`),
  then the OpenCode config `apiKey` (`{file:...}` or `kn-...`), then the
  `kenari.key` file in the OpenCode config folder, then `KENARI_API_KEY`.
- If no key is found, you can enter one once: it is stored in VS Code
  SecretStorage.
- Refreshes every 60 s (configurable).

## Models tab — installs Kenari into OpenCode

The **Models** tab (command `Kenari: Models catalog`) configures OpenCode to
split Kenari models into three groups in the model picker.
**OpenCode/OpenChamber-specific format**: does not work with other agent
extensions (Cline, Kilo Code, Continue, etc.).

- Reads `/v1/models`, `/api/plans`, `/api/public/pricing` and `/v1/account/quota`.
- Classifies chat models into:
  - **Plan** (`kenari-plan`) — covered by the active plan (`scope_models` of the
    plan detected via `/v1/account/quota`);
  - **Free** (`kenari-free`) — `:free` models;
  - **Out of plan** (`kenari-payant`) — paid models not covered by the plan.
- Generates for each model: `name`, `tool_call`, `reasoning`, `attachment`,
  `limit.context`, `limit.output`, and `cost` (USD / 1 M, converted from Kenari
  micro-IDR at the `usd_idr_rate` rate).
- Each group is collapsed by default; click its header to expand the full list
  with prices. You see the **diff** against the current config (to create,
  `+added`, `−removed`, `~changed`).
- **Apply** (explicit button — nothing is changed without a click):
  - writes `provider.kenari-plan`, `provider.kenari-free`,
    `provider.kenari-payant` to the OpenCode config (`opencode.jsonc`, or
    `opencode.json` if it exists, otherwise creates `opencode.json`);
  - **backs up** the config first to `.bak-<timestamp>`;
  - **removes the old `kenari` provider** to avoid duplicates;
  - **keeps other providers** (`opencode-go`, etc.);
  - validates JSON before writing;
  - the providers use the `kenari.key` file (see `kenariUsage.syncProviderKeyFile`).
- The config folder is resolved per platform (see [Paths and portability](#paths-and-portability)).
- Restart OpenCode/OpenChamber after **Apply** to see the new groups.

## Compatibility

- **Supported clients**: OpenCode and OpenChamber (same engine, same config and
  same `opencode.db`).
- **Not supported**: other AI agent extensions in VS Code/VSCodium (Cline, Kilo
  Code, Continue, Roo Code, etc.) — `provider.<id>` is not their format and they
  do not have an `opencode.db` database.
- **Systems**: Linux, macOS, Windows (JS extension + `sql-wasm.wasm`, no native
  binary; VS Code ≥ 1.85 or VSCodium). Tested on Linux/VSCodium only; macOS and
  Windows are handled by fallback paths but have not been tested in practice.

## Install in VSCodium

1. Open VSCodium → Extensions.
2. `...` menu → **Install from VSIX…**
3. Pick `kenari-usage-1.3.0.vsix`.
4. Reload the window.

Universal extension (JS + `sql-wasm.wasm`, no native binary): works on Linux,
macOS and Windows with VS Code ≥ 1.85 or VSCodium.
ID: `shikakiben.kenari-usage`.

## Commands

- `Kenari: Show usage`
- `Kenari: Models catalog` — Models tab: 3 providers, diff, Apply
- `Kenari: Refresh`
- `Kenari: Set API key`
- `Kenari: Clear API key`
- `Kenari: Reload key from OpenCode`

The `kenari-usage-1.3.0.vsix` file can be shared and installed by any user
(VS Code or VSCodium); no key is included in the VSIX.

## API key

By default the extension reads the key from the OpenCode database:

```text
~/.local/share/opencode/opencode.db
table credential, integration_id = 'kenari'
```

This is the same key as the Kenari provider in OpenCode/OpenChamber. No second
key is needed. If the key is not found there, the extension also looks in the
OpenCode config (`apiKey: "{file:...}"` or a raw `kn-...`), then the `kenari.key`
file in the OpenCode config folder, then `KENARI_API_KEY`.

If no key is found, the extension offers to enter one. It must be
**unrestricted**: the balance and quota endpoints reject keys with a model
restriction, spend cap or token cap.

## Settings

- `kenariUsage.refreshInterval`: seconds, default 60, minimum 30.
- `kenariUsage.statusBarMode`: `balance`, `quota`, or `both`.
- `kenariUsage.syncProviderKeyFile`: write the Kenari key into the OpenCode
  config folder (`kenari.key`) for providers generated by the Models tab,
  default `true`. Set to `false` to avoid writing any file.

## Paths and portability

- OpenCode database: `$OPENCODE_DB` if set, otherwise
  `$XDG_DATA_HOME/opencode/opencode.db` (default `~/.local/share/opencode/opencode.db`),
  with fallbacks `~/Library/Application Support/opencode` (macOS) and
  `%LOCALAPPDATA%\opencode\Data` (Windows).
- OpenCode config: `$OPENCODE_CONFIG_DIR`, otherwise `$XDG_CONFIG_HOME/opencode`
  (default `~/.config/opencode`), with macOS/Windows fallbacks.
- API key: VS Code SecretStorage (`Kenari: Set API key`), then `opencode.db`
  (`credential`, `integration_id = 'kenari'`), then the OpenCode config `apiKey`
  (`{file:<path>}` or `kn-...`), then the `kenari.key` file in the OpenCode
  config folder, then `KENARI_API_KEY`.
- OpenCode Console: `credential` `integration_id = 'opencode'` (the user's
  OpenCode account OAuth token).

## Notes

- The extension calls `https://kenari.id/v1/account/quota`,
  `/v1/account/balance`, `/v1/usage?range=today|24h|30d` and
  `/api/public/pricing` (live USD rate), as well as
  `https://opencode.ai/console/api/billing/status` and
  `/api/policies/current-budgets` (OpenCode account balance + budget).
- USD amounts are converted using the **live** `usd_idr_rate` from
  `https://kenari.id/api/public/pricing`, refreshed on every cycle (60 s by
  default). No fixed rate: if the call fails, the last fetched rate is kept; if
  there has never been one, no conversion is shown. The conversion is shown in
  parentheses after every IDR amount (status bar, tooltip, panel).
- No data is sent anywhere other than Kenari and OpenCode Console.

---

<a id="francais"></a>

# Kenari Usage & Models (Français)

*[Retour à l'anglais](#top)*

Extension **VS Code / VSCodium** (identifiant `shikakiben.kenari-usage`) qui fait
**deux choses** :

1. **Usage** — solde, quota et dépenses Kenari dans la barre d'état et un panneau
   (plus le solde et le budget mensuel OpenCode Console).
2. **Installation de Kenari dans OpenCode** — onglet **Modèles** :
   classe les modèles Kenari en **Plan / Gratuit / Hors forfait** et écrit les
   trois providers `kenari-plan`, `kenari-free`, `kenari-payant` dans la config
   OpenCode (voir [Onglet Modèles](#onglet-modèles)).

> **Compatible uniquement avec OpenCode** (et **OpenChamber**, qui tourne sur le
> même moteur et lit la même config `opencode.json(c)` / la même base
> `opencode.db`). L'onglet Modèles écrit au format `provider.<id>.models` propre
> à OpenCode/OpenChamber : avec un autre client (Cline, Kilo Code, Continue,
> Roo, etc.) la config ne serait pas lue et les providers ne serviraient à rien.
> La partie Usage (Kenari + OpenCode Console) suppose aussi OpenCode
> (lecture de `opencode.db`).

**Langue** : anglais par défaut ; bascule automatique en français quand
VSCodium/VS Code (ou la locale système si la langue de l'application n'est pas
définie) est en français.

## Onglet Usage (barre d'état + panneau)

- Barre d'état : `Kenari: 25 000 IDR · 42 %` (ou `Kenari: <plan> · <utilisé %>` quand le solde est à 0).
- Survol de la barre d'état : tableau du quota avec **barre de progression** (10 blocs, `█`/`░`), utilisé, restant, reset, coupon, usage du jour, PAYG 24 h / 30 j, alerte, et actions rapides **Rafraîchir / Ouvrir Kenari / Définir la clé** ; puis une section **OpenCode Console** (solde + budget mensuel en USD avec barre).
- Clic : panneau avec solde, quota 5 h / semaine / mois, coupon, usage du jour, **dépenses PAYG** (débitées du solde, hors quota du plan et modèles gratuits) sur les 24 dernières heures et les 30 derniers jours, et carte **OpenCode Console**.
  - Les fenêtres 24 h / 30 j correspondent aux fenêtres réglables du **PAYG balance limit** (Daily = 24 h glissantes, Monthly = 30 jours glissants). Le plafond lui-même n'est pas exposé par la clé API : le panneau affiche les dépenses PAYG réelles, pas le plafond ni un pourcentage.
- Carte **OpenCode Console** : solde du compte OpenCode (`opencode.db`, credential `opencode`) et plafond mensuel (budget policy) via `https://opencode.ai/console/api/billing/status` et `/api/policies/current-budgets` (Bearer OAuth + `x-org-id`), avec jauge dépensé / plafond et date de reset. Masquée si aucun compte OpenCode ou session expirée.
- Lit automatiquement la clé Kenari configurée dans OpenCode : SecretStorage VS Code, sinon `opencode.db` (`credential`, `integration_id = 'kenari'`), sinon `apiKey` de la config OpenCode (`{file:...}` ou `kn-...`), sinon le fichier `kenari.key` du dossier de config OpenCode, sinon `KENARI_API_KEY`.
- Si aucune clé n'est trouvée, tu peux en saisir une une fois : elle est stockée dans le SecretStorage de VS Code.
- Rafraîchissement toutes les 60 s (configurable).

## Onglet Modèles — installe Kenari dans OpenCode

L'onglet **Modèles** (commande `Kenari: Catalogue des modèles`) configure OpenCode
pour séparer les modèles Kenari en trois groupes dans le sélecteur de modèles.
**Format spécifique OpenCode/OpenChamber** : ne fonctionne pas avec les autres
extensions d'agents (Cline, Kilo Code, Continue, etc.).

- Lit `/v1/models`, `/api/plans`, `/api/public/pricing` et `/v1/account/quota`.
- Classe les modèles chat en :
  - **Plan** (`kenari-plan`) — couverts par le plan actif (`scope_models` du plan détecté via `/v1/account/quota`) ;
  - **Gratuit** (`kenari-free`) — modèles `:free` ;
  - **Hors forfait** (`kenari-payant`) — payants non couverts par le plan.
- Génère pour chaque modèle : `name`, `tool_call`, `reasoning`, `attachment`, `limit.context`, `limit.output`, et `cost` (USD / 1 M, converti depuis les micro-IDR Kenari au taux `usd_idr_rate`).
- Chaque groupe est replié par défaut ; clic sur l'en-tête pour déplier la liste complète avec les prix. Vous voyez le **diff** avec la config actuelle (à créer, `+ajoutés`, `−retirés`, `~modifiés`).
- **Appliquer** (bouton, action explicite — rien n'est modifié sans clic) :
  - écrit `provider.kenari-plan`, `provider.kenari-free`, `provider.kenari-payant` dans la config OpenCode (`opencode.jsonc`, ou `opencode.json` s'il existe, sinon crée `opencode.json`) ;
  - **sauvegarde** d'abord la config en `.bak-<timestamp>` ;
  - **retire l'ancien provider `kenari`** pour éviter le doublon ;
  - **conserve les autres providers** (`opencode-go`, etc.) ;
  - valide le JSON avant d'écrire ;
  - les providers utilisent la clé `kenari.key` (voir `kenariUsage.syncProviderKeyFile`).
- Le dossier de config est résolu par plateforme (voir [Chemins et portabilité](#chemins-et-portabilité)).
- Redémarrer OpenCode/OpenChamber après **Appliquer** pour voir les nouveaux groupes.

## Compatibilité

- **Clients supportés** : OpenCode et OpenChamber (même moteur, même config et
  même `opencode.db`).
- **Non supportés** : autres extensions d'agents IA dans VS Code/VSCodium
  (Cline, Kilo Code, Continue, Roo Code, etc.) — le format `provider.<id>`
  n'est pas le leur, et la base `opencode.db` n'existe pas chez eux.
- **Systèmes** : Linux, macOS, Windows (extension JS + `sql-wasm.wasm`, sans
  binaire natif ; VS Code ≥ 1.85 ou VSCodium). Testé sur Linux/VSCodium
  uniquement ; macOS/Windows sont gérés par les chemins de repli mais pas
  testés en réel.

## Installation dans VSCodium

1. Ouvre VSCodium → Extensions.
2. Menu `...` → **Install from VSIX…**
3. Choisis `kenari-usage-1.3.0.vsix`.
4. Recharge la fenêtre.

Extension universelle (JS + `sql-wasm.wasm`, aucun binaire natif) :
fonctionne sous Linux, macOS et Windows avec VS Code ≥ 1.85 ou VSCodium.
Identifiant : `shikakiben.kenari-usage`.

## Commandes

- `Kenari: Afficher l'usage`
- `Kenari: Catalogue des modèles` — onglet Modèles : 3 providers, diff, Appliquer
- `Kenari: Rafraîchir`
- `Kenari: Définir la clé API`
- `Kenari: Effacer la clé API`
- `Kenari: Recharger la clé depuis OpenCode`

Le fichier `kenari-usage-1.3.0.vsix` peut être partagé et installé par
n'importe quel utilisateur (VS Code ou VSCodium) ; aucune clé n'est incluse
dans le VSIX.

## Clé API

Par défaut, l'extension lit la clé dans la base OpenCode :

```text
~/.local/share/opencode/opencode.db
table credential, integration_id = 'kenari'
```

C'est la même clé que celle du provider Kenari dans OpenCode/OpenChamber. Aucune
seconde clé n'est nécessaire. Si la clé n'y est pas, l'extension regarde aussi
la config OpenCode (`apiKey: "{file:...}"` ou `kn-...`), puis le fichier
`kenari.key` du dossier de config OpenCode, puis `KENARI_API_KEY`.

Si la clé n'est pas trouvée, l'extension propose de la saisir. Elle doit être **non restreinte** : les endpoints de solde et de quota refusent les clés avec restriction de modèle, plafond de dépense ou plafond de tokens.

## Réglages

- `kenariUsage.refreshInterval` : secondes, défaut 60, minimum 30.
- `kenariUsage.statusBarMode` : `balance`, `quota`, ou `both`.
- `kenariUsage.syncProviderKeyFile` : écrire la clé Kenari dans le dossier de config OpenCode (`kenari.key`) pour les providers générés par l'onglet Modèles, défaut `true`. Mettre `false` pour éviter toute écriture de fichier.

## Chemins et portabilité

- Base de données OpenCode : `$OPENCODE_DB` si défini, sinon
  `$XDG_DATA_HOME/opencode/opencode.db` (défaut `~/.local/share/opencode/opencode.db`),
  avec repli `~/Library/Application Support/opencode` (macOS) et
  `%LOCALAPPDATA%\opencode\Data` (Windows).
- Config OpenCode : `$OPENCODE_CONFIG_DIR`, sinon `$XDG_CONFIG_HOME/opencode`
  (défaut `~/.config/opencode`), replis macOS/Windows.
- Clé API : SecretStorage VS Code (`Kenari: Définir la clé API`), sinon
  `opencode.db` (`credential`, `integration_id = 'kenari'`), sinon
  `apiKey` de la config OpenCode (`{file:<chemin>}` ou `kn-...`), sinon le
  fichier `kenari.key` du dossier de config OpenCode, sinon `KENARI_API_KEY`.
- OpenCode Console : `credential` `integration_id = 'opencode'` (token OAuth
  du compte OpenCode de l'utilisateur).

## Notes

- L'extension appelle `https://kenari.id/v1/account/quota`, `/v1/account/balance`, `/v1/usage?range=today|24h|30d` et `/api/public/pricing` (taux USD live), ainsi que `https://opencode.ai/console/api/billing/status` et `/api/policies/current-budgets` (solde + budget du compte OpenCode).
- Les montants USD sont convertis avec le taux **live** `usd_idr_rate` de `https://kenari.id/api/public/pricing`, rafraîchi à chaque cycle (60 s par défaut). Aucun taux fixe : si l'appel échoue, le dernier taux récupéré est conservé ; s'il n'y en a jamais eu, aucune conversion n'est affichée. La conversion est affichée entre parenthèses après chaque montant en IDR (barre d'état, tooltip, panneau).
- Aucune donnée n'est envoyée ailleurs qu'à Kenari et à OpenCode Console.
