#!/usr/bin/env node
/**
 * scripts/generate-all-witb-pages.js
 *
 * Batch generator: builds /witb/players/{slug}/index.html for every player in the DB.
 * Calls generate-witb-player-page.js per player (sequential, includes Opus lede caching).
 *
 * Usage:
 *   node scripts/generate-all-witb-pages.js          # all 158 ranked players ordered by owgr_rank
 *   node scripts/generate-all-witb-pages.js --dry-run # list slugs, no generation
 *   node scripts/generate-all-witb-pages.js --from scottie-scheffler  # resume from slug
 *   node scripts/generate-all-witb-pages.js --save-current=/tmp/witb-current.json
 *       # record every player's current_bag_id and exit (run BEFORE the scrape)
 *   node scripts/generate-all-witb-pages.js --changed-from=/tmp/witb-current.json
 *       # rebuild only players whose current bag changed since that snapshot
 *
 * The weekly workflow uses the --save-current / --changed-from pair. Rebuilding
 * every page reads the whole bag/item set ~300 times: it ran into the 3h job
 * timeout on 13 and 20 Oct 2026 (cancelled, nothing committed) while draining
 * the Supabase disk-IO budget. Rank lines are patched separately by
 * refresh-witb-ranks.js, so a full rebuild is only needed for template changes,
 * and those should be spread over days, not run in one go.
 *
 * Lede cache: generate-witb-player-page.js caches per slug:bag_date.
 * Pages are only regenerated with a fresh Opus call when the player's current bag changes.
 *
 * Requires .env with SUPABASE_URL, SUPABASE_SERVICE_KEY, ANTHROPIC_API_KEY.
 */

'use strict';

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env'), override: true });

const { execFileSync } = require('child_process');
const path             = require('path');
const fs               = require('fs');
const { createClient } = require('@supabase/supabase-js');
const { pageEligible } = require('./witb-page-eligibility');
const { regenerateSitemap } = require('./generate-sitemap');

const GENERATOR = path.join(__dirname, 'generate-witb-player-page.js');
const ROOT      = path.resolve(__dirname, '..');

function log(msg)  { console.log(`[generate-all] ${msg}`); }
function warn(msg) { console.warn(`[generate-all] WARN: ${msg}`); }

