# To-do: Stationwagon, WordWave and Gansbaai Radio

One list for the three projects, made 2026-12-02 from their handovers. Tick an item here when it is done, and
write the detail in that project's own handover. **This repository is public:** no server names, accounts,
emails or paths in this file (they stay in each handover and in `OPERATIONS.local.md`).

Who does it: **(Claude)** an agent session can do it alone; **(you)** needs you; **(owner)** needs a station's owner.

## 1. Bring the repositories up to date
- [x] Stationwagon: everything committed and pushed (2026-12-02, with this list).
- [x] WordWave: `handover.md` (new versions, plugin 1.2.3) committed and pushed (`85fe8e9`).
- [x] Gansbaai Radio: `HANDOVER.md`, `README.md`, `android-app/README.md`, the app's version `1.0.1` in
      `package.json` and `package-lock.json` committed and pushed (`8c1d462`).
- [x] WordWave's `todo.md` is out of date (it still says Stationwagon work is uncommitted, the app is unreleased):
      now points at this list (`85fe8e9`).

## 2. Safety first: both stations
- [x] **Back up both Android release keys** (done 2026-12-02, with the Stationwagon studio apps' keys too, in a private signing-keys repository on GitHub; new keys go there as well) off this PC (password manager plus a USB stick or cloud vault): the
      WordWave and the Gansbaai `.jks` files and their password files. Losing one means that app can never be
      updated again. **(you)**
- [x] Delete old server backups (done 2026-12-02: all of them in both stations' home folders, the user's choice; both sites checked after) (database dumps and code backups from November and
      1 December; each handover lists them). **(Claude, with your OK)**

## 3. Stationwagon: unfinished rounds
- [x] ~~**Round 88, the strip's estimate on a 48 kHz sound engine**~~: **no longer needed** (the user, 2026-12-02), so
      the round is closed as it stands, with its listen-only runs.
- [x] **Android studio app `0.7.7` phone tests** (`android_test.mjs`, `player_phone_test.mjs`): **done** (the user,
      2026-12-02).
- [ ] Release `android-v0.7.7` (not on GitHub yet; Windows `v0.6.10` is already out). **(Claude, with your OK)**
- [x] **Round 90, the mixed stream:** listened to on WordWave (the user: works nicely); the live test on Gansbaai 22 of 22 and the cost measured on both (2026-12-02, in the handover's Open issues, round 90).
- [x] **Fix: songs with a tag after their last frame are never mixed**: **done in round 92** (2026-12-02, `0.9.27-dev` live on both stations; 15 WordWave and 45 Gansbaai songs fixed).
- [x] Gansbaai: the player test's "embed crossfades into the next song" check: **the check was wrong** (a song before a jingle plays to its end by design, so the next joins it); fixed 2026-12-02.
- [x] Decide whether the player and both listener apps move to the mixed stream: **yes, done in round 93**
      (2026-12-02, `0.9.28-dev` live on both stations; WordWave Radio `0.1.6` and Gansbaai Radio `1.0.2`; live shows fade
      in it too; `MixStream::DEFAULT = false` and a deploy undo it).
- [ ] Listen to the mixed stream on both stations (the page, VLC, the apps) and say if anything sounds wrong. **(you)**
- [ ] **v1.12 Stream quality for listeners:** decide first (lower qualities would be stored at upload, using more
      disk space). **(you)**
- [ ] Post-launch items, when wanted: guides for station managers and DJs, a release package and upgrade path for
      sites without WordPress, the optional Icecast relay, listener chat, AutoDJ using star ratings. **(you pick)**

## 4. Gansbaai Radio
- [x] **Try app `1.0.1` on a phone**: **done** (the user, 2026-12-02).
- [x] The app's phone tests: **done** (the user, 2026-12-02).
- [ ] **Save the new address** `https://gansbaairadio.co.za/radio/` in the Studio apps (Windows and Android) of
      everyone who uses them. **(you / the DJs)**
- [ ] From the owner: the line-up (shows and DJs), staff, the station's privacy email. **(owner)**
- [ ] From the owner: the contact page's public email, WhatsApp number and studio address. **(owner)**
- [ ] Privacy Policy: the legal name, an Information Officer, how long messages stay in the mailbox. **(owner)**
- [ ] Brochures: confirm the three languages, the roles, and the licence-fee wording before they go out. **(owner)**
- [ ] Afrikaans read by a native speaker (site, form, Privacy Policy, brochure, app). **(you / owner)**

## 5. WordWave Radio
- [ ] The real weekly line-up (live-sermon times; today's are invented). **(owner)**
- [ ] Privacy details: legal name, Information Officer, retention periods; then "Rebuild privacy policy text" and a
      legal check (POPIA). **(owner)**
- [ ] Mail settings in the WordWave admin menu: recipient, From name and address, optional public email.
      **(you / owner)**
- [ ] Look at the redesigned emails in Outlook and say if anything is off. **(you)**
- [ ] Remove the `.test` build of the app from your phone when no longer needed. **(you, or Claude over USB)**
- [ ] The old unused DKIM record (`default._domainkey`) can be deleted in Cloudflare. **(Claude, with your OK)**
- [ ] Nice to have: share tags and image, `robots.txt` and sitemap, a station image on the Listen page,
      sermon replays, chat in the app. **(you pick)**
