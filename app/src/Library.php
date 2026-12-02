<?php
declare(strict_types=1);

namespace Stationwagon;

use RuntimeException;

/**
 * A station's songs. Each file is stored once under its content hash (storage/media/<sha1>.mp3),
 * so a file's address never changes and Cloudflare may cache it for a year. A track's `sha1` is
 * the song's identity: the hash of the file as the manager chose it, before the browser levelled
 * it (see assets/prep.js). Adding the same song twice, prepared or not, returns the track that's
 * already there. `loudness_lufs` is set only for songs that were levelled, `mastered` for songs
 * that song prep mastered (assets/master-core.js), with `preset` the mastering preset's name.
 * Since round 40 the file as the manager chose it is kept too (storage/originals/<sha1>.mp3, not
 * served to the web), so a song can be prepared again with another preset; a song that went up as
 * it was needs no copy, its media file is the original.
 */
final class Library
{
    /** Listeners hear the stream ~20 s late and buffer a little more; keep a song's file this long after it plays. */
    public const LISTENER_GRACE_SECONDS = 120;

    public function __construct(private readonly Db $db, private readonly array $station, private readonly string $root)
    {
    }

    /**
     * @param ?string $name the file's own name when $path is an upload's temporary file
     * @param ?string $sourceSha1 the hash of the original file when $path is the levelled copy
     * @param ?float $lufs the levelled copy's loudness
     * @param bool $mastered song prep mastered the copy
     * @param ?array $level song prep's normalization: source_lufs, gain_db, target, settings (see levelColumns)
     * @param string $kind 'song' (the Music library), 'ad' (the Ads screen) or 'jingle' (the Jingles screen): the same file handling, but an ad or a jingle has no album art or copyright details
     * @param ?string $uploadSha1 the hash of the file as it was picked, when that was not the original (a WAV or FLAC converted to MP3; round 87)
     * @return array{id:int,duplicate:bool,title:string}
     */
    public function import(string $path, ?string $title = null, ?string $artist = null, ?string $name = null,
                           ?string $sourceSha1 = null, ?float $lufs = null, ?array $outro = null, bool $mastered = false,
                           ?string $preset = null, ?array $level = null, string $kind = 'song', ?string $uploadSha1 = null): array
    {
        $kind = in_array($kind, ['ad', 'jingle'], true) ? $kind : 'song';
        $name = basename($name ?? $path);
        if (!is_file($path)) {
            throw new RuntimeException("No file at $path");
        }
        $content = (string) sha1_file($path);
        $sha1 = $sourceSha1 !== null && preg_match('/^[0-9a-f]{40}$/', $sourceSha1) === 1 ? $sourceSha1 : $content;
        $upload = $uploadSha1 !== null && preg_match('/^[0-9a-f]{40}$/', strtolower($uploadSha1)) === 1 && strtolower($uploadSha1) !== $sha1 ? strtolower($uploadSha1) : null;
        $t = $this->db->table('tracks');
        $existing = $this->db->run("SELECT id, title, kind FROM $t WHERE station_id = ? AND (sha1 = ? OR sha1 = ? OR file = ? OR upload_sha1 = ?) ORDER BY id LIMIT 1",
            [$this->station['id'], $sha1, $content, "$content.mp3", $upload ?? $sha1])->fetch();
        if ($existing && $existing['kind'] !== $kind) {
            throw new RuntimeException('“' . $existing['title'] . '” is already in the ' . (['ad' => 'Ads', 'jingle' => 'Jingles'][$existing['kind']] ?? 'Music library') . ' with this same recording.');
        }
        if ($existing) {
            return ['id' => (int) $existing['id'], 'duplicate' => true, 'title' => $existing['title']];
        }
        $settings = Planner::settings($this->station);
        $scan = Mp3::scan($path, (float) $settings['segment_seconds']);
        if ($scan['frames'] === 0 || !$scan['pieces']) {
            throw new RuntimeException($name . ' is not an MP3 file this station can play.');
        }
        $tags = Mp3::tags($path);
        $file = "$content.mp3";
        $dir = $this->root . '/storage/media';
        if (!is_dir($dir)) {
            mkdir($dir, 0775, true);
        }
        if (!is_file("$dir/$file") && !copy($path, "$dir/$file")) {
            throw new RuntimeException("Couldn't save the file in storage/media.");
        }
        @chmod("$dir/$file", 0644);
        $title = trim((string) ($title ?? $tags['title'] ?? '')) ?: self::titleFromFilename($name);
        $prepared = $sourceSha1 !== null;
        $id = $this->db->insert('tracks', self::levelColumns($level, $prepared && $lufs !== null, $mastered && $prepared) + [
            'station_id' => $this->station['id'],
            'file' => $file,
            'sha1' => $sha1,
            'upload_sha1' => $upload,
            'title' => mb_substr($title, 0, 255),
            'artist' => $kind === 'song' && ($a = trim((string) ($artist ?? $tags['artist'] ?? ''))) !== '' ? mb_substr($a, 0, 255) : null,
            'album' => $kind === 'song' && isset($tags['album']) ? mb_substr($tags['album'], 0, 255) : null,
            'duration_s' => $scan['duration'],
            'bitrate_kbps' => $scan['bitrate'],
            'sample_rate' => $scan['sample_rate'],
            'bytes' => filesize($path),
            'pieces' => json_encode($scan['pieces']),
            'loudness_lufs' => $lufs !== null && is_finite($lufs) ? round(max(-70.0, min(0.0, $lufs)), 2) : null,
            'mastered' => $mastered && $sourceSha1 !== null ? 1 : 0,
            'preset' => $mastered && $sourceSha1 !== null && $preset !== null && trim($preset) !== '' ? mb_substr(trim($preset), 0, 60) : null,
            'outro' => self::outro($outro),
            // an ad or a jingle has no album art and no copyright details
            'art' => $kind === 'song' && isset($tags['art']) ? $this->storeArt($tags['art']['data']) : null,
            'rights' => $kind === 'song' ? Rights::encode(Rights::normalize(self::rightsFromTags($tags))) : null,
            'kind' => $kind,
            'status' => 'ready',
            'created_at' => gmdate('Y-m-d H:i:s'),
        ]);
        return ['id' => $id, 'duplicate' => false, 'title' => $title];
    }

