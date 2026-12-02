<?php
declare(strict_types=1);

namespace Stationwagon;

use Throwable;

/**
 * The server-mixed stream (2026-12-01; the station's default stream since 2026-12-02: api/stream.php, ?mix=0 the plain one). It has the very
 * pieces and times of the station's HLS stream (Planner::segments), but where songs overlap (a crossfade, a jingle or
 * an ad blending in or out, a Skip's fade) the server mixes those pieces once, for every listener, with the fades the
 * two-deck player uses (player.js, ahead.gain). Every other piece is still the stored song's bytes. A song fades out
 * under the start of a live show as it does in the two-deck player (2026-12-02): the show's first pieces are mixed with
 * the song's tail as soon as they arrive from the studio (a show's pieces are one MP3 stream cut on whole frames, so the
 * mixer reads them as one file). Out of a show the next song starts straight after the DJ's last piece, as in the
 * two-deck player. A player then only plays the stream: no two decks, no Web Audio, any HLS player (Android's own,
 * Safari, VLC, hls.js). Since 2026-12-02 this is the station's default stream (api/stream.php; ?mix=0 gives the plain one).
 *
 * A "region" is a run of pieces that need mixing; Node mixes and encodes it (cli/mix-node.mjs) into one file per piece,
 * storage/mix/<id>-<k>.mp3, then writes <id>.json. Its id is a hash of everything that shapes its sound, so a changed
 * timeline (a Skip) gives a new region and the old one is simply never used. The mixer runs ahead from the background
 * jobs (cli/prep.php every minute, only while someone listened to the mixed stream lately), and the playlist starts it
 * at once when a region due within the minute isn't ready (a Skip). The playlist's edge is LAG_SECONDS behind the
 * planner's clock to give it that time. After a quiet spell (nobody listened, so no background runs) the playlist
 * request itself mixes the regions it is about to list, waiting up to WAIT_SECONDS for the mixer (mixNow). A region
 * still not ready when its first piece is due goes out as the stored pieces with a discontinuity (a hard cut, as the
 * plain stream has at every song).
 *
 * What the playlist has published is kept (state-<station id>.json): a piece never changes its address once listed,
 * and the discontinuity sequence counts only real breaks, so the stream is continuous across songs.
 */
final class MixStream
{
    /**
     * Whether api/stream.php, the station page, the embed and the staff bar use the mixed stream when the address doesn't
     * say (?mix=1 or ?mix=0). true since 2026-12-02 (the user); false puts every listener back on the plain stream and
     * the two-deck player (player.js reads it from the page: views/player.php, views/embed.php).
     */
    public const DEFAULT = true;
    /** In every region's id: a change to how regions are mixed makes new files */
    public const VERSION = 1;
    /** The mixed playlist's edge is this far behind the planner's clock: time to mix after a Skip */
    public const LAG_SECONDS = 8.0;
    /** The background jobs mix regions up to this far ahead (not further: a Skip or a changed plan throws away what was mixed after it) */
    public const AHEAD_SECONDS = 300.0;
    /** ...but only once the soonest is this close, so one run (one start of Node) mixes several */
    public const LEAD_SECONDS = 150.0;
    /** A region due this soon and not ready starts the mixer at once */
    public const SOON_SECONDS = 60.0;
    /** Mixed files are kept this long after they were made */
    public const KEEP_SECONDS = 7200;
    /** The background jobs mix only while someone asked for the mixed stream this lately */
    public const WANTED_SECONDS = 900;
    /** LAME -q for the mixed pieces: 2 sounds the same as 0 (round 51's measure) at about twice the speed */
    public const QUALITY = 2;
    /** A playlist request waits at most this long for regions it is about to list (mixNow) */
    public const WAIT_SECONDS = 4.0;
    /** The mixer's run log (storage/mix/stats.log) is cut to its newest half past this size */
    public const LOG_BYTES = 1048576;
    /** A failed region is tried again after this long */
    private const RETRY_SECONDS = 300;
    private const EPS = 0.002;

    private ?array $layoutCache = null;
    private ?string $node = null;

    public function __construct(private readonly Planner $planner, private readonly string $root)
    {
    }

    /** Mix with this Node rather than the station's (tests) */
    public function withNode(string $node): self
    {
        $this->node = $node;
        return $this;
    }

    public static function dir(string $root): string
    {
        return $root . '/storage/mix';
    }

    private function stationId(): int
    {
        return (int) $this->planner->station()['id'];
    }

