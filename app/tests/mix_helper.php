<?php
// Helper for tests/mixstream_test.mjs (the server-mixed stream, 2026-12-01): a throwaway station on a throwaway
// database, a simulated clock run through the mixed playlist, and clean-up. JSON in (argv[2]) and out (stdout).
//   php mix_helper.php setup '{"songs":[{"path","title","kind"}],"settings":{…},"ads":{…},"jingles":{…}}'
//       -> {"root","db","station"}
//   php mix_helper.php simulate '{"root","db","t0","t1","step","fill_every","skips":[t…],"hold":[[from,to]…],"hold_after":[[skip index,seconds]…],"quiet_until","node",
//       "live":{"parts":[[path, seconds]…]} or {"piece","pieces","seconds"},"hang":true}'   (live: after the run, a live show of these
//       pieces (one recording cut on whole frames, as the studio sends it) or that many of that one MP3; hang: then a cold
//       start with Node made to hang)
//       -> {"playlists":[{"t","body","ms"}],"fills":[{"t","why","stats"}],"entries":[…],"pieces":{track id:[…]}}
//   php mix_helper.php cleanup '{"root","db"}'
//   php mix_helper.php cleanup_scene            -> what MixStream::cleanup kept and removed, and the run log's size
declare(strict_types=1);
require __DIR__ . '/lib.php';
use Stationwagon\{Ads, Db, Jingles, Library, MixStream, Planner, Stream};

$cmd = $argv[1] ?? '';
$in = json_decode($argv[2] ?? '{}', true) ?: [];
if (isset($in['file'])) {
    $in = json_decode((string) file_get_contents($in['file']), true) ?: [];
}
ob_start(); // lib.php's helpers print; only the JSON goes out
// a warning or notice anywhere is a failure (in a playlist it would break the stream: hls.js reads no "#EXTM3U" first)
set_error_handler(static function (int $no, string $msg, string $file, int $line): bool {
    if (!(error_reporting() & $no)) {
        return false; // silenced with @ on purpose (a file that may not be there yet)
    }
    throw new ErrorException($msg, 0, $no, $file, $line);
});

function station_planner(Db $db, string $root): Planner
{
    $station = $db->run('SELECT * FROM ' . $db->table('stations') . ' ORDER BY id LIMIT 1')->fetch();
    return new Planner($db, $station, $root);
}

function db_for(array $in): Db
{
    $cfg = require $in['root'] . '/config.local.php';
    return Db::connect($cfg['db']);
}