    /**
     * A song's normalization as stored (schema 11): its loudness before levelling, the gain applied,
     * the station target it was levelled to (only when levelled) and the mastering settings it was
     * made with (only when mastered; {} is the built-in chain), so a re-level keeps its sound.
     * @param ?array{source_lufs?:mixed,gain_db?:mixed,target?:mixed,settings?:mixed} $level
     */
    public static function levelColumns(?array $level, bool $levelled, bool $mastered): array
    {
        $num = fn(string $k, float $lo, float $hi, int $d) => isset($level[$k]) && is_numeric($level[$k]) && is_finite((float) $level[$k])
            ? round(max($lo, min($hi, (float) $level[$k])), $d) : null;
        $settings = $level['settings'] ?? null;
        return [
            'source_lufs' => $num('source_lufs', -70.0, 0.0, 2),
            'level_gain_db' => $levelled ? $num('gain_db', -40.0, 40.0, 2) : null,
            'level_target' => $levelled ? $num('target', StationSettings::TARGET_MIN, StationSettings::TARGET_MAX, 1) : null,
            'preset_settings' => $mastered && is_array($settings) && PrepPresets::check($settings) === null
                ? json_encode((object) $settings, JSON_UNESCAPED_SLASHES) : null,
        ];
    }

    /**
     * Song prep's last-minute loudness (one LUFS value a second, oldest first) as stored JSON, or
     * null when it's missing or doesn't look like one (then silence detection leaves the song be).
     */
    public static function outro(?array $values): ?string
    {
        if (!$values || count($values) > 120 || array_filter($values, fn($v) => !is_int($v) && !is_float($v))) {
            return null;
        }
        return json_encode(array_map(fn($v) => round(max(-99.0, min(0.0, (float) $v)), 1), array_values($values)));
    }

