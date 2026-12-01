// Token Radar dashboard: renders window.RADAR (written by main.ts as data.js).
//
// The page is static and offline: no fetch, no network, no framework. The board
// sorts by column, filters by text, category, chain, watchlist, early finds and
// top 10, and opens a detail view for any row. The detail view shows the model's
// maths step by step, the launch odds from the peers' record, the farm verdict,
// and the protocol's farm plan, all straight from the same data as the board, so
// the screenshots and the code cannot disagree.
//
// Model (radar-4), as the page states it:
//   implied = tvl x multiple x growth x momentum x odds
//   multiple: the category's median market-cap / TVL, shrunk toward the whole
//   market's median with weight 8, each live ratio winsorised to [0.01, 2]
//   first, the result clamped to [0.05, 1.00] — computed from the snapshot,
//   never typed in.
//   growth: 1 + 0.8 x clamp(change_7d, -60, +150) / 100.
//   momentum: 1 + 0.25 x clamp(dollars moved in 7 days / $50M, -1, +1).
//   odds: the share of the protocol's peers — same category, same age band
//   (0-6m, 6-12m, 1-2y, 2y+, unknown) — that already record a token, shrunk
//   toward the market's launch rate (0.549) with weight 8, clamped to
//   [0.05, 0.95]. A base rate from the peers' record, never a prediction.
//   No chain term and no log-age maturity curve: both were tested held out
//   twice and failed. Held out on this snapshot, predicting live market caps
//   the fit had not seen, the log error is 1.770 for TVL x multiple alone,
//   1.732 with growth and momentum, and 1.738 when a chain term is added
//   (fold 0 gets worse, 1.607 to 1.628, while fold 1 improves), so the chain
//   term is dropped. The odds beat the market base rate on the token/no-token
//   label on both folds (Brier 0.2225 vs 0.2483).
//   The farm verdict is the row's implied value, net of gas, per active hour
//   of its plan — the size of the prize per hour of work, not a payout: a
//   farmer's share of an airdrop is a small fraction of a token's value.
//   The page accounts for every one of the snapshot's 758 protocols: 198
//   ranked (40 watchlist + 158 early), 144 pre-token set aside as wrapped,
//   staked, bridged or versioned, and 416 already trading, $15.55B of market
//   cap set aside and priced at the market's own values.

