# Backups in OneDrive oder iCloud

Jedes fertige Server-Backup kann automatisch in dein **OneDrive**, dein **iCloud Drive** oder in beide wandern.
Brennt der Rechner mit dem Panel ab, sind die Welten trotzdem noch da.

![Cloud-Backups im Admin-Bereich](screenshots/cloud-backup.webp)

## So sieht es in der Cloud aus

```
MorniHosting/
  Freunde-SMP/
    backup-2026-12-14_04-00-00.zip
    backup-2026-12-15_04-00-00.zip
  Factorio/
    …
```

Pro Server gibt es einen Ordner. Die ZIP-Dateien sind genau die Backups, die du auch im Panel herunterladen kannst.

## OneDrive verbinden (2 Minuten)

1. **Admin-Bereich → Cloud-Backups → OneDrive → Anmeldung starten**, dann **Microsoft-Anmeldung öffnen**.
2. Bei Microsoft anmelden und den Zugriff erlauben (privates Konto oder Arbeit/Schule).
3. Danach zeigt dein Browser **„Seite nicht erreichbar“**. Das ist richtig so.
4. Kopier die **ganze Adresse aus der Adresszeile**. Sie beginnt mit `http://localhost:53682/?code=…`.
5. Füg sie im Panel bei **„Adresse aus der Adresszeile“** ein und klick **Verbinden**.

Fertig. Das neueste Backup jedes Servers geht sofort hoch, danach jedes neue.

> Warum der Umweg über die Adresse? Microsoft schickt dich nach der Anmeldung an `localhost` zurück. Gemeint ist
> damit der Panel-Rechner, dein Browser landet aber auf deinem eigenen PC. Mit der kopierten Adresse holt sich das
> Panel den Schlüssel selbst. Du brauchst keine eigene App bei Microsoft und kein Entwicklerkonto.

## iCloud verbinden (3 Minuten)

1. **Einmal am iPhone:** Einstellungen → dein Name → iCloud → **„Auf iCloud-Daten im Web zugreifen“** einschalten.
   Ohne diesen Schalter lässt Apple das Panel nicht rein.
2. **Admin-Bereich → Cloud-Backups → iCloud:** Apple-ID und Passwort eingeben, **Anmelden**.
3. Apple zeigt auf deinem iPhone, iPad oder Mac einen **6-stelligen Code**. Den Code im Panel eingeben und
   **Bestätigen**. Kein Gerät zur Hand? **Code lieber per SMS**.

Apple verlangt diese Bestätigung **alle 30 Tage** neu. Das Panel zeigt das Datum an und erinnert dich vorher
(7, 3 und 1 Tag vorher und am Tag selbst) per Discord bzw. Mail. Dann: **Neu anmelden**, Passwort leer lassen
(das gespeicherte wird genommen), Code eingeben. Backups, die in der Zwischenzeit gewartet haben, gehen danach
von selbst hoch.

## Einstellungen

| Einstellung                      | Bedeutung                                                                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| **Backups hochladen** (Schalter) | Aus = Pause. Es wird nichts gelöscht, neue Backups bleiben nur auf dem Rechner.               |
| **Wie viele behalten**           | So viele Backups pro Server bleiben in der Cloud (Standard 14). Ältere löscht das Panel dort. |
| **Upload-Bremse**                | Höchstens so viele Mbit/s beim Hochladen. 0 = volle Geschwindigkeit.                          |
| **Trennen**                      | Das Panel vergisst die Anmeldung. Die Dateien in der Cloud bleiben liegen.                    |

Die Zahl im Backup-Reiter des Servers („Aufbewahren“) gilt nur für den Rechner. So kannst du z. B. lokal 3 und in
der Cloud 30 Backups behalten.

## Im Backup-Reiter des Servers

- Unter jedem Backup steht, ob es oben ist: **OneDrive ✓**, **iCloud · 45 %**, **wartet** oder **nicht oben**
  (dann mit Knopf „nochmal hochladen“).