    /** Ready tracks, without their piece lists; $search matches title or artist; $onlyOn leaves out the songs turned off (round 84). */
    public function tracks(string $search = '', bool $onlyOn = false): array
    {
        $t = $this->db->table('tracks');
        $pt = $this->db->table('playlist_tracks');
        $where = "t.station_id = ? AND t.status = 'ready' AND t.kind = 'song'" . ($onlyOn ? ' AND t.active = 1' : '');
        $args = [$this->station['id']];
        if (trim($search) !== '') {
            $where .= ' AND (t.title LIKE ? OR t.artist LIKE ?)';
            $like = '%' . addcslashes(trim($search), '%_\\') . '%';
            array_push($args, $like, $like);
        }
        return $this->db->run(
            "SELECT t.id, t.file, t.sha1, t.title, t.artist, t.album, t.duration_s, t.bitrate_kbps, t.bytes, t.loudness_lufs, t.source_lufs, t.level_gain_db, t.level_target, t.mastered, t.preset, t.preset_settings, t.art, t.rights, t.rating, t.active, t.created_at,
                    (SELECT COUNT(*) FROM $pt pt WHERE pt.track_id = t.id) AS playlists
             FROM $t t WHERE $where ORDER BY t.title, t.id",
            $args
        )->fetchAll();
    }

    public function get(int $id): ?array
    {
        $row = $this->db->run('SELECT * FROM ' . $this->db->table('tracks') . ' WHERE id = ? AND station_id = ?', [$id, $this->station['id']])->fetch();
        return $row ?: null;
    }

    /** Change the title, artist and album people see. Returns what's wrong, or null. */
    public function update(int $id, string $title, string $artist, ?string $album = null): ?string
    {
        $title = trim($title);
        if ($title === '') {
            return 'A song needs a title.';
        }
        if ($this->get($id) === null) {
            return 'That song isn’t in this library.';
        }
        $this->db->run('UPDATE ' . $this->db->table('tracks') . ' SET title = ?, artist = ?' . ($album !== null ? ', album = ?' : '') . ' WHERE id = ?',
            array_merge([mb_substr($title, 0, 255), trim($artist) !== '' ? mb_substr(trim($artist), 0, 255) : null],
                $album !== null ? [trim($album) !== '' ? mb_substr(trim($album), 0, 255) : null] : [], [$id]));
        return null;
    }

    /** Rate a song 1 to 5 stars, or null to clear it (unrated counts as 3). Returns what's wrong, or null. */
    public function setRating(int $id, ?int $stars): ?string
    {
        if ($stars !== null && ($stars < 1 || $stars > 5)) {
            return 'A rating is 1 to 5 stars.';
        }
        if ($this->get($id) === null) {
            return 'That song isn’t in this library.';
        }
        $this->db->run('UPDATE ' . $this->db->table('tracks') . ' SET rating = ? WHERE id = ? AND station_id = ?', [$stars, $id, $this->station['id']]);
        return null;
    }

    /** Copyright details from a file's tags: the © text without its © and year, the year, publisher, composers, ISRC, lyricists, track number. */
    public static function rightsFromTags(array $tags): array
    {
        $c = trim((string) ($tags['copyright'] ?? ''));
        $owner = trim((string) preg_replace('/^(?:©|\(c\))?\s*\d{4}\s*/iu', '', (string) preg_replace('/^\s*(?:©|\(c\)|copyright)\s*/iu', '', $c)));
        return ['owner' => $owner, 'year' => $tags['year'] ?? (preg_match('/\d{4}/', $c, $y) ? $y[0] : ''),
                'publisher' => $tags['publisher'] ?? '', 'writers' => $tags['writers'] ?? '',
                'isrc' => $tags['isrc'] ?? '', 'lyricists' => $tags['lyricists'] ?? '', 'track' => $tags['track'] ?? ''];
    }

