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
- [ ] **Round 88, the strip's estimate on a 48 kHz sound engine:** choose a fix (multiple choice), build it, test
      on Laragon, deploy to both stations. **(you choose, Claude builds)**
- [ ] Round 88: `player_browser_test.mjs --listen-only` 3 times on each station, then the test log row made final,
      then commit. **(Claude)**
- [ ] **Android studio app `0.7.7`:** with the phone connected and unlocked, `android_test.mjs` (two test builds
      first) and `player_phone_test.mjs`, then release `android-v0.7.7`. Windows `v0.6.10` is already out.
      **(Claude, phone from you)**
- [ ] **Round 90, the mixed stream:** listen to `?mix=1` on WordWave; after a day, `mixstream_live_test.mjs`
      again and the cost from the run log. **(you listen, Claude tests)**
- [ ] Then decide whether the player and both listener apps move to the mixed stream (needs a new WordWave
      and Gansbaai app release). **(you)**
- [ ] **v1.12 Stream quality for listeners:** decide first (lower qualities would be stored at upload, using more
      disk space). **(you)**
- [ ] Post-launch items, when wanted: guides for station managers and DJs, a release package and upgrade path for
      sites without WordPress, the optional Icecast relay, listener chat, AutoDJ using star ratings. **(you pick)**

## 4. Gansbaai Radio
- [ ] **Try app `1.0.1` on a phone** (released without a phone test). **(Claude, phone from you)**
- [ ] The app's phone test (`android_test.mjs`) adapted for Gansbaai (it still expects WordWave's set-up).
      **(Claude)**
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