async function main() {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error('Missing SUPABASE env vars');

  const args    = process.argv.slice(2);
  const dryRun  = args.includes('--dry-run');
  const fromIdx = args.indexOf('--from');
  const fromSlug = fromIdx >= 0 ? args[fromIdx + 1] : null;
  const argVal   = name => (args.find(a => a.startsWith(`--${name}=`)) || '').slice(name.length + 3) || null;
  const saveCurrent = argVal('save-current');
  const changedFrom = argVal('changed-from');

  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  // Load ALL players + their current bag date, then keep the ones that get a
  // page: ranked players plus unranked-but-eligible (recent bag or evergreen
  // allowlist). Single source of truth: witb-page-eligibility.js. Excluded
  // players (stale/fallen-off unranked, e.g. Grayson Murray, Scott Stallings)
  // are reported, including whether a stale HTML page is still live on disk.
  const { data: allPlayers, error } = await sb
    .from('witb_players')
    .select('slug, name, owgr_rank, current_bag_id')
    .order('owgr_rank', { ascending: true, nullsFirst: false });
  if (error) throw new Error(`Could not load witb_players: ${error.message}`);

  if (saveCurrent) {
    const snap = Object.fromEntries(allPlayers.map(p => [p.slug, p.current_bag_id || null]));
    fs.writeFileSync(saveCurrent, JSON.stringify(snap));
    log(`Saved current bag ids for ${allPlayers.length} players to ${saveCurrent}`);
    return;
  }

  const bagIds = [...new Set(allPlayers.map(p => p.current_bag_id).filter(Boolean))];
  const bagDateMap = new Map();
  for (let i = 0; i < bagIds.length; i += 500) {
    const { data: bd } = await sb.from('witb_bags').select('id, bag_date').in('id', bagIds.slice(i, i + 500));
    (bd || []).forEach(b => bagDateMap.set(b.id, b.bag_date));
  }
  const eligible = p => pageEligible(p.owgr_rank, p.slug, bagDateMap.get(p.current_bag_id));
  const players  = allPlayers.filter(eligible);
  const excluded = allPlayers.filter(p => !eligible(p));

  if (excluded.length) {
    warn(`Skipping ${excluded.length} ineligible player(s) (unranked, not recent, not allowlisted):`);
    for (const p of excluded) {
      const hasPage = fs.existsSync(path.join(__dirname, '..', 'witb', 'players', p.slug, 'index.html'));
      warn(`  SKIP ${p.slug.padEnd(24)} (${p.name})${hasPage ? '  [STALE PAGE LIVE: witb/players/' + p.slug + '/ — delete it]' : '  (no page on disk)'}`);
    }
  } else {
    log('No ineligible players to skip.');
  }

  let slugs = players.map(p => p.slug);

  // --changed-from: only players whose current bag changed (or who are new)
  // since the snapshot. A missing snapshot is an error, never a silent full run.
  if (changedFrom) {
    if (!fs.existsSync(changedFrom)) throw new Error(`--changed-from file not found: ${changedFrom}`);
    const before = JSON.parse(fs.readFileSync(changedFrom, 'utf8'));
    const nowBag = new Map(players.map(p => [p.slug, p.current_bag_id || null]));
    const changed = slugs.filter(s => !(s in before) || before[s] !== nowBag.get(s));
    // Also any page that is missing, or whose baked bag date is behind the
    // database. On 8 Dec 2026 the crawl stored 14 new bags and then failed to
    // publish; the next run compared against its own snapshot, saw no change,
    // and left those pages on the old bag. The page itself is the only record
    // of what was really published, so compare with that too.
    const dateOf = new Map(players.map(p => [p.slug, bagDateMap.get(p.current_bag_id)]));
    const behind = slugs.filter(s => {
      const want = dateOf.get(s);
      if (!want || changed.includes(s)) return false;
      const file = path.join(__dirname, '..', 'witb', 'players', s, 'index.html');
      if (!fs.existsSync(file)) return true;
      const m = fs.readFileSync(file, 'utf8').match(/"dateModified":\s*"(\d{4}-\d{2}-\d{2})/);
      return !m || m[1] < want;
    });
    slugs = slugs.filter(s => changed.includes(s) || behind.includes(s));
    log(`${changed.length} player(s) with a new or changed current bag since the snapshot`);
    if (behind.length) log(`${behind.length} more whose published page is behind the database: ${behind.join(', ')}`);
    if (!slugs.length) { log('Nothing to rebuild.'); return; }
  }

  // --from: resume from a specific slug
  if (fromSlug) {
    const idx = slugs.indexOf(fromSlug);
    if (idx < 0) { warn(`--from slug "${fromSlug}" not found, starting from beginning`); }
    else { slugs = slugs.slice(idx); log(`Resuming from ${fromSlug} (${slugs.length} remaining)`); }
  }

  log(`Batch generating ${slugs.length} player pages${dryRun ? ' (DRY RUN)' : ''}...`);

  if (dryRun) {
    slugs.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
    return;
  }

  const results    = [];
  const errors     = [];
  const noindexed  = [];
  let opusCalls    = 0;

  const start = Date.now();

  for (let i = 0; i < slugs.length; i++) {
    const slug = slugs[i];
    const num  = `[${i + 1}/${slugs.length}]`;
    process.stdout.write(`${num} ${slug} ... `);

    try {
      // --skip-sitemap: regenerating the sitemap 208 times would be 208 full
      // DB reads for one file. It is rebuilt once after the loop instead.
      const out = execFileSync('node', [GENERATOR, slug, '--skip-sitemap'], {
        cwd:      ROOT,
        encoding: 'utf8',
        timeout:  120000, // 2-minute timeout per page
        stdio:    ['ignore', 'pipe', 'pipe'],
      });

      const stderr = ''; // execFileSync merges stderr into throw on error
      const combined = out;

      const isNoindex = /noindex.*word count|noindex.*missing/i.test(combined) ||
                        combined.includes('Page has noindex');
      const hadOpus   = combined.includes('Generating lede') ||
                        combined.includes('Opus tokens');

      if (hadOpus) opusCalls++;
      if (isNoindex) noindexed.push(slug);

      results.push({ slug, ok: true, noindex: isNoindex });
      console.log(isNoindex ? 'NOINDEX' : (hadOpus ? 'OK (Opus)' : 'OK (cached)'));

    } catch (err) {
      const msg = (err.stderr || err.message || '').slice(0, 200);
      warn(`FAILED: ${slug}: ${msg}`);
      errors.push({ slug, msg });
      results.push({ slug, ok: false, noindex: false });
      console.log('FAILED');
    }
  }

  const elapsed = Math.round((Date.now() - start) / 1000);

  // ── Report ─────────────────────────────────────────────────────────────────

  console.log('\n' + '='.repeat(70));
  console.log('GENERATE-ALL COMPLETE');
  console.log('='.repeat(70));
  console.log(`  Total players:      ${slugs.length}`);
  console.log(`  Pages built OK:     ${results.filter(r => r.ok && !r.noindex).length}`);
  console.log(`  Pages noindexed:    ${noindexed.length}`);
  console.log(`  Opus calls made:    ${opusCalls}`);
  console.log(`  Errors:             ${errors.length}`);
  console.log(`  Elapsed:            ${elapsed}s`);

  if (noindexed.length > 0) {
    console.log('\nNoindexed (thin) pages:');
    noindexed.forEach(s => console.log(`  ${s}`));
  }

  if (errors.length > 0) {
    console.log('\nFailed pages:');
    errors.forEach(e => console.log(`  ${e.slug}: ${e.msg}`));
  }

  // Build-time mapping report: brands with live pages but null dormied_brand_slug
  console.log('\n--- Brand mapping report ---');
  const { data: unmappedBrands } = await sb
    .from('witb_brands')
    .select('slug, name')
    .is('dormied_brand_slug', null);
  const brandsDir = path.join(ROOT, 'brands');
  const { readdirSync } = require('fs');
  const liveBrandSlugs = new Set(readdirSync(brandsDir).filter(d => {
    try { require('fs').statSync(path.join(brandsDir, d, 'index.html')); return true; } catch { return false; }
  }));
  const unlinkedBrands = (unmappedBrands || []).filter(b => liveBrandSlugs.has(b.slug));
  if (unlinkedBrands.length === 0) {
    console.log('  Equipment brands: all brands with live pages are wired up. ✓');
  } else {
    console.log(`  Equipment brands with live pages but null mapping (${unlinkedBrands.length}):`);
    unlinkedBrands.forEach(b => console.log(`    witb_brands.slug="${b.slug}" name="${b.name}"`));
  }

  // Shaft brand mapping report
  const { data: unmappedShafts } = await sb
    .from('witb_shafts')
    .select('brand_name')
    .is('dormied_brand_slug', null);
  const distinctUnmapped = [...new Set((unmappedShafts || []).map(s => s.brand_name).filter(Boolean))];
  const KNOWN_SHAFT_BRAND_MAP = {
    'True': 'true-temper', 'Fujikura': 'fujikura', 'Mitsubishi': 'mitsubishi-golf',
    'Nippon': 'nippon-shaft', 'Aldila': 'aldila', 'Graphite': 'graphite-design',
    'UST': 'ust-mamiya', 'KBS': 'kbs-golf', 'PING': 'ping', 'Accra': 'accra',
    'LA': 'la-golf', 'Aerotech': 'aerotech', 'TPT': 'tpt-golf',
    'Odyssey': 'odyssey-golf', 'Aretera': 'aretera',
  };
  const shaftsWithPage = distinctUnmapped.filter(bn => {
    const slug = KNOWN_SHAFT_BRAND_MAP[bn];
    if (!slug) return false;
    try { require('fs').statSync(path.join(brandsDir, slug, 'index.html')); return true; } catch { return false; }
  });
  if (shaftsWithPage.length === 0 && distinctUnmapped.length > 0) {
    const unknown = distinctUnmapped.filter(bn => !KNOWN_SHAFT_BRAND_MAP[bn]);
    if (unknown.length > 0) {
      console.log(`  Shaft brands with null slug (no live page): ${unknown.join(', ')}`);
    } else {
      console.log('  Shaft brands: all mapped. ✓');
    }
  } else if (shaftsWithPage.length > 0) {
    console.log(`  Shaft brands with live page but null mapping: ${shaftsWithPage.join(', ')}`);
  } else {
    console.log('  Shaft brands: all mapped. ✓');
  }

  console.log('='.repeat(70) + '\n');

  // One rebuild for the whole run, from the database, so every lastmod is the
  // player's bag_date. The per-page generator no longer touches sitemap.xml.
  console.log('[generate-all] Regenerating sitemap...');
  await regenerateSitemap();

  if (errors.length > 0) process.exitCode = 1;
}

// Only run when invoked directly. Without this, `require()`-ing this file for
// inspection or testing executes it against production.
if (require.main === module) {
  main().catch(err => {
    console.error('[generate-all] Fatal:', err.message);
    process.exit(1);
  });
}