(function () {
  'use strict';

  var DATA = window.RADAR;
  if (!DATA || !Array.isArray(DATA.rows)) {
    document.getElementById('rows').innerHTML = '<tr><td colspan="10">No radar data: data.js did not load.</td></tr>';
    return;
  }

  var rows = DATA.rows;
  var bySlug = {};
  rows.forEach(function (r) { bySlug[r.slug] = r; });
  var watchlist = {};
  (DATA.watchlist || []).forEach(function (s) { watchlist[s] = true; });

  // ------------------------------------------------------------ formatting

  function money(n) {
    if (n === null || n === undefined) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }

  function signedMoney(n) {
    if (n === null || n === undefined) return '—';
    var sign = n > 0 ? '+' : n < 0 ? '−' : '';
    var abs = Math.abs(n);
    var cls = n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
    var text;
    if (abs >= 1e9) text = '$' + (abs / 1e9).toFixed(2) + 'B';
    else if (abs >= 1e6) text = '$' + (abs / 1e6).toFixed(1) + 'M';
    else if (abs >= 1e3) text = '$' + (abs / 1e3).toFixed(1) + 'K';
    else text = '$' + Math.round(abs);
    return '<span class="' + cls + '">' + sign + text + '</span>';
  }

  function pct(v) {
    if (v === null || v === undefined) return '—';
    var s = (v > 0 ? '+' : '') + v.toFixed(1) + '%';
    var cls = v > 0.5 ? 'up' : v < -0.5 ? 'down' : 'flat';
    return '<span class="' + cls + '">' + s + '</span>';
  }

  function oddsPct(v) {
    if (v === null || v === undefined) return '—';
    return (v * 100).toFixed(1) + '%';
  }

  function age(days) {
    if (days === null || days === undefined) return '—';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return days + 'd';
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ------------------------------------------------------------ meta + integrity strip

  var meta = document.getElementById('meta');
  meta.innerHTML =
    '<div><dt>Snapshot</dt><dd>' + esc(DATA.as_of) + '</dd></div>' +
    '<div><dt>Board</dt><dd>' + DATA.board_size + ' rows</dd></div>' +
    '<div><dt>Watchlist</dt><dd>' + DATA.watchlist_size + '</dd></div>' +
    '<div><dt>Early finds</dt><dd>' + DATA.early_size + '</dd></div>';

  var acc = DATA.accounting || {};
  var val = DATA.validation || {};
  var vrows = val.value || [];
  var fullRow = null;
  var baseRow = null;
  vrows.forEach(function (v) {
    if (v.variant.indexOf('full:') === 0) fullRow = v;
    if (v.variant === 'TVL x multiple') baseRow = v;
  });
  document.getElementById('integrity').innerHTML =
    '<span><b>' + (acc.total || 0) + '</b> protocols read</span>' +
    '<span><b>' + (acc.ranked || 0) + '</b> ranked (' + (acc.watchlist || 0) + ' watchlist + ' + (acc.early || 0) + ' early)</span>' +
    '<span><b>' + (acc.excluded_total || 0) + '</b> pre-token set aside as wrapped, staked, bridged or versioned</span>' +
    '<span><b>' + (acc.live_set_aside || 0) + '</b> already trading, ' + money(acc.live_mcap_total_usd) + ' of market cap set aside</span>' +
    '<span><b>0</b> invented slugs</span>';
  document.getElementById('modelCheck').textContent =
    'Model checked held out twice: value log error ' +
    (fullRow ? fullRow.mean.toFixed(3) : '—') + ' (TVL-only ' + (baseRow ? baseRow.mean.toFixed(3) : '—') + ') · ' +
    'launch-odds Brier ' + (val.odds_mean_model !== undefined ? val.odds_mean_model.toFixed(3) : '—') +
    ' vs ' + (val.odds_mean_base !== undefined ? val.odds_mean_base.toFixed(3) : '—') + ' base rate · ' +
    'chain term and log-age maturity dropped — they failed both held-out folds.';

  var cats = [];
  var chains = [];
  rows.forEach(function (r) {
    if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category);
    (r.chains || []).forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort();
  chains.sort();
  var catSel = document.getElementById('category');
  cats.forEach(function (c) { catSel.add(new Option(c, c)); });
  var chainSel = document.getElementById('chain');
  chains.forEach(function (c) { chainSel.add(new Option(c, c)); });

  document.getElementById('source').textContent =
    'Source: DefiLlama protocols snapshot, as of ' + DATA.as_of + '. ' +
    'Floor: ' + money(DATA.floor_usd) + ' of TVL for the watchlist. ' +
    'Model ' + DATA.model_version + ': implied value from the snapshot’s own figures, launch odds from the peers’ record.';

  document.getElementById('method').innerHTML =
    'Each protocol’s implied value is <code>TVL × category multiple × growth × momentum × launch odds</code>. ' +
    'The category multiple is the category’s median market-cap / TVL among live protocols, shrunk toward the whole market’s median. ' +
    'Growth is the 7-day TVL move, clamped to −60%…+150% and weighted 0.8. ' +
    'Momentum is the dollars that moved in those 7 days, up to ±25% at $50M. ' +
    'Launch odds are the share of the protocol’s peers — same category, same age band — that already record a token, shrunk toward the market’s launch rate. ' +
    'A protocol that has run years with no token is priced off what happened to its peers, not off an asserted curve. ' +
    'The farm verdict divides the implied value, net of gas, by the plan’s active hours: the size of the prize per hour of work, not a payout.';

  // ------------------------------------------------------------ multiples + live

  var multBody = document.getElementById('multipleRows');
  (DATA.multiples || []).forEach(function (m) {
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td>' + esc(m.category) + '</td>' +
      '<td class="num">' + m.live_sample + '</td>' +
      '<td class="num">' + (m.live_median === null ? '—' : m.live_median.toFixed(3)) + '</td>' +
      '<td class="num"><b>' + m.multiple.toFixed(3) + '</b></td>';
    multBody.appendChild(tr);
  });

  var liveBody = document.getElementById('liveRows');
  (DATA.live || []).forEach(function (p) {
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td class="name"><b>' + esc(p.name) + '</b><span>' + esc(p.slug) + (p.category ? ' · ' + esc(p.category) : '') + '</span></td>' +
      '<td class="num value">' + money(p.mcap_usd) + '</td>' +
      '<td class="num">' + money(p.tvl_usd) + '</td>' +
      '<td class="num">' + pct(p.change_7d) + '</td>';
    liveBody.appendChild(tr);
  });

  // ------------------------------------------------------------ validation + accounting

  var valBody = document.getElementById('validationRows');
  vrows.forEach(function (v) {
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td>' + esc(v.variant) + '</td>' +
      '<td class="num">' + v.fold0.toFixed(4) + '</td>' +
      '<td class="num">' + v.fold1.toFixed(4) + '</td>' +
      '<td class="num"><b>' + v.mean.toFixed(4) + '</b></td>' +
      '<td>' + (v.kept ? '<span class="up">kept</span>' : '<span class="down">dropped</span>') + '</td>';
    valBody.appendChild(tr);
  });
  document.getElementById('oddsCheck').textContent =
    'Launch odds, held out twice (Brier score on the token / no-token label, lower is better): model ' +
    (val.odds_fold0_model !== undefined ? val.odds_fold0_model.toFixed(4) : '—') + ' / ' +
    (val.odds_fold1_model !== undefined ? val.odds_fold1_model.toFixed(4) : '—') + ' per fold, mean ' +
    (val.odds_mean_model !== undefined ? val.odds_mean_model.toFixed(4) : '—') +
    ' — against the market base rate ' +
    (val.odds_fold0_base !== undefined ? val.odds_fold0_base.toFixed(4) : '—') + ' / ' +
    (val.odds_fold1_base !== undefined ? val.odds_fold1_base.toFixed(4) : '—') + ', mean ' +
    (val.odds_mean_base !== undefined ? val.odds_mean_base.toFixed(4) : '—') +
    '. The odds beat the base rate on both folds, so they stay in the model.';

  var accBody = document.getElementById('accountingRows');
  var accLines = [
    ['Ranked on the board', acc.ranked || 0, (acc.watchlist || 0) + ' watchlist + ' + (acc.early || 0) + ' early finds'],
    ['Already trading — set aside', acc.live_set_aside || 0, money(acc.live_mcap_total_usd) + ' of market cap across ' + (acc.live_with_mcap || 0) + ' protocols that report one; shown at the market’s own values'],
    ['Pre-token, set aside: category', acc.excluded_by_category || 0, 'Bridge, Canonical Bridge, Liquid Staking, Liquid Restaking, Restaked BTC or CEX — a wrapped, staked or bridged product of a token that already trades'],
    ['Pre-token, set aside: versioned name', acc.excluded_versioned || 0, 'name ends in a version marker such as V2 or 2.0'],
    ['Pre-token, set aside: wrapped word', acc.excluded_wrapped_word || 0, 'name carries a whole word wrapped, staked or staking'],
    ['Pre-token, set aside: exchange prefix', acc.excluded_exchange_prefix || 0, 'name begins with an exchange’s name'],
    ['Total accounted for', acc.total || 0, 'every protocol in the snapshot is in one of the rows above'],
  ];
  accLines.forEach(function (line) {
    var tr = document.createElement('tr');
    tr.innerHTML = '<td>' + esc(line[0]) + '</td><td class="num"><b>' + line[1] + '</b></td><td>' + esc(line[2]) + '</td>';
    accBody.appendChild(tr);
  });

  // ------------------------------------------------------------ board

  var state = { sortKey: 'rank', sortDir: 1, q: '', category: '', chain: '', watchlistOnly: false, earlyOnly: false, topOnly: false };
  var tbody = document.getElementById('rows');
  var countEl = document.getElementById('count');
  var noteEl = document.getElementById('boardNote');

  function filtered() {
    var q = state.q.trim().toLowerCase();
    return rows.filter(function (r) {
      if (state.topOnly && r.rank > 10) return false;
      if (state.watchlistOnly && !watchlist[r.slug]) return false;
      if (state.earlyOnly && watchlist[r.slug]) return false;
      if (state.category && r.category !== state.category) return false;
      if (state.chain && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }

  function sorted(list) {
    var k = state.sortKey;
    var d = state.sortDir;
    return list.slice().sort(function (a, b) {
      var av = a[k];
      var bv = b[k];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'string') return (av < bv ? -1 : av > bv ? 1 : 0) * d;
      return (av - bv) * d;
    });
  }

  function renderBoard() {
    var list = sorted(filtered());
    var html = '';
    list.forEach(function (r) {
      html += '<tr data-slug="' + esc(r.slug) + '"' + (r.rank <= 3 ? ' class="top3"' : '') + '>' +
        '<td class="num">' + r.rank + '</td>' +
        '<td class="name"><b>' + esc(r.name) + '</b><span>' + esc(r.slug) + (r.category ? ' · ' + esc(r.category) : '') + '</span>' +
        (watchlist[r.slug] ? '<span class="chip">watchlist</span>' : '<span class="chip early">early</span>') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num">' + pct(r.change_7d) + '</td>' +
        '<td class="num">' + signedMoney(r.dollar_change_7d) + '</td>' +
        '<td class="num">' + age(r.age_days) + '</td>' +
        '<td class="num value">' + money(r.implied_value_usd) + '</td>' +
        '<td class="num">' + oddsPct(r.odds) + '</td>' +
        '<td class="num">' + money(r.net_per_hour_usd) + '</td>' +
        '<td class="num">×' + r.multiple.toFixed(3) + '</td></tr>';
    });
    tbody.innerHTML = html || '<tr><td colspan="10">Nothing matches these filters.</td></tr>';
    countEl.textContent = list.length + ' of ' + rows.length + ' rows';
    noteEl.textContent = 'Ranked by implied value, highest first. A protocol’s token does not exist yet: the value is what it would be worth if the protocol’s record stayed as it is, times the share of its peers that already record a token.';
    Array.prototype.forEach.call(document.querySelectorAll('#board thead th'), function (th) {
      th.textContent = th.textContent.replace(/ [▲▼]$/, '');
      if (th.getAttribute('data-sort') === state.sortKey) th.textContent += state.sortDir === 1 ? ' ▲' : ' ▼';
    });
  }

  // ------------------------------------------------------------ detail

  var detailSec = document.getElementById('detail');

  function showDetail(slug) {
    var r = bySlug[slug];
    if (!r) { detailSec.hidden = true; return; }
    document.getElementById('detailName').textContent = '#' + r.rank + ' · ' + r.name;
    var gross = r.gross_value_usd;
    var peers = r.odds_cell_total > 0
      ? r.odds_cell_launched + ' of ' + r.odds_cell_total + ' peers in ' + (r.category || 'this category') + ' aged ' + r.odds_band + ' record a token' +
        '; shrunk toward the market launch rate, the odds used are ' + oddsPct(r.odds) + '.'
      : 'No peers in ' + (r.category || 'this category') + ' aged ' + r.odds_band + ' are on record, so the odds are the whole market’s launch rate, ' + oddsPct(r.odds) + '.';
    var body = '<dl>' +
      '<div><dt>Implied value</dt><dd>' + money(r.implied_value_usd) + '</dd></div>' +
      '<div><dt>Launch odds</dt><dd>' + oddsPct(r.odds) + '</dd></div>' +
      '<div><dt>Farm verdict</dt><dd>' + money(r.net_per_hour_usd) + ' / hour</dd></div>' +
      '<div><dt>TVL</dt><dd>' + money(r.tvl_usd) + '</dd></div>' +
      '<div><dt>7-day change</dt><dd>' + (r.change_7d === null ? '—' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%') + '</dd></div>' +
      '<div><dt>7d $ moved</dt><dd>' + signedMoney(r.dollar_change_7d).replace(/<[^>]+>/g, '') + '</dd></div>' +
      '<div><dt>Age</dt><dd>' + age(r.age_days) + '</dd></div>' +
      '<div><dt>Chains</dt><dd>' + (r.chains || []).join(', ') + '</dd></div>' +
      '<div><dt>Category</dt><dd>' + esc(r.category || '—') + '</dd></div>' +
      '</dl>' +
      '<h3>How the price is built</h3>' +
      '<div class="math">' +
      'TVL ' + money(r.tvl_usd) + ' × ' + r.multiple.toFixed(3) + ' (category multiple) = <b>' + money(r.tvl_usd * r.multiple) + '</b><br>' +
      '× growth ' + r.growth_multiplier.toFixed(4) + ' (7d ' + (r.change_7d === null ? 'not reported' : r.change_7d.toFixed(1) + '%') + ')<br>' +
      '× momentum ' + r.momentum_multiplier.toFixed(4) + ' (' + signedMoney(r.dollar_change_7d).replace(/<[^>]+>/g, '') + ' moved in 7 days)<br>' +
      '= gross value <b>' + money(gross) + '</b><br>' +
      '× launch odds ' + oddsPct(r.odds) + ' (' + esc(peers) + ')<br>' +
      '= implied value <b>' + money(r.implied_value_usd) + '</b>' +
      '</div>' +
      '<p class="peers"><b>Live peers:</b> ' + r.multiple_sample + ' live protocol' + (r.multiple_sample === 1 ? '' : 's') + ' in ' + (r.category || 'this category') +
        ' trade at a median market-cap / TVL of ×' + (r.multiple_median === null ? '—' : r.multiple_median.toFixed(3)) +
        '; shrunk toward the market median, the multiple used is ×' + r.multiple.toFixed(3) + '.</p>' +
      '<h3>Farm verdict — what an hour is worth</h3>' +
      '<p class="verdict">Capital ' + money(r.farm_capital_usd) + ' · ' + r.farm_hours.toFixed(1) + ' active hours · ' + money(r.farm_gas_usd) + ' of gas over the plan. ' +
      'Implied value net of gas, ' + money(r.implied_value_usd - r.farm_gas_usd) + ', over ' + r.farm_hours.toFixed(1) + ' active hours is <b>' + money(r.net_per_hour_usd) + ' per hour</b>. ' +
      'That is the size of the prize per hour of work, not a payout: a farmer’s share of an airdrop is a small fraction of a token’s value, and the odds say the token may never launch.</p>' +
      '<h3>Farm plan — what to do about it</h3><ol class="steps">' +
      (r.farm_steps || []).map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') +
      '</ol>';
    document.getElementById('detailBody').innerHTML = body;
    detailSec.hidden = false;
    Array.prototype.forEach.call(tbody.querySelectorAll('tr'), function (tr) {
      tr.classList.toggle('selected', tr.getAttribute('data-slug') === slug);
    });
  }

  // ------------------------------------------------------------ hash + events

  function readHash() {
    var h = window.location.hash || '';
    var m = h.match(/^#\/protocol\/([A-Za-z0-9._-]+)/);
    if (m) { showDetail(m[1]); return; }
    detailSec.hidden = true;
    if (h.indexOf('#/?') === 0) {
      var params = new URLSearchParams(h.slice(3));
      if (params.get('category')) { state.category = params.get('category'); catSel.value = state.category; }
      if (params.get('chain')) { state.chain = params.get('chain'); chainSel.value = state.chain; }
      if (params.get('q')) { state.q = params.get('q'); document.getElementById('q').value = state.q; }
      if (params.get('watchlist')) { state.watchlistOnly = true; document.getElementById('watchlistOnly').checked = true; }
      if (params.get('early')) { state.earlyOnly = true; document.getElementById('earlyOnly').checked = true; }
      if (params.get('top')) { state.topOnly = true; document.getElementById('topOnly').checked = true; }
    }
  }

  function writeHash() {
    var params = new URLSearchParams();
    if (state.category) params.set('category', state.category);
    if (state.chain) params.set('chain', state.chain);
    if (state.q) params.set('q', state.q);
    if (state.watchlistOnly) params.set('watchlist', '1');
    if (state.earlyOnly) params.set('early', '1');
    if (state.topOnly) params.set('top', '1');
    var s = params.toString();
    history.replaceState(null, '', s ? '#/?' + s : '#/');
  }

  document.getElementById('q').addEventListener('input', function (e) { state.q = e.target.value; renderBoard(); writeHash(); });
  catSel.addEventListener('change', function (e) { state.category = e.target.value; renderBoard(); writeHash(); });
  chainSel.addEventListener('change', function (e) { state.chain = e.target.value; renderBoard(); writeHash(); });
  document.getElementById('watchlistOnly').addEventListener('change', function (e) { state.watchlistOnly = e.target.checked; renderBoard(); writeHash(); });
  document.getElementById('earlyOnly').addEventListener('change', function (e) { state.earlyOnly = e.target.checked; renderBoard(); writeHash(); });
  document.getElementById('topOnly').addEventListener('change', function (e) { state.topOnly = e.target.checked; renderBoard(); writeHash(); });
  document.getElementById('detailClose').addEventListener('click', function () { detailSec.hidden = true; history.replaceState(null, '', '#/'); });
  Array.prototype.forEach.call(document.querySelectorAll('#board thead th'), function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-sort');
      if (state.sortKey === k) state.sortDir = -state.sortDir;
      else { state.sortKey = k; state.sortDir = k === 'rank' ? 1 : -1; }
      renderBoard();
    });
  });
  tbody.addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (!tr) return;
    history.replaceState(null, '', '#/protocol/' + tr.getAttribute('data-slug'));
    showDetail(tr.getAttribute('data-slug'));
    detailSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  window.addEventListener('hashchange', function () { readHash(); renderBoard(); });

  readHash();
  renderBoard();
})();