    /** The fade an entry blends out over when the next one starts (player.js fadeOf) */
    public static function fadeOf(array $e): float
    {
        if ($e['type'] !== 'song') {
            return 0.5;
        }
        $full = (float) ($e['full'] ?: $e['play']);
        return max(0.3, min((float) $e['fade_out'], $full - (float) $e['play'] + 0.001));
    }

    /** A live show's pieces read one after another, as the mixer names them (a region's spec lists the parts under 'live') */
    public static function liveFile(array $e): string
    {
        return 'live-' . preg_replace('/[^A-Za-z0-9._-]/', '', (string) $e['public_id']) . '.mp3';
    }

    /** A live show's pieces as [byte offset, length, seconds, file name], the offsets counted through its pieces one after another */
    private function livePieces(array $e): array
    {
        $out = [];
        $at = 0;
        $dir = $this->root . '/storage/live/' . $e['public_id'];
        foreach ($this->planner->pieces($e) as [$name, $dur]) {
            $size = (int) @filesize($dir . '/' . $name);
            if ($size <= 0) {
                break; // not there (cleaned up): nothing after it can be placed either
            }
            $out[] = [$at, $size, (float) $dur, (string) $name];
            $at += $size;
        }
        return $out;
    }

    // ---- Which pieces need mixing ------------------------------------------------------------------

