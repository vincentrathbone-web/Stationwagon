<?php
// Live HLS playlist for listeners. A real file (not a front-controller route) so .htaccess can give
// it its own cache header: Cloudflare keeps it 2 s (one PHP run per location every 2 s, however
// many listeners), browsers always ask again. The Cloudflare Cache Rule matches */api/stream.php*.
declare(strict_types=1);
require __DIR__ . '/../src/bootstrap.php';
use Stationwagon\{Config, Jobs, MixStream, Planner, Stream};

header('Content-Type: application/vnd.apple.mpegurl');
header('Access-Control-Allow-Origin: *');
if (!Config::isInstalled()) {
    http_response_code(503);
    echo "#EXTM3U\n# Not set up yet.\n";
    exit;
}
Jobs::afterVisit(); // the background jobs, when due, once this answer is out
try {
    // the server-mixed stream (crossfades mixed on the server, src/MixStream.php): the default since 2026-12-02 (it was
    // ?mix=1, a test, from 2026-12-01). ?mix=0 gives the plain stream (each song's own pieces: the two-deck player's
    // live deck, and the way back should the mixed one ever misbehave; the default is MixStream::DEFAULT)
    $mix = $_GET['mix'] ?? '';
    $out = ($mix === '' ? MixStream::DEFAULT : $mix !== '0')
        ? (new MixStream(Planner::forRequest(false), SW_ROOT))->playlist(microtime(true))
        : Stream::playlist(Planner::forRequest(false), microtime(true));
} catch (Throwable $ex) {
    error_log('Stationwagon stream: ' . $ex);
    $out = ['status' => 503, 'body' => "#EXTM3U\n# The station is busy. Try again.\n"];
}
http_response_code($out['status']);
echo $out['body'];