    /** Schema 14: read every song's tags once for its album art and copyright details (where it has none). */
    public static function backfillTags(Db $db, string $root): void
    {
        $t = $db->table('tracks');
        $lib = new self($db, ['id' => 0], $root);
        foreach ($db->run("SELECT id, file FROM $t WHERE art IS NULL AND rights IS NULL")->fetchAll() as $r) {
            $path = $root . '/storage/media/' . basename((string) $r['file']);
            if (!is_file($path)) {
                continue;
            }
            $tags = Mp3::tags($path);
            $art = isset($tags['art']) ? $lib->storeArt($tags['art']['data']) : null;
            $rights = Rights::encode(Rights::normalize(self::rightsFromTags($tags)));
            if ($art !== null || $rights !== null) {
                $db->run("UPDATE $t SET art = ?, rights = ? WHERE id = ?", [$art, $rights, $r['id']]);
            }
        }
    }

    /**
     * Schema 25 (2026-12-02): a song whose file has a tag after its sound (an ID3v1 tag, 128 bytes) had its last piece
     * run on into that tag, so the server-mixed stream couldn't mix into or out of it (its frames end where the tag
     * begins). Only the last piece's length changes, and only where it ran past the last frame; every other piece, and
     * every length and time, stays as it is. @return int the songs changed
     */
    public static function trimPieceTails(Db $db, string $root): int
    {
        $t = $db->table('tracks');
        $changed = 0;
        foreach ($db->run("SELECT id, file, pieces FROM $t")->fetchAll() as $r) {
            $pieces = json_decode((string) $r['pieces'], true);
            $path = $root . '/storage/media/' . basename((string) $r['file']);
            if (!is_array($pieces) || !$pieces || !is_file($path)) {
                continue;
            }
            $k = count($pieces) - 1;
            [$off, $len] = [(int) $pieces[$k][0], (int) $pieces[$k][1]];
            $end = Mp3::scan($path, 6.0)['end'];
            if ($end > $off && $off + $len > $end) {
                $pieces[$k][1] = $end - $off;
                $db->run("UPDATE $t SET pieces = ? WHERE id = ?", [json_encode($pieces), $r['id']]);
                $changed++;
            }
        }
        return $changed;
    }

    /** The folder album art is kept in (storage/art; its files are served, see storage/.htaccess). */
    private function artDir(): string
    {
        return $this->root . '/storage/art';
    }