$out = [];
if ($cmd === 'setup') {
    $t = test_database('mix');
    $root = temp_root('mix');
    test_install($t, $root);
    $db = db_for(['root' => $root]);
    $st = $db->table('stations');
    $station = $db->run("SELECT * FROM $st ORDER BY id LIMIT 1")->fetch();
    $own = json_decode((string) ($station['settings'] ?? ''), true) ?: [];
    $db->run("UPDATE $st SET settings = ? WHERE id = ?", [json_encode(($in['settings'] ?? []) + $own), $station['id']]);
    $station = $db->run("SELECT * FROM $st ORDER BY id LIMIT 1")->fetch();
    $lib = new Library($db, $station, $root);
    $ids = [];
    foreach ($in['songs'] ?? [] as $s) {
        $kind = $s['kind'] ?? 'song';
        $r = $lib->import($s['path'], $s['title'] ?? null, $s['artist'] ?? 'Test', basename($s['path']), null, null, null, false, null, null, $kind);
        if ($kind === 'jingle') {
            (new Jingles($db, $station))->create($r['id']);
        } elseif ($kind === 'ad') {
            (new Ads($db, $station))->create($r['id'], 'Test Advertiser');
        }
        $ids[] = $r['id'];
    }
    if (isset($in['ads'])) {
        [, $problem] = (new Ads($db, $station))->saveSettings($in['ads']);
        if ($problem !== null) {
            throw new RuntimeException('Ad settings: ' . $problem);
        }
        // many plays a day, so a short run has several ad breaks (the picker spaces each ad over its day)
        $db->run('UPDATE ' . $db->table('ads') . ' SET daily_target = ?', [(int) ($in['ads']['daily_target'] ?? 5)]);
    }
    if (isset($in['jingles'])) {
        [, $problem] = (new Jingles($db, $station))->saveSettings($in['jingles']);
        if ($problem !== null) {
            throw new RuntimeException('Jingle settings: ' . $problem);
        }
    }
    $out = ['root' => $root, 'db' => $t['name'], 'station' => (int) $station['id'], 'tracks' => $ids];
} elseif ($cmd === 'simulate') {
    $db = db_for($in);
    $root = $in['root'];
    $t0 = (float) $in['t0'];
    $t1 = (float) $in['t1'];
    $step = (float) ($in['step'] ?? 2);
    $fillEvery = (float) ($in['fill_every'] ?? 60);
    $skips = array_map('floatval', $in['skips'] ?? []);
    $hold = $in['hold'] ?? [];
    $holdAfter = $in['hold_after'] ?? []; // [[skip index, seconds]]: the mixer held from that Skip on
    $node = (string) $in['node'];
    $quietUntil = (float) ($in['quiet_until'] ?? -INF);
    $held = function (float $t) use (&$hold): bool {
        foreach ($hold as [$a, $b]) {
            if ($t >= $a && $t < $b) {
                return true;
            }
        }
        return false;
    };
    $playlists = [];
    $fills = [];
    $lastFill = -INF;
    $skipped = [];
    // a new station's first request plans its first songs (the plain stream's too): timed apart from the playlists
    $a = hrtime(true);
    station_planner($db, $root)->timeline($t0);
    $planMs = (hrtime(true) - $a) / 1e6;
    for ($t = $t0; $t <= $t1; $t += $step) {
        $planner = station_planner($db, $root);
        foreach ($skips as $k => $s) {
            if ($s <= $t && !isset($skipped[$k]) && $t - $lastFill <= $fillEvery - 6) {
                // a Skip that changes something: a song (not a jingle or ad) with 20 s or more still to play, and not in
                // the seconds before the minute's background run (so the playlist's kick is what starts the mixer)
                $on = array_values(array_filter($planner->timeline($t), fn($e) => $e['start'] <= $t && $e['end'] > $t));
                $e = $on[0] ?? null;
                if ($e === null || $e['type'] !== 'song' || !empty($e['jingle']) || !empty($e['ad']) || $e['end'] - $t < 20 || $t - $e['start'] < 5) {
                    continue;
                }
                $skipped[$k] = $planner->skip($t) + ['at' => $t];
                foreach ($holdAfter as [$hk, $secs]) {
                    if ((int) $hk === $k) {
                        $hold[] = [$t, $t + (float) $secs];
                    }
                }
                $planner = station_planner($db, $root);
            }
        }
        $mix = (new MixStream($planner, $root))->withNode($node);
        // the background jobs every minute, and what the playlist's kick starts at once (a region due within the minute)
        $why = null;
        if ($t - $lastFill >= $fillEvery) {
            $why = 'cron';
        } elseif ($mix->due($t, $t - MixStream::LAG_SECONDS, $t + MixStream::SOON_SECONDS)) {
            $why = 'kick';
        }
        if ($why !== null && !$held($t) && $t >= $quietUntil) { // before quiet_until: no one listened, so no background runs (a cold start)
            $stats = null;
            $lines = $mix->fill($t, $node, 120, null, $stats);
            if ($stats !== null || $lines) {
                $fills[] = ['t' => $t, 'why' => $why, 'stats' => $stats, 'lines' => $lines];
            }
            if ($why === 'cron') {
                $lastFill = $t;
            }
            $mix = (new MixStream(station_planner($db, $root), $root))->withNode($node);
        }
        // the playlist mixes what it is about to list itself when that isn't mixed yet (not while the mixer is held)
        $a = hrtime(true);
        $pstats = null;
        $pl = $mix->playlist($t, '../', false, !$held($t), $pstats);
        $ms = (hrtime(true) - $a) / 1e6;
        if ($pstats !== null) {
            $fills[] = ['t' => $t, 'why' => 'playlist', 'stats' => $pstats, 'lines' => []];
        }
        $playlists[] = ['t' => $t, 'status' => $pl['status'], 'body' => $pl['body'], 'ms' => $ms, 'mixed' => $pstats !== null];
    }
    $planner = station_planner($db, $root);
    $entries = $planner->entries($t0 - 60);
    $pieces = [];
    foreach ($entries as $e) {
        if ($e['type'] === 'song' && !isset($pieces[$e['track_id']])) {
            $pieces[$e['track_id']] = $planner->pieces(['type' => 'song', 'track_id' => $e['track_id'], 'piece_count' => PHP_INT_MAX]);
        }
    }
    $out = ['playlists' => $playlists, 'fills' => $fills, 'skips' => array_values($skipped), 'entries' => $entries, 'pieces' => $pieces,
        'settings' => Planner::settings($planner->station()), 'ahead' => MixStream::AHEAD_SECONDS, 'plan_ms' => $planMs];
    // a song taken out of the library while still in the recent plan (its entry has no pieces): the next playlist after it
    // (in a transaction, undone after)
    $recent = array_values(array_filter($entries, fn($e) => $e['type'] === 'song' && $e['start'] <= $t1 - 20 && $e['end'] > $t1 - 20));
    if ($recent) {
        $db->pdo->beginTransaction();
        try {
            $db->run('UPDATE ' . $db->table('tracks') . " SET pieces = '[]' WHERE id = ?", [$recent[0]['track_id']]);
            $pl = (new MixStream(station_planner($db, $root), $root))->withNode($node)->playlist($t1 + 2, '../', false, false);
            $out['removed_song'] = ['title' => $recent[0]['title'], 'n' => $recent[0]['n'], 'status' => $pl['status'], 'body' => $pl['body']];
        } finally {
            $db->pdo->rollBack();
        }
    }
    // a live show a minute after the run (the song before it fades out under its first piece, mixed on the server; the
    // rest is carried as the studio's own pieces, as in the plain stream): the mixed playlist beside the plain stream's
    // every step, from 20 s before it to 90 s after it
    if (!empty($in['live'])) {
        $admin = (int) $db->run('SELECT id FROM ' . $db->table('users') . ' ORDER BY id LIMIT 1')->fetchColumn();
        $parts = [];
        if (!empty($in['live']['parts'])) {
            foreach ($in['live']['parts'] as [$path, $secs]) {
                $parts[] = [(string) file_get_contents($path), (float) $secs];
            }
        } else {
            $one = (string) file_get_contents($in['live']['piece']);
            $parts = array_fill(0, (int) ($in['live']['pieces'] ?? 6), [$one, (float) ($in['live']['seconds'] ?? 6.0)]);
        }
        $n = count($parts);
        $dur = $parts[0][1];
        $T = $t1 + 60.0;
        $pid = null;
        $start = $T;
        $sent = 0;
        $ended = false;
        $lastFill = -INF;
        $live = ['went' => null, 'ended' => null, 'errors' => [], 'playlists' => []];
        for ($t = $T - 20; $t <= $T + $n * $dur + 90; $t += $step) {
            $planner = station_planner($db, $root);
            if ($pid === null && $t >= $T && $live['went'] === null) {
                $r = $planner->goLive($t, 'Mix test live', $admin)['result'];
                $pid = $r['live']['public_id'] ?? null;
                $start = (float) ($r['live']['start'] ?? $t);
                $live['went'] = ['t' => $t, 'start' => $start, 'public_id' => $pid, 'error' => $r['error'] ?? null];
                $planner = station_planner($db, $root);
            }
            // each piece sent once it has been recorded (at its end, and half a second on its way), as the studio does
            while ($pid !== null && $sent < $n && $t >= $start + array_sum(array_column(array_slice($parts, 0, $sent + 1), 1)) + 0.5) {
                $r = $planner->addPiece($t, $pid, $sent, $parts[$sent][1], $parts[$sent][0])['result'];
                if (isset($r['error'])) {
                    $live['errors'][] = $r['error'];
                    break;
                }
                $sent++;
            }
            if ($pid !== null && !$ended && $sent >= $n && $t >= $start + array_sum(array_column($parts, 1)) + 1) {
                $live['ended'] = ['t' => $t, 'result' => $planner->endLive($t, $pid)['result']];
                $ended = true;
                $planner = station_planner($db, $root);
            }
            $mix = (new MixStream($planner, $root))->withNode($node);
            if ($t - $lastFill >= $fillEvery) {
                $mix->fill($t, $node, 120);
                $lastFill = $t;
                $mix = (new MixStream(station_planner($db, $root), $root))->withNode($node);
            }
            $live['playlists'][] = ['t' => $t, 'mixed' => $mix->playlist($t, '../', false, true), 'plain' => Stream::playlist(station_planner($db, $root), $t)];
        }
        $live['sent'] = $sent;
        $live['entries'] = station_planner($db, $root)->entries($T - 120);
        $out['live'] = $live;
    }
    // a mixer that hangs (Node made to wait 30 s at its start): the playlist request that mixes for itself (a cold start)
    // must still answer within seconds, the crossfade going out as its stored pieces
    if (!empty($in['hang'])) {
        $from = $t1 + 900.0;
        $mix = (new MixStream(station_planner($db, $root), $root))->withNode($node);
        $todo = $mix->due($from, $from, $from + 600);
        $hang = ['region' => null];
        if ($todo) {
            $r = $todo[0];
            $t = $r['start'] + MixStream::LAG_SECONDS + 0.1; // its first piece is listed now
            $script = $root . '/hang.mjs';
            file_put_contents($script, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);\n");
            putenv('NODE_OPTIONS=--import=file:///' . str_replace('\\', '/', $script));
            try {
                $a = hrtime(true);
                $pl = (new MixStream(station_planner($db, $root), $root))->withNode($node)->playlist($t, '../', false, true);
                $ms = (hrtime(true) - $a) / 1e6;
            } finally {
                putenv('NODE_OPTIONS');
            }
            $state = json_decode((string) file_get_contents(MixStream::dir($root) . '/state-' . (int) $planner->station()['id'] . '.json'), true);
            $hang = ['region' => $r['id'], 'ms' => $ms, 'status' => $pl['status'], 'listed' => str_contains($pl['body'], 'storage/mix/' . $r['id']),
                'decided' => $state['regions'][$r['id']] ?? null, 'failed_mark' => is_file(MixStream::dir($root) . '/' . $r['id'] . '.fail')];
        }
        $out['hang'] = $hang;
    }
} elseif ($cmd === 'cleanup_scene') {
    // MixStream::cleanup in a folder of its own: mixed files, job and fail marks 3 hours old and fresh, the state, and a
    // run log past LOG_BYTES
    $root = temp_root('mixclean');
    $dir = MixStream::dir($root);
    mkdir($dir, 0775, true);
    $old = time() - 3 * 3600;
    foreach (['aaaaaaaaaaaaaaaa-0.mp3', 'aaaaaaaaaaaaaaaa.json', 'bbbbbbbbbbbbbbbb.fail', 'job-1.tmp', 'state-1.json'] as $f) {
        file_put_contents("$dir/$f", 'old');
        touch("$dir/$f", $old);
    }
    foreach (['cccccccccccccccc-0.mp3', 'cccccccccccccccc.json'] as $f) {
        file_put_contents("$dir/$f", 'new');
    }
    $line = json_encode(['at' => -1, 'made' => 1, 'regions' => [['id' => str_repeat('d', 16), 'ms' => 200]]]);
    $n = intdiv(MixStream::LOG_BYTES, strlen($line) + 1) + 50;
    $lines = [];
    for ($i = 0; $i < $n; $i++) {
        $lines[] = str_replace('"at":-1', '"at":' . $i, $line);
    }
    file_put_contents("$dir/stats.log", implode("
", $lines) . "
");
    $before = filesize("$dir/stats.log");
    $gone = MixStream::cleanup($root);
    $kept = array_map('basename', glob("$dir/*") ?: []);
    sort($kept);
    $log = file("$dir/stats.log", FILE_IGNORE_NEW_LINES);
    $out = ['gone' => $gone, 'kept' => $kept, 'log_before' => $before, 'log_after' => filesize("$dir/stats.log"), 'log_lines' => count($log),
        'log_whole' => count(array_filter($log, fn($l) => is_array(json_decode($l, true)))) === count($log), 'log_last' => json_decode((string) end($log), true)['at'] ?? null, 'log_max' => MixStream::LOG_BYTES, 'n' => $n];
    remove_tree($root);
} elseif ($cmd === 'cleanup') {
    $t = ['given' => false, 'name' => $in['db'], 'pdo' => new PDO('mysql:host=' . (getenv('SW_TEST_DB_HOST') ?: '127.0.0.1') . ';charset=utf8mb4', getenv('SW_TEST_DB_USER') ?: 'root', getenv('SW_TEST_DB_PASS') ?: '')];
    drop_test_database($t);
    remove_tree($in['root']);
    $out = ['ok' => true];
} else {
    fwrite(STDERR, "Usage: php mix_helper.php setup|simulate|cleanup '<json>'\n");
    exit(2);
}
ob_end_clean();
echo json_encode($out);