    /**
     * The stream's pieces (msn order) from these entries, each marked pure (its stored bytes) or in a region, and the
     * regions with their specs for Node.
     * @return array{pieces:list<array>,regions:array<string,array>}
     */
    public function layout(array $entries): array
    {
        $entries = array_values($entries);
        // each entry's pieces (a song removed from the library while still in the recent plan has none: heard nowhere);
        // a live show's as [byte offset, length, seconds, file] in its pieces read one after another (livePieces)
        $pcs = array_map(fn($e) => $e['type'] === 'song' ? $this->planner->pieces($e) : $this->livePieces($e), $entries);
        $song = fn(int $i) => $entries[$i]['type'] === 'song' && $pcs[$i];
        $contig = []; // $contig[$i]: entry $i (a song or a live show) follows a song without a gap (only then do they blend)
        foreach ($entries as $i => $e) {
            $p = $entries[$i - 1] ?? null;
            $contig[$i] = $p !== null && $song($i - 1) && $pcs[$i] && abs($p['end'] - $e['start']) <= 0.05;
        }
        // where each song can be heard: from its start until its fade out under the next is over (or its own end)
        $heard = [];
        foreach ($entries as $i => $e) {
            if (!$song($i)) {
                continue;
            }
            $until = isset($entries[$i + 1]) && ($contig[$i + 1] ?? false) ? $entries[$i + 1]['start'] + self::fadeOf($e) : $e['end'];
            $heard[$i] = [$e['start'], min($until, $e['start'] + (float) ($e['full'] ?: $e['play']))];
        }
        $pieces = [];
        foreach ($entries as $i => $e) {
            $t = $e['start'];
            $fadeIn = $contig[$i] ? self::fadeOf($entries[$i - 1]) : 0.0;
            foreach ($pcs[$i] as $k => $p) {
                [$offset, $length, $dur] = $p;
                $pure = $t - $e['start'] >= $fadeIn - self::EPS;
                foreach ($heard as $j => [$from, $to]) {
                    if ($j !== $i && $from < $t + (float) $dur - self::EPS && $to > $t + self::EPS) {
                        $pure = false;
                        break;
                    }
                }
                $piece = ['msn' => $e['seq'] + $k, 'i' => $i, 'n' => $e['n'], 'k' => $k, 'start' => $t, 'dur' => (float) $dur,
                    'type' => $e['type'], 'offset' => (int) $offset, 'length' => (int) $length, 'pure' => $pure, 'joins' => $k > 0 || $contig[$i]];
                if ($e['type'] === 'song') {
                    $piece += ['file' => (string) $e['file'], 'title' => trim(($e['artist'] ? $e['artist'] . ' – ' : '') . $e['title'])];
                } else {
                    $piece += ['file' => self::liveFile($e), 'title' => 'LIVE · ' . $e['title'],
                        'uri' => 'storage/live/' . rawurlencode((string) $e['public_id']) . '/' . rawurlencode((string) $p[3])];
                }
                $pieces[] = $piece;
                $t += (float) $dur;
            }
        }
        // regions: runs of pieces that need mixing, never across a break (a gap or a live show)
        $regions = [];
        $run = [];
        $close = function () use (&$run, &$regions, &$pieces, $entries, $contig, $heard, $pcs): void {
            if (!$run) {
                return;
            }
            $first = $pieces[$run[0]];
            $last = $pieces[end($run)];
            $from = $first['start'] - 0.2;
            $to = $last['start'] + $last['dur'] + 0.2;
            // the songs heard in or near it, as one unbroken chain of entries
            $idx = [];
            foreach ($heard as $j => [$a, $b]) {
                if ($a < $to && $b > $from) {
                    $idx[] = $j;
                }
            }
            foreach ($run as $r) {
                $idx[] = $pieces[$r]['i'];
            }
            $next = $pieces[end($run) + 1] ?? null;
            if ($next !== null && $next['type'] === 'song' && $next['joins'] && $next['pure']) {
                $idx[] = $next['i'];
                $nextSpec = ['file' => $next['file'], 'offset' => $next['offset']];
            } elseif ($last['type'] === 'live') {
                // the show's next piece (there, or still to come from the studio) may borrow bytes from the end of this one:
                // the region's last frames carry the most a frame can borrow, read from this piece's own frames
                $nextSpec = ['file' => $last['file'], 'offset' => $last['offset'] + $last['length'], 'any' => true];
            } else {
                $nextSpec = null;
            }
            $lo = min($idx);
            $hi = max($idx);
            for ($j = $first['i']; $j > $lo; $j--) {
                if (!$contig[$j]) {
                    $lo = $j; // nothing before a break blends in
                    break;
                }
            }
            $sources = [];
            $live = [];
            for ($j = $lo; $j <= $hi; $j++) {
                $e = $entries[$j];
                $ps = $pcs[$j];
                $lastPiece = end($ps);
                $file = $e['type'] === 'song' ? (string) $e['file'] : self::liveFile($e);
                // the last song's end and fade out only when they are heard here: a Skip that cuts it later, or a
                // changed fade, leaves this region (its id) as it is (a live show is always the last, never ending here)
                $endsHere = $j < $hi || ($e['type'] === 'song' && $e['end'] <= $to + 0.1);
                if ($e['type'] === 'live') {
                    // the show's pieces the region reads: up to its own last one (the ones after would change its id)
                    $upto = max(array_map(fn($r) => $pieces[$r]['i'] === $j ? $pieces[$r]['k'] : 0, $run));
                    $live[$file] = array_map(fn($q) => $e['public_id'] . '/' . $q[3], array_slice($ps, 0, $upto + 1));
                }
                $sources[] = ['n' => $e['n'], 'file' => $file, 'first' => (int) $ps[0][0],
                    'body_end' => $endsHere ? (int) $lastPiece[0] + (int) $lastPiece[1] : null,
                    'fade_in' => $contig[$j] ? round(self::fadeOf($entries[$j - 1]), 4) : null,
                    'fade_out' => $j < $hi && $contig[$j + 1] ? round(self::fadeOf($e), 4) : null];
            }
            $spec = ['v' => self::VERSION, 'shape' => (string) $this->planner->setting('fade_shape'), 'q' => self::QUALITY,
                'pieces' => array_map(fn($r) => ['n' => $pieces[$r]['n'], 'file' => $pieces[$r]['file'], 'offset' => $pieces[$r]['offset'], 'length' => $pieces[$r]['length']], $run),
                'sources' => $sources,
                'next' => $nextSpec];
            if ($live) {
                $spec['live'] = $live; // (only in regions with a live show: the songs' regions keep their ids)
            }
            $id = substr(sha1((string) json_encode($spec)), 0, 16);
            $before = $pieces[$run[0] - 1] ?? null;
            $regions[$id] = ['id' => $id, 'start' => $first['start'], 'end' => $last['start'] + $last['dur'], 'msn' => $first['msn'], 'count' => count($run),
                'pre' => $before !== null && $before['type'] === 'song' && $first['joins'] ? ['file' => $before['file'], 'end' => $before['offset'] + $before['length']] : null,
                'spec' => $spec];
            foreach ($run as $k => $r) {
                $pieces[$r]['region'] = $id;
                $pieces[$r]['rk'] = $k;
            }
            $run = [];
        };
        foreach ($pieces as $r => $p) {
            if ($p['pure'] || ($run && !$p['joins'])) {
                $close();
            }
            if (!$p['pure']) {
                $run[] = $r;
            }
        }
        $close();
        return ['pieces' => $pieces, 'regions' => $regions];
    }