- **Nur noch in der Cloud:** Backups, die auf dem Rechner schon aufgeräumt wurden, aber noch in der Cloud liegen.
  **Zurückholen** lädt eins herunter, danach kannst du es ganz normal wiederherstellen.

## Wenn etwas nicht klappt

Das Panel versucht jedes Hochladen bis zu sechsmal (nach 1, 5, 30 Minuten, 2 und 6 Stunden) und meldet sich
per Discord bzw. Mail, wenn es nicht geht. Dabei steht, was zu tun ist:

| Meldung              | Was tun                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| Anmeldung abgelaufen | Im Admin-Bereich **Neu anmelden**. Wartende Backups gehen danach von selbst hoch. |
| Kein Platz mehr      | In der Cloud Platz machen oder „Wie viele behalten“ kleiner stellen.              |
| Nicht erreichbar     | Nichts – das Panel versucht es von selbst wieder.                                 |
| Backup kam nicht an  | Im Backup-Reiter auf „nochmal hochladen“ tippen oder warten.                      |

Wenn alles wieder läuft, kommt eine Entwarnung. Die Meldungen lassen sich unter **Mein Konto →
Benachrichtigungen → Einzeln abschalten → Cloud-Backup** stummschalten.

**iCloud-Anmeldung: „Apple hat die Anmeldung schon vor der Passwort-Prüfung abgelehnt (Fehler -900007)“.**
Bei manchen Konten lehnt Apple den ersten Schritt der Anmeldung einmal ab und nimmt ihn gleich danach an – der
Browser auf icloud.com schickt ihn dann einfach noch einmal. Das Panel macht das auch, aber nur einmal, denn viele
Versuche hintereinander können die Apple-ID sperren. Kommt die Meldung trotzdem:

1. Im Browser auf [account.apple.com](https://account.apple.com) anmelden. Ist die Apple-ID gesperrt, dort entsperren.
2. Ein paar Stunden warten, dann im Panel noch einmal verbinden – nicht mehrmals hintereinander probieren.
3. Läuft das Panel über einen Ausgang im Rechenzentrum (NetBird → „Hausanschluss verstecken“), kann auch das ein
   Grund sein: Apple misstraut solchen Adressen manchmal. Belegt ist das nicht; dann den Ausgang kurz ausschalten,
   verbinden und wieder einschalten (die Anmeldung hält 30 Tage).

Andere Fehlercodes von Apple zeigt das Panel als „Apple hat die Anmeldung abgelehnt (Fehler …)“.

## Sicherheit

- Die Anmeldung bei Microsoft bzw. Apple (Schlüssel, Apple-Passwort, Vertrauens-Token) wird **verschlüsselt** mit
  dem `MH_SECRET` des Panels gespeichert und nie wieder angezeigt. Nur Admins können Clouds verbinden.
- Das Apple-Passwort geht nur an Apple. Microsoft gibt dem Panel nur Zugriff auf dein OneDrive, nicht auf Mails.
- Die Backups selbst liegen **unverschlüsselt** in deiner Cloud, genauso wie ein Backup, das du im Panel herunterlädst.
  Wer Zugriff auf dein OneDrive/iCloud hat, kann sie öffnen.

## Technik

- Das Hochladen macht [rclone](https://rclone.org) v1.76.0. Es steckt im Panel-Image (`/opt/rclone/rclone`, beim
  Bauen gegen die SHA-256-Prüfsumme geprüft). Fehlt es (z. B. weil der Download beim Bauen nicht ging), zeigt der
  Reiter „Cloud-Programm fehlt“ und das nächste Update bringt es mit.
- Eigenes rclone: `MH_RCLONE=/pfad/zu/rclone` in der `.env`.
- Es wird immer nur ein Backup gleichzeitig hochgeladen, damit das Internet und die Server nicht ausgebremst werden.
- Backups, die das Panel vor einem Wiederherstellen als Sicherheitskopie anlegt, bleiben auf dem Rechner.

Gegen ein echtes OneDrive und ein echtes iCloud ist es noch nicht getestet (nur mit nachgebauten Clouds und dem
echten rclone).
