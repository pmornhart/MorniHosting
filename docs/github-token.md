# GitHub-Token – MorniHosting aus dem privaten Repo

Das Repo `pmornhart/MorniHosting` ist privat. Alles, was Code von GitHub holt, braucht deshalb einen
**GitHub-Token**:

- **Panel:** Update-Prüfung und „Was ist neu?“
- **Updater auf dem Rechner** (`update`, Knopf „Jetzt aktualisieren“): `git pull`
- **Einzeiler** für Proxmox-Host, Installation und NetBird-Server

Der Token darf nur lesen. Er steht als `MH_GITHUB_TOKEN` in der `.env` (wie alle Geheimnisse) und kommt nie ins
Repo, in Protokolle oder in Discord-Nachrichten.

## 1. Token erstellen

**Am schnellsten:** [diesen Link öffnen](https://github.com/settings/personal-access-tokens/new?name=MorniHosting+Updates&description=Updates+f%C3%BCr+pmornhart%2FMorniHosting+%28nur+lesen%29&expires_in=366&contents=read&target_name=pmornhart)
– Name, Besitzer, Gültigkeit (ein Jahr) und „Contents: Read-only“ sind schon eingetragen. Dort nur noch bei
**Repository access** „Only select repositories“ → `pmornhart/MorniHosting` wählen (das kann GitHub nicht per Link
vorgeben), unten **Generate token** drücken und den Token (`github_pat_…`) kopieren. Den gleichen Link öffnet im
Panel der Knopf **Token auf GitHub erstellen**.

Von Hand geht es so:

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens →
   Generate new token** ([direkt hier](https://github.com/settings/personal-access-tokens/new)).
2. **Token name:** z. B. `MorniHosting Updates`.
3. **Expiration:** ein Datum wählen (höchstens ein Jahr). Das Panel erinnert dich auf Discord 14, 7, 3 und 1 Tag
   vorher.
4. **Repository access:** „Only select repositories“ → `pmornhart/MorniHosting`.
5. **Permissions → Repository permissions → Contents:** „Read-only“. Mehr braucht er nicht.
6. **Generate token** und den Token (`github_pat_…`) kopieren – GitHub zeigt ihn nur einmal.

## 2. Token eintragen

**Im Panel (am einfachsten):** **Admin-Bereich → Updates → GitHub-Token** → einfügen → **Token speichern**. Das
Panel prüft ihn sofort bei GitHub, speichert ihn verschlüsselt und legt ihn für den Rechner bereit; der Wächter
schreibt ihn innerhalb einer Minute in die `.env` (spätestens beim nächsten Update). Läuft er ab, trägst du dort
einfach einen neuen ein.

**Von Hand:** `MH_GITHUB_TOKEN=github_pat_…` in `/opt/mornihosting/.env` eintragen.

### Bestehende Installation, die noch ohne Token läuft

Ein Panel, das älter ist als diese Umstellung, kann sich nicht selbst aktualisieren – es kennt den Token noch
nicht. Einmal im Container (Proxmox: `pct enter 100`) einfügen; fragt nach dem Token, holt den neuen Code und
startet das Update:

```bash
cd /opt/mornihosting && read -rsp 'GitHub-Token: ' T && echo && (grep -q '^MH_GITHUB_TOKEN=' .env && sed -i "s|^MH_GITHUB_TOKEN=.*|MH_GITHUB_TOKEN=$T|" .env || echo "MH_GITHUB_TOKEN=$T" >> .env) && GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$T" | base64 -w0)" git pull --ff-only && update
```

Danach läuft alles wieder über den Knopf im Panel.

## 3. Einzeiler mit Token

Alle Befehle in README und Anleitungen sehen so aus – sie fragen nach dem Token (wird beim Tippen nicht angezeigt),
holen das Skript über die GitHub-API und führen es aus einer Datei aus:

```bash
read -rsp 'GitHub-Token: ' GH_TOKEN && echo && export GH_TOKEN && f="$(mktemp)" && curl -fsSL -K <([ -z "$GH_TOKEN" ] || printf 'header = "Authorization: Bearer %s"\n' "$GH_TOKEN") -H 'Accept: application/vnd.github.raw+json' -o "$f" 'https://api.github.com/repos/pmornhart/MorniHosting/contents/<Pfad>?ref=main' && bash "$f"
```

Ist das Repo öffentlich, drückst du bei „GitHub-Token“ einfach **Enter** – ohne Token schickt der Befehl gar
keinen Anmelde-Header mit, und GitHub gibt das Skript so heraus. Updates im Panel und `update` brauchen dann
ebenfalls keinen Token.

Der Token geht über eine Konfig-Datei an `curl` und steht nie auf der Befehlszeile (die sähe jeder mit `ps`).
Skripte, die weitere Dateien brauchen (der Proxmox-Quick-Start holt `install.sh` und den Host-Wächter), finden
ihn als `GH_TOKEN`; `install.sh` speichert ihn im Container in der `.env`.

## Was passiert, wenn …

- **… kein Token eingetragen ist?** Das Panel zeigt unter **Updates** „Das Repo ist privat – ohne Token findet das
  Panel keine Updates“ und schickt einmal eine Discord-Nachricht. Alles andere läuft normal weiter.
- **… der Token abläuft oder gelöscht wird?** „GitHub nimmt den Token nicht mehr an“ – unter **Updates** einen
  neuen eintragen.
- **… der Token das Repo nicht lesen darf?** „Der Token darf … nicht lesen“ – beim Token „Contents: Read-only“ für
  `pmornhart/MorniHosting` erlauben.
- **… das Update „GitHub hat den Code nicht herausgegeben“ meldet?** Der Updater hat keinen gültigen Token in der
  `.env`. Token im Panel eintragen, eine Minute warten, Update noch einmal starten.

Verfasst mit Claude 🤖