    /**
     * The layout of the entries up to $until (and a margin after it, so every region starting by then is whole; regions
     * starting later are left out: they could still grow).
     */
    private function layoutAt(float $now, float $until): array
    {
        $key = $now . '/' . $until;
        if (!isset($this->layoutCache[$key])) {
            $entries = array_values(array_filter($this->planner->timeline($now), fn($e) => $e['start'] <= $until + 180));
            $l = $this->layout($entries);
            $l['regions'] = array_filter($l['regions'], fn($r) => $r['start'] <= $until);
            $this->layoutCache = [$key => $l];
        }
        return $this->layoutCache[$key];
    }

    // ---- Regions on disk -----------------------------------------------------------------------------

    /** A region's state: 'ready', 'unmixable' (Node said it can't be mixed: songs at different rates), 'failed' (lately) or null */
    public function status(string $id): ?string
    {
        $dir = self::dir($this->root);
        if (is_file("$dir/$id.json")) {
            $r = json_decode((string) @file_get_contents("$dir/$id.json"), true);
            return !empty($r['ok']) ? 'ready' : 'unmixable';
        }
        if (is_file("$dir/$id.fail") && time() - (int) @filemtime("$dir/$id.fail") < self::RETRY_SECONDS) {
            return 'failed';
        }
        return null;
    }

    /** Regions starting between $from and $to that still need mixing, soonest first */
    public function due(float $now, float $from, float $to): array
    {
        $out = [];
        foreach ($this->layoutAt($now, $to)['regions'] as $r) {
            if ($r['end'] > $from && $r['start'] < $to && $this->status($r['id']) === null) {
                $out[] = $r;
            }
        }
        usort($out, fn($a, $b) => $a['start'] <=> $b['start']);
        return $out;
    }

    // ---- The playlist ------------------------------------------------------------------------------

    /**
     * The mixed HLS playlist at $now: the last few pieces that began LAG_SECONDS ago.
     * @return array{status:int,body:string}
     */
    public function playlist(float $now, string $prefix = '../', bool $kick = true, bool $mixNow = true, ?array &$stats = null): array
    {
        $this->wanted();
        $layout = $this->layoutAt($now, $now + self::SOON_SECONDS);
        $edge = $now - self::LAG_SECONDS;
        $shown = [];
        foreach ($layout['pieces'] as $p) {
            if ($p['start'] <= $edge) {
                $shown[] = $p;
            }
        }
        if (!$shown) {
            // a stream that has only just begun (a new station or stream: nothing LAG_SECONDS old yet): its first piece, as
            // the plain stream lists it, rather than "not found" for the first seconds (only that one: the playlist must
            // never lose a piece from its end once the edge's own rule takes over)
            foreach ($layout['pieces'] as $p) {
                if ($p['start'] <= $now) {
                    $shown[] = $p;
                    break;
                }
            }
        }
        $shown = array_slice($shown, -Planner::WINDOW_SEGMENTS);
        // only the unbroken run up to the newest piece (a song taken out of the library while in the recent plan leaves
        // a hole in the numbering, which a playlist can't show)
        for ($i = count($shown) - 1; $i > 0; $i--) {
            if ($shown[$i]['msn'] !== $shown[$i - 1]['msn'] + 1) {
                $shown = array_slice($shown, $i);
                break;
            }
        }
        if (!$shown) {
            return ['status' => 503, 'body' => "#EXTM3U\n# Nothing on air yet: add songs to the library.\n"];
        }
        if ($mixNow) {
            $this->mixNow($now, $shown, $layout['regions'], $stats);
        }
        if ($kick && $this->due($now, $edge, $now + self::SOON_SECONDS)) {
            self::kick($this->root);
        }
        $published = $this->publish($shown, $layout['regions']);
        $target = (int) ceil((float) $this->planner->setting('segment_seconds')) + 1;
        $first = $published[0];
        $out = ['#EXTM3U', '#EXT-X-VERSION:3', "#EXT-X-TARGETDURATION:$target",
                '#EXT-X-MEDIA-SEQUENCE:' . $first['msn'], '#EXT-X-DISCONTINUITY-SEQUENCE:' . $first['dsn']];
        $dsn = $first['dsn'];
        foreach ($published as $s) {
            if ($s['dsn'] !== $dsn) {
                $out[] = '#EXT-X-DISCONTINUITY';
                $dsn = $s['dsn'];
            }
            $out[] = '#EXT-X-PROGRAM-DATE-TIME:' . Stream::date($s['start']);
            $out[] = sprintf('#EXTINF:%.3f,%s', $s['dur'], str_replace([',', "\n", "\r"], ' ', $s['title']));
            $out[] = $prefix . $s['uri'];
        }
        return ['status' => 200, 'body' => implode("\n", $out) . "\n"];
    }

