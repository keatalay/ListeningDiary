# Signing and notarizing Listening Diary with Apple

Once these five GitHub secrets exist, every build is signed with your Developer ID and
notarized by Apple. macOS then opens the app without any warning, and the app can update
itself. Until they exist, builds stay unsigned (as before) and auto-update is off.

You need: a Mac, your Apple Developer account (Account Holder or Admin role), and admin
access to the GitHub repo. About 15 minutes.

> Never paste any of these values into a chat, issue or commit. They only go into
> GitHub's secret settings.

## 1. Find your Team ID

[developer.apple.com/account](https://developer.apple.com/account) → **Membership details** → **Team ID**
(10 characters, e.g. `AB12CD34EF`).

## 2. Create a "Developer ID Application" certificate

Easiest with Xcode:

1. Xcode → **Settings…** → **Accounts** → select your Apple ID and team → **Manage Certificates…**
2. Click **+** → **Developer ID Application**.

Without Xcode: Keychain Access → **Certificate Assistant → Request a Certificate From a Certificate
Authority…** (save to disk), then at
[developer.apple.com → Certificates → +](https://developer.apple.com/account/resources/certificates/add)
choose **Developer ID Application**, upload the request, download the certificate and double-click it.

## 3. Export it as a .p12 file

1. Open **Keychain Access** → **login** keychain → **My Certificates**.
2. Right-click **Developer ID Application: <your name> (<Team ID>)** → **Export…**
3. Save as `DeveloperID.p12` and choose a strong password (you'll need it in step 5).

Then copy it as base64 text to the clipboard:

```sh
base64 -i ~/Desktop/DeveloperID.p12 | pbcopy
```

## 4. Create an app-specific password (for notarization)

[account.apple.com](https://account.apple.com) → **Sign-In and Security** → **App-Specific Passwords** →
**+**, name it "Listening Diary notarization". Copy the generated password.

## 5. Add the GitHub secrets

[Repo → Settings → Secrets and variables → Actions](https://github.com/keatalay/ListeningDiary/settings/secrets/actions)
→ **New repository secret**, once for each:

| Name | Value |
|---|---|
| `MAC_CERT_P12_BASE64` | the base64 text from step 3 (paste from clipboard) |
| `MAC_CERT_PASSWORD` | the .p12 password from step 3 |
| `APPLE_ID` | your Apple ID email |
| `APPLE_APP_SPECIFIC_PASSWORD` | the password from step 4 |
| `APPLE_TEAM_ID` | the Team ID from step 1 |

Afterwards, delete `DeveloperID.p12` from your Desktop (the certificate stays in your keychain).

## 6. Release

The next push to main builds a signed, notarized app (notarization adds a few minutes).
Install that version by hand once on each Mac — it's the last manual install: from then on
the app checks for updates, downloads them in the background and shows **Restart to Update**
in the menu bar. Your diary and settings are kept. macOS may ask once more for Local Network
access, because the app's signature changed.

## Renewing

Developer ID certificates last 5 years. Apps already signed keep working after it expires;
to keep releasing, create a new one and replace `MAC_CERT_P12_BASE64` and `MAC_CERT_PASSWORD`.
