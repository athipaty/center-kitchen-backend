/**
 * optimizeRecipeImages.js — shrink existing recipe/ingredient photos for faster loading
 *
 * Covers: Recipe.image, Recipe.ingredients[].image, Ingredient.image.
 *
 * For each distinct hosted image URL (local "/images/..." paths are skipped):
 *   1. download it
 *   2. skip it if it's already small (< SKIP_UNDER_KB)
 *   3. resize to max 1200px and convert to WebP (same settings as the upload route)
 *   4. upload the smaller copy to B2 under recipe-images/optimized/
 *   5. point every document that used the old URL at the new one
 *
 * Old files are NOT deleted, so nothing is lost: to roll back, the old URLs are
 * recorded in the state file (old -> new).
 *
 * Usage:
 *   node scripts/optimizeRecipeImages.js --dry-run   # report sizes and savings, change nothing
 *   node scripts/optimizeRecipeImages.js             # live run
 *
 * Resumable: .optimize-recipe-images-state.json maps each done old URL to its new
 * URL, so re-running skips work already done (and still re-applies DB updates).
 */

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const sharp = require('sharp');
const mongoose = require('mongoose');
const { uploadToB2 } = require('../utils/b2Utils');
const Recipe = require('../models/recipe/Recipe');
const Ingredient = require('../models/recipe/Ingredient');

const DRY_RUN = process.argv.includes('--dry-run');
const STATE_FILE = path.join(__dirname, '.optimize-recipe-images-state.json');
const SKIP_UNDER_KB = 250;

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

const kb = (n) => `${Math.round(n / 1024)} KB`;
const isHosted = (url) => typeof url === 'string' && /^https?:\/\//.test(url);

async function optimize(buffer) {
  return sharp(buffer)
    .rotate()
    .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();
}

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected. ${DRY_RUN ? 'DRY RUN — nothing will be changed.' : 'LIVE RUN.'}\n`);

  const [recipes, ingredients] = await Promise.all([
    Recipe.find({}, { name: 1, image: 1, 'ingredients.image': 1 }).lean(),
    Ingredient.find({}, { name: 1, image: 1 }).lean(),
  ]);

  const urls = new Set();
  for (const r of recipes) {
    if (isHosted(r.image)) urls.add(r.image);
    for (const ing of r.ingredients || []) if (isHosted(ing.image)) urls.add(ing.image);
  }
  for (const i of ingredients) if (isHosted(i.image)) urls.add(i.image);
  console.log(`Found ${urls.size} distinct hosted images.\n`);

  const state = loadState();
  let before = 0, after = 0, converted = 0, skipped = 0, failed = 0;

  for (const url of urls) {
    if (state[url]) { skipped++; continue; }
    try {
      const { data } = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
      const original = Buffer.from(data);

      if (original.length < SKIP_UNDER_KB * 1024) {
        console.log(`  small already (${kb(original.length)}): ${url}`);
        skipped++;
        continue;
      }

      const small = await optimize(original);
      if (small.length >= original.length) {
        console.log(`  no gain, keeping: ${url}`);
        skipped++;
        continue;
      }

      before += original.length;
      after += small.length;
      converted++;
      console.log(`  ${kb(original.length)} -> ${kb(small.length)}  ${url}`);

      if (!DRY_RUN) {
        const name = decodeURIComponent(url.split('/').pop().split('?')[0])
          .replace(/\.[^.]+$/, '')
          .replace(/[^\w-]+/g, '-') || 'image';
        const newUrl = await uploadToB2(small, `recipe-images/optimized/${Date.now()}-${name}.webp`, 'image/webp');
        state[url] = newUrl;
        saveState(state);
      }
    } catch (e) {
      failed++;
      console.error(`  FAILED: ${url} — ${e.message}`);
    }
  }

  // Point every document at the new URLs (also re-applies mappings from earlier runs).
  let docsUpdated = 0;
  if (!DRY_RUN) {
    for (const [oldUrl, newUrl] of Object.entries(state)) {
      const a = await Recipe.updateMany({ image: oldUrl }, { $set: { image: newUrl } });
      const b = await Recipe.updateMany(
        { 'ingredients.image': oldUrl },
        { $set: { 'ingredients.$[ing].image': newUrl } },
        { arrayFilters: [{ 'ing.image': oldUrl }] }
      );
      const c = await Ingredient.updateMany({ image: oldUrl }, { $set: { image: newUrl } });
      docsUpdated += a.modifiedCount + b.modifiedCount + c.modifiedCount;
    }
  }

  console.log('\n──── Summary ────');
  console.log(`Converted:  ${converted}`);
  console.log(`Skipped:    ${skipped} (already small, no gain, or done in an earlier run)`);
  console.log(`Failed:     ${failed}`);
  if (converted) {
    console.log(`Size:       ${kb(before)} -> ${kb(after)} (${Math.round((1 - after / before) * 100)}% smaller)`);
  }
  if (!DRY_RUN) console.log(`Documents updated: ${docsUpdated}`);

  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
