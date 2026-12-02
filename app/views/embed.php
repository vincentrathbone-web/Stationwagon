<?php use function Stationwagon\h; use Stationwagon\App; use Stationwagon\Skins;
/** @var ?array $station @var string $look: '', 'light' (websites with a light background) or 'ocean' (Gansbaai's site, round 79), from ?look= @var int $delay: the listener delay @var bool $bar: the long, flat bar under the staff's screens (round 61) */
$name = $station['name'] ?? 'Stationwagon';
?>
<!doctype html>
<html lang="en"<?= $look !== '' ? ' class="' . h($look) . '"' : '' ?>>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title><?= h($name) ?> · <?= $bar ? 'On air now' : 'Listen live' ?></title>
<?= Skins::headScript() ?>
<?= App::icons() ?>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700;800&family=DM+Mono:wght@400;500&family=Barlow:wght@400;500;600&family=Barlow+Semi+Condensed:wght@500;600;700&family=Share+Tech+Mono&family=Sora:wght@300;400;600;700&display=swap">
<link rel="stylesheet" href="<?= h(App::asset('assets/app.css')) ?>">
</head>
<body class="embed<?= $bar ? ' barpage' : '' ?>">
<div class="em<?= $bar ? ' bar' : '' ?>" id="embed"<?= $bar ? ' data-kind="bar"' : '' ?> data-base="<?= h(App::url('')) ?>"<?= ($streamSlug ?? '') !== '' ? ' data-stream="' . h($streamSlug) . '"' : '' ?> data-delay="<?= (int) $delay ?>" data-mix="<?= \Stationwagon\MixStream::DEFAULT ? 1 : 0 ?>" data-station="<?= h($name) ?>" data-meter="<?= h(App::asset('assets/outwave-meter.js')) ?>">
  <?php /* shown when the frame is tall enough (280 px and up, app.css): the album art, the copyright line, the spectrum and the output strip */ ?>
  <div class="em-art" id="emArt" role="img" aria-label="Album art (a CD in its case when the song has none)">
    <img id="emArtImg" alt="" hidden>
    <svg viewBox="0 0 120 120" aria-hidden="true">
      <rect class="cd-case" x="3" y="3" width="114" height="114" rx="5"/>
      <rect class="cd-hinge" x="3" y="3" width="12" height="114" rx="3"/>
      <line class="cd-groove" x1="9" y1="10" x2="9" y2="110"/>
      <circle class="cd-disc" cx="67" cy="60" r="43"/>
      <circle class="cd-track" cx="67" cy="60" r="34"/>
      <circle class="cd-track" cx="67" cy="60" r="25"/>
      <circle class="cd-hub" cx="67" cy="60" r="13"/>
      <circle class="cd-hole" cx="67" cy="60" r="5"/>
      <path class="cd-shine" d="M15 3 H62 L15 62 Z"/>
    </svg>
  </div>
  <?php if (!$bar): /* the bar has no Listen: it runs while it's open, muted until its speaker is pressed */ ?>
  <button class="em-play" id="emPlay" type="button" aria-pressed="false" aria-label="Listen">
    <svg class="i-play" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l10 6-10 6z"/></svg>
    <svg class="i-stop" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1.5"/></svg>
  </button>
  <?php endif ?>
  <?php if ($bar): /* the bar's speaker: heard or quiet; pointing at it (or a tap) brings the volume up out of it */ ?>
  <div class="em-sound" id="emSound">
    <div class="em-volpop" id="emVolPop" hidden><input class="em-vol" id="emVol" type="range" min="0" max="100" value="80" aria-label="Volume" title="Volume"></div>
    <button class="em-mute" id="emMute" type="button" aria-pressed="true" aria-label="Unmute" title="Unmute">
      <svg class="i-on" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2z"/><path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6 6 0 0 1 0 9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
      <svg class="i-off" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2z"/><path d="M11 6l4 4M15 6l-4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
    </button>
  </div>
  <?php endif ?>
  <div class="em-body">
    <p class="em-top"><span class="em-lamp" id="emLamp"><i></i><span id="emMode">AutoDJ</span></span><?php if (count($barStreams ?? []) > 1): /* the bar picks the stream it plays (round 75): a plain list, so the system's own menu opens it, outside a short bar */ ?><select class="em-streams" id="emStream" aria-label="The stream the bar plays" title="The stream the bar plays (only here: the screens keep their own)">
      <?php foreach ($barStreams as $s): $slug = $s['main'] ? '' : (string) $s['slug']; ?><option value="<?= h($slug) ?>" data-url="<?= h(App::url($slug)) ?>"<?= $slug === ($streamSlug ?? '') ? ' selected' : '' ?>><?= h($s['name']) ?></option><?php endforeach ?>
    </select><?php else: ?><a class="em-name" href="<?= h(App::url($streamSlug ?? '')) ?>" target="_blank" rel="noopener"><?= h($name) ?></a><?php endif ?></p>
    <p class="em-title" id="emTitle" aria-live="polite">Loading…</p>
    <button class="em-rights" id="emRights" type="button" hidden aria-haspopup="dialog"></button>
    <canvas class="em-spec" id="emSpec" aria-hidden="true"></canvas>
  </div>
  <canvas class="em-wave" id="emWave" role="img" aria-label="What you hear: the sound scrolling past the white line (now), each song in its own colour, and the coming seconds dimmed on the right"></canvas>
  <div class="em-prog">
    <div class="em-bar" aria-hidden="true"><div id="emFill"></div></div>
    <p class="em-meta"><span id="emState">Press play to listen</span><span id="emNext"></span></p>
  </div>
  <div class="em-rdlg" id="emRDlg" role="dialog" aria-label="Copyright details" hidden>
    <p class="em-rsong" id="emRSong"></p>
    <div id="emRBody"></div>
    <button class="btn sm" type="button" id="emRClose">Close</button>
  </div>
  <div class="em-side">
    <a class="em-open" id="emOpen" href="<?= h(App::url($streamSlug ?? '')) ?>" target="_blank" rel="noopener">Open the player <span aria-hidden="true">↗</span></a>
    <span class="em-foot"><a class="em-brand" href="<?= h(App::url('')) ?>" target="_blank" rel="noopener" title="Powered by Stationwagon" aria-label="Powered by Stationwagon"><?= App::mark() ?></a><?= Skins::picker(true) ?><a class="em-priv" href="<?= h(App::url('privacy')) ?>" target="_blank" rel="noopener">Privacy</a></span>
  </div>
</div>
<script src="<?= h(App::asset('assets/skin.js')) ?>" defer></script>
<script src="<?= h(App::asset('assets/fades.js')) ?>" defer></script>
<script src="<?= h(App::asset('assets/listeners.js')) ?>" defer></script>
<script src="<?= h(App::asset('assets/outwave.js')) ?>" defer></script>
<script src="<?= h(App::asset('assets/spectrum.js')) ?>" defer></script>
<script src="<?= h(App::asset('assets/rights.js')) ?>" defer></script>
<?php /* the station page's player: the songs on two decks with their crossfades, live shows from the stream (round 60) */ ?>
<script src="<?= h(App::asset('assets/player.js')) ?>" defer></script>
<script src="<?= h(App::asset('assets/embed.js')) ?>" defer></script>
</body>
</html>