    /**
     * Decide each piece's address and discontinuity number once, the first time it is listed, and keep it.
     * @return list<array{msn:int,dsn:int,start:float,dur:float,title:string,uri:string}>
     */
    private function publish(array $shown, array $regions): array
    {
        $dir = self::dir($this->root);
        if (!is_dir($dir)) {
            @mkdir($dir, 0775, true);
        }
        $path = $dir . '/state-' . $this->stationId() . '.json';
        $h = @fopen($path, 'c+');
        if ($h === false) {
            throw new \RuntimeException('The mixed stream can’t keep its state in ' . $dir);
        }
        try {
            flock($h, LOCK_EX);
            $state = json_decode((string) stream_get_contents($h), true);
            $state = is_array($state) ? $state + ['segs' => [], 'regions' => []] : ['segs' => [], 'regions' => []];
            $changed = false;
            $out = [];
            foreach ($shown as $p) {
                $key = (string) $p['msn'];
                if (!isset($state['segs'][$key])) {
                    $state['segs'][$key] = $this->decide($p, $regions, $state);
                    $changed = true;
                }
                $s = $state['segs'][$key];
                $out[] = ['msn' => $p['msn'], 'dsn' => (int) $s['dsn'], 'start' => $p['start'], 'dur' => $p['dur'], 'title' => $p['title'], 'uri' => (string) $s['uri']];
            }
            if ($changed) {
                $keep = max(array_map('intval', array_keys($state['segs']))) - 60;
                $state['segs'] = array_filter($state['segs'], fn($k) => (int) $k >= $keep, ARRAY_FILTER_USE_KEY);
                $state['regions'] = array_slice($state['regions'], -200, null, true);
                ftruncate($h, 0);
                rewind($h);
                fwrite($h, (string) json_encode($state));
                fflush($h);
            }
            return $out;
        } finally {
            flock($h, LOCK_UN);
            fclose($h);
        }
    }

    /** A piece's address and discontinuity number, the first time it is listed */
    private function decide(array $p, array $regions, array &$state): array
    {
        $prevKey = (string) ($p['msn'] - 1);
        $prev = $state['segs'][$prevKey] ?? null;
        if ($p['type'] === 'live' && !isset($p['region'])) {
            $src = ['kind' => 'live', 'uri' => $p['uri'], 'n' => $p['n'], 'k' => $p['k'], 'file' => $p['file'], 'offset' => $p['offset']];
            $uri = $p['uri'];
        } else {
            $id = $p['region'] ?? null;
            $mixed = false;
            if ($id !== null) {
                // a region is mixed or stored as a whole: decided when its first piece is listed (or, after a Skip
                // changed it part way, its first piece listed since)
                if (!isset($state['regions'][$id])) {
                    $state['regions'][$id] = $this->status($id) === 'ready' ? 'm' : 'f';
                }
                $mixed = $state['regions'][$id] === 'm';
            }
            $then = $prev !== null && $prev['src']['kind'] === 'mix' && !$prev['src']['last'] ? ($prev['src']['rest'][0] ?? null) : null;
            if ($mixed) {
                $r = $regions[$id];
                $rest = array_map(fn($q) => [$q['file'], $q['offset'], $q['length']], array_slice($r['spec']['pieces'], $p['rk'] + 1));
                $src = ['kind' => 'mix', 'id' => $id, 'k' => $p['rk'], 'last' => !$rest, 'next' => $r['spec']['next'], 'pre' => $r['pre'], 'rest' => $rest];
                $uri = 'storage/mix/' . $id . '-' . $p['rk'] . '.mp3';
            } elseif ($id !== null && $then === [$p['file'], $p['offset'], $p['length']]
                && is_file(self::dir($this->root) . '/' . $prev['src']['id'] . '-' . ($prev['src']['k'] + 1) . '.mp3')) {
                // a region already on air that a Skip changed after it (its new mix not ready in time): carry on with its
                // first mix while that has this same stored piece, rather than cut to the stored piece (a hard cut, and
                // a moment of silence where the piece's first frames borrow bytes the listener never got)
                $old = $prev['src'];
                $rest = array_slice($old['rest'], 1);
                $src = ['kind' => 'mix', 'id' => $old['id'], 'k' => $old['k'] + 1, 'last' => !$rest, 'next' => $old['next'], 'pre' => $old['pre'], 'rest' => $rest];
                $uri = 'storage/mix/' . $old['id'] . '-' . ($old['k'] + 1) . '.mp3';
            } elseif ($p['type'] === 'live') {
                // a live show's first piece whose mix wasn't ready in time: the studio's own piece (a hard cut into the show)
                $src = ['kind' => 'live', 'uri' => $p['uri'], 'n' => $p['n'], 'k' => $p['k'], 'file' => $p['file'], 'offset' => $p['offset']];
                $uri = $p['uri'];
            } else {
                $src = ['kind' => 'song', 'file' => $p['file'], 'offset' => $p['offset'], 'end' => $p['offset'] + $p['length']];
                $uri = Stream::address(['uri' => 'storage/media/' . rawurlencode($p['file']), 'range' => $p['length'] . '@' . $p['offset']]);
            }
        }
        $joins = $prev !== null && $p['joins'] && self::continues($prev['src'], $src);
        if ($prev === null) {
            // the first piece, or one after a hole: never a number lower than one already used
            $used = array_map(fn($s) => (int) $s['dsn'], $state['segs']);
            $dsn = $used ? max(max($used) + 1, (int) $p['n']) : (int) $p['n'];
        } else {
            $dsn = (int) $prev['dsn'] + ($joins ? 0 : 1);
        }
        return ['uri' => $uri, 'dsn' => $dsn, 'src' => $src];
    }

