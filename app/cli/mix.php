<?php
// The server-mixed stream (2026-12-01, a test; src/MixStream.php): mix the coming crossfades of every stream someone
// listened to the mixed playlist of lately (cli/mix-node.mjs), then remove old mixed files. Started in the background by
// the mixed playlist when a region due within the minute isn't mixed yet (a Skip), and from cli/prep.php (cron every
// minute). A second copy started while one mixes exits at once (the mixer's own lock).
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }

require __DIR__ . '/../src/bootstrap.php';
use Stationwagon\{Config, Db, MixStream};

if (!Config::isInstalled()) {
    exit(0);
}
@set_time_limit(0);
foreach (MixStream::fillWanted(Db::fromConfig(), SW_ROOT) as $line) {
    echo gmdate('H:i:s'), ' ', $line, "\n";
}