    /**
     * Keep a picture as album art: a JPEG or PNG of up to 3 MB, made no bigger than 800 px where
     * the server can (GD). Returns the file's name, or null when it isn't a usable picture.
     */
    public function storeArt(string $bytes): ?string
    {
        if ($bytes === '' || strlen($bytes) > 3 * 1024 * 1024) {
            return null;
        }
        $info = @getimagesizefromstring($bytes);
        if (!$info || !in_array($info[2], [IMAGETYPE_JPEG, IMAGETYPE_PNG], true) || $info[0] < 16 || $info[1] < 16 || $info[0] > 6000 || $info[1] > 6000) {
            return null;
        }
        $png = $info[2] === IMAGETYPE_PNG;
        if (max($info[0], $info[1]) > 800 && function_exists('imagecreatefromstring') && ($img = @imagecreatefromstring($bytes)) !== false) {
            $wide = $info[0] >= $info[1];
            $small = imagescale($img, $wide ? 800 : (int) round(800 * $info[0] / $info[1]), $wide ? (int) round(800 * $info[1] / $info[0]) : 800);
            if ($small !== false) {
                ob_start();
                $png ? imagepng($small, null, 7) : imagejpeg($small, null, 86);
                $bytes = (string) ob_get_clean();
            }
        }
        $name = 'art-' . substr(sha1($bytes), 0, 12) . ($png ? '.png' : '.jpg');
        $dir = $this->artDir();
        if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
            return null;
        }
        if (!is_file("$dir/$name") && file_put_contents("$dir/$name", $bytes) === false) {
            return null;
        }
        @chmod("$dir/$name", 0644);
        return $name;
    }

    /** Put a picture on a song as its album art, or take the art off with null. Returns what's wrong, or null. */
    public function setArt(int $id, ?string $bytes): ?string
    {
        $track = $this->get($id);
        if ($track === null) {
            return 'That song isn’t in this library.';
        }
        $name = null;
        if ($bytes !== null) {
            $name = $this->storeArt($bytes);
            if ($name === null) {
                return 'The album art must be a JPEG or PNG picture of up to 3 MB.';
            }
        }
        $this->db->run('UPDATE ' . $this->db->table('tracks') . ' SET art = ? WHERE id = ?', [$name, $id]);
        $this->dropUnusedArt($track['art']);
        return null;
    }

    private function dropUnusedArt(?string $art): void
    {
        if (self::artPath($art) === null) {
            return;
        }
        if ((int) $this->db->run('SELECT COUNT(*) FROM ' . $this->db->table('tracks') . ' WHERE art = ?', [$art])->fetchColumn() === 0) {
            @unlink($this->artDir() . '/' . $art);
        }
    }

    /** Save a song's copyright details (see Rights); nothing set clears them. Returns what's wrong, or null. */
    public function setRights(int $id, array $in): ?string
    {
        if ($this->get($id) === null) {
            return 'That song isn’t in this library.';
        }
        if (($problem = Rights::problem($in)) !== null) {
            return $problem;
        }
        $this->db->run('UPDATE ' . $this->db->table('tracks') . ' SET rights = ? WHERE id = ?', [Rights::encode(Rights::normalize($in)), $id]);
        return null;
    }

    /** The address of a song's album art, relative to the app, or null. */
    public static function artPath(?string $art): ?string
    {
        return $art !== null && preg_match('/^art-[0-9a-f]{12}\.(jpg|png)$/', $art) ? 'storage/art/' . $art : null;
    }

    /** A song as the library screen's script wants it (edit row, copyright window), after any change. */
    public static function row(array $t): array
    {
        return ['id' => (int) $t['id'], 'title' => $t['title'], 'artist' => $t['artist'] ?? '', 'album' => $t['album'] ?? '',
                'art' => self::artPath($t['art'] ?? null), 'rights' => Rights::decode($t['rights'] ?? null) ?? new \stdClass(),
                'rating' => isset($t['rating']) ? (int) $t['rating'] : null, 'duration' => (float) ($t['duration_s'] ?? 0)];
    }

    /**
     * Remove a song and its file. Refused while it plays or just played, because listeners are
     * about 20 s behind and still need its pieces. Planned plays are planned again by the caller.
     * Returns what's wrong, or null.
     */
    public function delete(int $id, Planner $planner, float $now): ?string
    {
        $track = $this->get($id);
        if ($track === null) {
            return 'That song isn’t in this library.';
        }
        $planners = $this->everyPlanner($planner);
        foreach ($planners as $pl) {
            foreach ($pl->timeline($now) as $e) {
                if ($e['type'] === 'song' && $e['track_id'] === $id && $e['start'] <= $now + 2 * (float) $pl->setting('cut_lead_seconds') + 1 && $e['end'] > $now - self::LISTENER_GRACE_SECONDS) {
                    // round 84: a song that is on keeps coming back; turning it off stops that
                    return '“' . $track['title'] . '” is on air (or just was). ' . ((int) ($track['active'] ?? 1)
                        ? 'Turn it off so the AutoDJ doesn’t play it again, then remove it in a few minutes.' : 'It’s off now, so try again in a few minutes.');
                }
            }
        }
        $this->db->run('DELETE FROM ' . $this->db->table('tracks') . ' WHERE id = ?', [$id]);
        foreach ($planners as $pl) {
            $pl->replan($now); // drops planned plays of the song
        }
        $this->dropUnused($track['file']);
        $this->dropUnusedArt($track['art']);
        $kept = (int) $this->db->run('SELECT COUNT(*) FROM ' . $this->db->table('tracks') . ' WHERE sha1 = ?', [$track['sha1']])->fetchColumn();
        if ($kept === 0) {
            @unlink($this->originalsDir() . '/' . $track['sha1'] . '.mp3');
        }
        return null;
    }

    /**
     * Turn songs on or off (round 84). A song that is off is left out by the AutoDJ (what is planned is planned
     * again at once, so it stops coming back) and by the studio; the one on air plays to its end. Every song may be
     * off: the station is quiet then (the library and the overview say so). Returns how many songs it was.
     */
    public function setActive(array $ids, bool $on, Planner $planner, float $now): int
    {
        $ids = array_values(array_unique(array_filter(array_map('intval', $ids), fn(int $i) => $i > 0)));
        if (!$ids) {
            return 0;
        }
        $t = $this->db->table('tracks');
        $in = implode(',', array_fill(0, count($ids), '?'));
        $n = (int) $this->db->run("SELECT COUNT(*) FROM $t WHERE station_id = ? AND kind = 'song' AND id IN ($in)", [$this->station['id'], ...$ids])->fetchColumn();
        if ($n === 0) {
            return 0;
        }
        $this->db->run("UPDATE $t SET active = ? WHERE station_id = ? AND kind = 'song' AND id IN ($in)", [$on ? 1 : 0, $this->station['id'], ...$ids]);
        foreach ($this->everyPlanner($planner) as $pl) {
            $pl->replan($now);
        }
        return $n;
    }

    /**
     * Which of these file hashes are songs in the library already (round 84: upload.js asks before preparing a song,
     * so picking the same songs again skips the finished ones). The same match as import() makes, and only songs whose
     * original is kept (finished). @return list<string>
     */
    public function haveSongs(array $sums): array
    {
        $sums = array_values(array_unique(array_filter(array_map(fn($s) => strtolower((string) $s), $sums), fn(string $s) => preg_match('/^[0-9a-f]{40}$/', $s) === 1)));
        if (!$sums) {
            return [];
        }
        $in = implode(',', array_fill(0, count($sums), '?'));
        $files = array_map(fn(string $s) => "$s.mp3", $sums);
        $rows = $this->db->run('SELECT sha1, file, upload_sha1 FROM ' . $this->db->table('tracks') . " WHERE station_id = ? AND kind = 'song' AND (sha1 IN ($in) OR file IN ($in) OR upload_sha1 IN ($in))",
            [$this->station['id'], ...$sums, ...$files, ...$sums])->fetchAll();
        $found = [];
        foreach ($rows as $r) {
            if ($this->original($r) === null) {
                continue; // its original never arrived (the page closed just then): it goes the usual way, which keeps it
            }
            foreach ([$r['sha1'], basename((string) $r['file'], '.mp3'), (string) $r['upload_sha1']] as $s) {
                if (in_array($s, $sums, true)) {
                    $found[$s] = true;
                }
            }
        }
        return array_keys($found);
    }

    /** How many songs are on (round 84): none means the AutoDJ has nothing to play. */
    public function onCount(): int
    {
        return (int) $this->db->run('SELECT COUNT(*) FROM ' . $this->db->table('tracks') . " WHERE station_id = ? AND status = 'ready' AND kind = 'song' AND active = 1", [$this->station['id']])->fetchColumn();
    }

    /** The planner it was given and one for every other stream (the songs are every stream's), round 73. @return list<Planner> */
    private function everyPlanner(Planner $given): array
    {
        return $given->everyStream();
    }

    private function dropUnused(string $file): void
    {
        $left = (int) $this->db->run('SELECT COUNT(*) FROM ' . $this->db->table('tracks') . ' WHERE file = ?', [$file])->fetchColumn();
        if ($left === 0) {
            @unlink($this->root . '/storage/media/' . $file);
            Peaks::drop($this->root, $file);
        }
    }

    private function originalsDir(): string
    {
        return $this->root . '/storage/originals';
    }

    /**
     * Keep the file a song was prepared from. It must be that song's original (its hash is the
     * song's `sha1`). Returns what's wrong, or null.
     */
    public function keepOriginal(int $id, string $path): ?string
    {
        $track = $this->get($id);
        if ($track === null) {
            return 'That song isn’t in this library.';
        }
        if (!is_file($path) || sha1_file($path) !== $track['sha1']) {
            return 'That isn’t the file this song was made from.';
        }
        if ($track['file'] === $track['sha1'] . '.mp3') {
            return null; // it went up as it was: its media file is the original
        }
        return $this->storeOriginal($track['sha1'], $path);
    }

    private function storeOriginal(string $sha1, string $path): ?string
    {
        $dir = $this->originalsDir();
        if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
            return 'Couldn’t make storage/originals.';
        }
        // never served to the web (storage/.htaccess lets .mp3 files through elsewhere)
        if (!is_file("$dir/.htaccess")) {
            file_put_contents("$dir/.htaccess", <<<'HT'
# The songs as their managers chose them, for song prep only (never served)
Require all denied
<FilesMatch ".">
  Require all denied
</FilesMatch>

HT);
        }
        $to = "$dir/$sha1.mp3";
        if (!is_file($to) && !copy($path, $to)) {
            return 'Couldn’t save the original.';
        }
        @chmod($to, 0644);
        return null;
    }

    /**
     * Whether a song's file was made by song prep before round 51 (lamejs, whose level came out 0.26 to
     * 0.45 dB under the target): it has no "STATIONWAGON_PREP" tag naming LAME 3.100. Songs that were
     * never prepared are not "old" here. Files are named by their content, so each answer is kept in
     * storage/cache/prep-encoder.json and the tag is read once per file.
     */
    public function madeWithOldEncoder(array $track): bool
    {
        $file = basename((string) $track['file']);
        $cacheFile = $this->root . '/storage/cache/prep-encoder.json';
        if ($this->encoderCache === null) {
            $this->encoderCache = is_file($cacheFile) ? (json_decode((string) file_get_contents($cacheFile), true) ?: []) : [];
        }
        if (!array_key_exists($file, $this->encoderCache)) {
            $old = false;
            $fh = @fopen($this->root . '/storage/media/' . $file, 'rb');
            if ($fh) {
                $head = (string) fread($fh, 10);
                if (strlen($head) === 10 && str_starts_with($head, 'ID3')) {
                    $size = ((ord($head[6]) & 0x7f) << 21) | ((ord($head[7]) & 0x7f) << 14) | ((ord($head[8]) & 0x7f) << 7) | (ord($head[9]) & 0x7f);
                    $tag = (string) fread($fh, min($size, 16 * 1024 * 1024));
                    // prepared (it carries song prep's own tags) but not by LAME 3.100
                    $old = str_contains($tag, 'STATIONWAGON_SOURCE_LUFS') && !preg_match('/STATIONWAGON_PREP\x00+LAME 3\.100/', $tag);
                }
                fclose($fh);
            }
            $this->encoderCache[$file] = $old;
            @file_put_contents($cacheFile, json_encode($this->encoderCache), LOCK_EX);
        }
        return (bool) $this->encoderCache[$file];
    }

    /** @var array<string,bool>|null which files were made before round 51 (see madeWithOldEncoder) */
    private ?array $encoderCache = null;

    /**
     * The name a downloaded clip is saved under: "Artist - Title.mp3" (or just the title), safe for any file system,
     * with " (original)" for the file it was made from. An ad or a jingle is named by its title.
     */
    public static function downloadName(array $track, bool $original = false): string
    {
        $clean = fn(string $s) => trim((string) preg_replace('/\s+/u', ' ', (string) preg_replace('#[\x00-\x1f\x7f\\\\/:*?"<>|]+#u', ' ', $s)), " .");
        $title = $clean((string) ($track['title'] ?? ''));
        $artist = $clean((string) ($track['artist'] ?? ''));
        $base = $artist !== '' && $title !== '' ? "$artist - $title" : ($title !== '' ? $title : ($artist !== '' ? $artist : 'clip-' . (int) ($track['id'] ?? 0)));
        $base = mb_substr($base, 0, 150);
        return rtrim($base, ' .') . ($original ? ' (original)' : '') . '.mp3';
    }

    /** The file a song was made from, when the station has it, or null. */
    public function original(array $track): ?string
    {
        return self::originalPath($this->root, $track);
    }

    /**
     * Where a clip's original is under $root (its own copy in storage/originals, or the stored file itself when it was
     * never processed), or null. Static so a list can ask for each row (round 87's Original button); needs `sha1` and `file`.
     */
    public static function originalPath(string $root, array $track): ?string
    {
        if (empty($track['sha1']) || empty($track['file'])) {
            return null;
        }
        $kept = $root . '/storage/originals/' . $track['sha1'] . '.mp3';
        if (is_file($kept)) {
            return $kept;
        }
        $media = $root . '/storage/media/' . $track['file'];
        return $track['file'] === $track['sha1'] . '.mp3' && is_file($media) ? $media : null;
    }

    /**
     * Put a newly prepared copy in place of a song's file (the Song prep screen's "Apply to this
     * song"): same song, same id, its new length and loudness. Refused while it plays or just played,
     * like removing it. Returns what's wrong, or null.
     */
    public function replace(int $id, string $path, ?float $lufs, ?array $outro, bool $mastered, ?string $preset, Planner $planner, float $now, ?array $level = null): ?string
    {
        $track = $this->get($id);
        if ($track === null) {
            return 'That song isn’t in this library.';
        }
        if ($this->original($track) === null) {
            return 'The station doesn’t have this song’s original, so it can’t be prepared again. Upload it again instead.';
        }
        $planners = $this->everyPlanner($planner);
        foreach ($planners as $pl) {
            foreach ($pl->timeline($now) as $e) {
                if ($e['type'] === 'song' && $e['track_id'] === $id && $e['start'] <= $now + 2 * (float) $pl->setting('cut_lead_seconds') + 1 && $e['end'] > $now - self::LISTENER_GRACE_SECONDS) {
                    return '“' . $track['title'] . '” is on air (or just was). Try again in a few minutes.';
                }
            }
        }
        $scan = Mp3::scan($path, (float) Planner::settings($this->station)['segment_seconds']);
        if ($scan['frames'] === 0 || !$scan['pieces']) {
            return 'That isn’t an MP3 file this station can play.';
        }
        $content = (string) sha1_file($path);
        $file = "$content.mp3";
        $dir = $this->root . '/storage/media';
        // a song that went up as it was: its media file is its original, so keep that first
        if ($track['file'] === $track['sha1'] . '.mp3' && ($problem = $this->storeOriginal($track['sha1'], "$dir/{$track['file']}")) !== null) {
            return $problem;
        }
        if (!is_file("$dir/$file") && !copy($path, "$dir/$file")) {
            return 'Couldn’t save the file in storage/media.';
        }
        @chmod("$dir/$file", 0644);
        $cols = self::levelColumns($level, $lufs !== null, $mastered);
        $this->db->run('UPDATE ' . $this->db->table('tracks') . ' SET file = ?, duration_s = ?, bitrate_kbps = ?, sample_rate = ?, bytes = ?, pieces = ?,
            loudness_lufs = ?, mastered = ?, preset = ?, outro = ?, source_lufs = ?, level_gain_db = ?, level_target = ?, preset_settings = ? WHERE id = ?', [
            $file, $scan['duration'], $scan['bitrate'], $scan['sample_rate'], filesize($path), json_encode($scan['pieces']),
            $lufs !== null && is_finite($lufs) ? round(max(-70.0, min(0.0, $lufs)), 2) : null, $mastered ? 1 : 0,
            $mastered && $preset !== null && trim($preset) !== '' ? mb_substr(trim($preset), 0, 60) : null, self::outro($outro),
            $cols['source_lufs'], $cols['level_gain_db'], $cols['level_target'], $cols['preset_settings'], $id,
        ]);
        foreach ($planners as $pl) {
            $pl->replan($now); // its coming plays use the new file
        }
        if ($track['file'] !== $file) {
            $this->dropUnused($track['file']);
        }
        return null;
    }

    /** Space the station's songs take, in bytes (the ads are counted on the Ads screen). */
    public function bytes(): int
    {
        return (int) $this->db->run('SELECT COALESCE(SUM(bytes), 0) FROM ' . $this->db->table('tracks') . " WHERE station_id = ? AND kind = 'song'", [$this->station['id']])->fetchColumn();
    }

    public static function titleFromFilename(string $file): string
    {
        $name = trim((string) preg_replace('/[_]+/', ' ', (string) preg_replace('/\.mp3$/i', '', $file)));
        return $name === '' ? $file : $name;
    }
}