    /** Whether a piece's audio carries straight on from the one before it (else the playlist marks a discontinuity) */
    private static function continues(array $a, array $b): bool
    {
        if ($a['kind'] === 'mix' && $b['kind'] === 'live') {
            // out of the mixed start of a show into its next piece: the region's last frames carry what that piece borrows
            return $a['last'] && $a['next'] !== null && $a['next']['file'] === ($b['file'] ?? null) && $a['next']['offset'] === ($b['offset'] ?? null);
        }
        if ($a['kind'] === 'live' || $b['kind'] === 'live') {
            // the next piece of the same live show carries straight on (the studio's one stream, cut into pieces); into
            // or out of a show is a break (as in the plain stream: one discontinuity number per timeline entry)
            return $a['kind'] === 'live' && $b['kind'] === 'live' && ($a['n'] ?? null) === ($b['n'] ?? null) && ($b['k'] ?? -1) === ($a['k'] ?? -2) + 1;
        }
        if ($a['kind'] === 'song' && $b['kind'] === 'song') {
            return $a['file'] === $b['file'] && $a['end'] === $b['offset']; // the next bytes of the same song
        }
        if ($a['kind'] === 'song' && $b['kind'] === 'mix') {
            // into a region right after the stored piece it was mixed to follow
            return $b['k'] === 0 && $b['pre'] !== null && $b['pre']['file'] === $a['file'] && $b['pre']['end'] === $a['end'];
        }
        if ($a['kind'] === 'mix' && $b['kind'] === 'song') {
            // out of a region into the stored piece its last frames carry the borrowed bytes for
            return $a['last'] && $a['next'] !== null && $a['next']['file'] === $b['file'] && $a['next']['offset'] === $b['offset'];
        }
        return true; // mixed into mixed: each mixed frame stands on its own (no bit reservoir)
    }

    // ---- Mixing ------------------------------------------------------------------------------------

    /** Note that someone listens to this stream's mixed playlist (the background jobs mix only then) */
    private function wanted(): void
    {
        $dir = self::dir($this->root);
        $path = $dir . '/wanted-' . $this->stationId();
        if (is_file($path) && time() - (int) @filemtime($path) < 60) {
            return;
        }
        if (!is_dir($dir)) {
            @mkdir($dir, 0775, true);
        }
        @file_put_contents($path, (string) ($this->planner->station()['slug'] ?? ''));
    }

    /**
     * A live show's first pieces just arrived from the studio (Studio::addPiece): when someone listens to this stream's
     * mixed playlist, start the mixer now, so the song fading out under the show is mixed before the piece is listed
     * (LAG_SECONDS after it began, about two seconds after it arrives).
     */
    public static function liveArrived(string $root, int $stationId): bool
    {
        $f = self::dir($root) . '/wanted-' . $stationId;
        return is_file($f) && time() - (int) @filemtime($f) < self::WANTED_SECONDS && self::kick($root);
    }

    /** The streams someone listened to the mixed playlist of lately: their address names ('' for the main stream) */
    public static function wantedStreams(string $root): array
    {
        $out = [];
        foreach (glob(self::dir($root) . '/wanted-*') ?: [] as $f) {
            if (time() - (int) @filemtime($f) < self::WANTED_SECONDS) {
                $out[] = trim((string) @file_get_contents($f));
            }
        }
        return array_values(array_unique($out));
    }

    /**
     * Mix the regions due between now and AHEAD_SECONDS ahead (or only up to $ahead), soonest first, for about $budget
     * seconds. Returns what it did (one line each; [] when there was nothing to do, no Node, or another mixer works).
     * $node overrides the station's Node (tests). $stats collects each region's measures.
     */
    public function fill(float $now, ?string $node = null, int $budget = 40, ?float $ahead = null, ?array &$stats = null): array
    {
        $node ??= $this->node ?? NodeRuntime::ready();
        if ($node === null || !NodeRuntime::canStartPrograms()) {
            return [];
        }
        $lock = $this->lockMixer(0.0);
        if ($lock === null) {
            return [];
        }
        try {
            $this->layoutCache = null;
            $due = $this->due($now, $now - self::LAG_SECONDS - 30, $now + ($ahead ?? self::AHEAD_SECONDS));
            if (!$due || $due[0]['start'] > $now + self::LEAD_SECONDS) {
                return [];
            }
            return $this->runMixer($now, $due, $node, $budget, $stats);
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    /**
     * The regions of pieces about to be listed for the first time that aren't mixed yet, mixed now: after a quiet spell
     * (nothing mixed ahead while no one listened) or when the background mixer is late. A mixer already at work is waited
     * for (up to WAIT_SECONDS in all). Without it those pieces would go out stored: a hard cut where songs overlap.
     */
    private function mixNow(float $now, array $shown, array $regions, ?array &$stats = null): void
    {
        $state = json_decode((string) @file_get_contents(self::dir($this->root) . '/state-' . $this->stationId() . '.json'), true);
        $need = function () use ($shown, $regions, $state): array {
            $out = [];
            foreach ($shown as $p) {
                $id = $p['region'] ?? null;
                if ($id !== null && !isset($out[$id]) && !isset($state['segs'][(string) $p['msn']]) && !isset($state['regions'][$id]) && $this->status($id) === null) {
                    $out[$id] = $regions[$id];
                }
            }
            return array_values($out);
        };
        if (!$need()) {
            return;
        }
        $node = $this->node ?? NodeRuntime::ready();
        if ($node === null || !NodeRuntime::canStartPrograms()) {
            return;
        }
        $until = microtime(true) + self::WAIT_SECONDS;
        $lock = $this->lockMixer(self::WAIT_SECONDS);
        if ($lock === null) {
            return;
        }
        try {
            $left = $need(); // a mixer that was at work may have made them
            $budget = (int) floor($until - microtime(true));
            if ($left && $budget >= 1) {
                // (a listener waits on this request: Node is stopped 3 s past its budget, not a minute, so a hung mixer
                // holds the playlist about 7 s at most, well inside a player's 10 s)
                $this->runMixer($now, $left, $node, $budget, $stats, 3);
            }
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    /** The mixer's lock (one mixer at a time), waiting up to $wait seconds for it; null when it isn't free */
    private function lockMixer(float $wait)
    {
        $dir = self::dir($this->root);
        if (!is_dir($dir)) {
            @mkdir($dir, 0775, true);
        }
        $lock = @fopen($dir . '/render.lock', 'c');
        if ($lock === false) {
            return null;
        }
        $until = microtime(true) + $wait;
        while (!flock($lock, LOCK_EX | LOCK_NB)) {
            if (microtime(true) >= $until) {
                fclose($lock);
                return null;
            }
            usleep(100000);
        }
        return $lock;
    }

    /** Mix these regions with Node (cli/mix-node.mjs, for about $budget seconds; stopped $grace seconds after that); one line for each thing done or failed */
    private function runMixer(float $now, array $regions, string $node, int $budget, ?array &$stats = null, int $grace = 60): array
    {
        $dir = self::dir($this->root);
        $job = $dir . '/job-' . getmypid() . '.json';
        file_put_contents($job, (string) json_encode([
            'dir' => $dir, 'media' => $this->root . '/storage/media', 'live' => $this->root . '/storage/live', 'until' => (int) ((microtime(true) + $budget) * 1000),
            'regions' => array_map(fn($r) => ['id' => $r['id']] + $r['spec'], $regions),
        ]));
        $started = hrtime(true);
        [$code, $out, $err] = NodeRuntime::run([$node, SW_ROOT . '/cli/mix-node.mjs', $job], $budget + $grace);
        @unlink($job);
        $r = json_decode(trim($out), true);
        if (is_array($r)) {
            $r['proc_ms'] = (int) round((hrtime(true) - $started) / 1e6); // the whole run, Node's start included
        }
        if ($code !== 0 || !is_array($r)) {
            foreach ($regions as $d) {
                @touch("$dir/{$d['id']}.fail");
            }
            return ['Mixed stream: Node stopped (' . trim(substr($err !== '' ? $err : $out, 0, 300)) . ')'];
        }
        foreach ($r['failed'] ?? [] as $f) {
            @touch($dir . '/' . basename((string) $f['id']) . '.fail');
        }
        $stats = $r;
        @file_put_contents($dir . '/stats.log', json_encode(['at' => round($now, 3), 'stream' => $this->stationId()] + $r) . "\n", FILE_APPEND);
        $lines = [];
        if (($r['made'] ?? 0) > 0) {
            $lines[] = sprintf('Mixed stream: %d region(s) mixed in %.1f s (%.1f s of CPU)', $r['made'], ($r['ms'] ?? 0) / 1000, ($r['cpu_ms'] ?? 0) / 1000);
        }
        foreach ($r['failed'] ?? [] as $f) {
            $lines[] = 'Mixed stream: region ' . $f['id'] . ' failed: ' . $f['error'];
        }
        return $lines;
    }

    /** Start cli/mix.php in the background (at most every 3 s, and not while a mixer works). */
    public static function kick(string $root): bool
    {
        $dir = self::dir($root);
        $mark = $dir . '/kick.at';
        if ((is_file($mark) && microtime(true) - (float) @file_get_contents($mark) < 3) || NodeRuntime::ready() === null || !NodeRuntime::canStartPrograms()) {
            return false;
        }
        $lock = @fopen($dir . '/render.lock', 'c');
        if ($lock !== false) {
            $free = flock($lock, LOCK_EX | LOCK_NB);
            if ($free) {
                flock($lock, LOCK_UN);
            }
            fclose($lock);
            if (!$free) {
                return false;
            }
        }
        @file_put_contents($mark, (string) microtime(true));
        $php = PrepQueue::phpCli();
        if ($php === null) {
            return false;
        }
        $script = SW_ROOT . '/cli/mix.php';
        if (NodeRuntime::isWindows()) {
            $h = @popen('start "" /B /LOW ' . escapeshellarg($php) . ' ' . escapeshellarg($script) . ' > NUL 2>&1', 'r');
            if ($h === false) {
                return false;
            }
            pclose($h);
            return true;
        }
        $nice = is_file('/usr/bin/nice') || is_file('/bin/nice') ? 'nice -n 19 ' : '';
        $setsid = is_file('/usr/bin/setsid') || is_file('/bin/setsid') ? 'setsid ' : '';
        $p = @proc_open(['/bin/sh', '-c', $setsid . 'nohup ' . $nice . escapeshellarg($php) . ' ' . escapeshellarg($script) . ' > /dev/null 2>&1 &'],
            [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
        if (!is_resource($p)) {
            return false;
        }
        proc_close($p);
        return true;
    }

    /** Mix for every stream someone listened to lately, then tidy up; what it did, one line each (cli/mix.php, cli/prep.php). */
    public static function fillWanted(Db $db, string $root, ?string $node = null, int $budget = 40): array
    {
        $lines = [];
        foreach (self::wantedStreams($root) as $slug) {
            try {
                $planner = Streams::planner($db, $slug === '' ? null : $slug);
                if ($planner !== null) {
                    array_push($lines, ...(new self($planner, $root))->fill(microtime(true), $node, $budget));
                }
            } catch (Throwable $ex) {
                $lines[] = 'Mixed stream: ' . $ex->getMessage();
            }
        }
        self::cleanup($root);
        return $lines;
    }

    /** Remove mixed files older than KEEP_SECONDS (and stale job and fail marks; never the state), and cut the run log once it passes LOG_BYTES. */
    public static function cleanup(string $root, ?int $now = null): int
    {
        $now ??= time();
        $gone = 0;
        foreach (glob(self::dir($root) . '/*.{mp3,json,fail,tmp}', GLOB_BRACE) ?: [] as $f) {
            if (str_contains(basename($f), 'state-')) {
                continue;
            }
            if ($now - (int) @filemtime($f) > self::KEEP_SECONDS && @unlink($f)) {
                $gone++;
            }
        }
        // the mixer's run log (a line a run): its newest half once it passes LOG_BYTES, from a whole line
        $log = self::dir($root) . '/stats.log';
        if ((int) @filesize($log) > self::LOG_BYTES) {
            $tail = (string) @file_get_contents($log, false, null, -intdiv(self::LOG_BYTES, 2));
            $cut = strpos($tail, "\n");
            @file_put_contents($log, $cut === false ? '' : substr($tail, $cut + 1), LOCK_EX);
        }
        return $gone;
    }
}
