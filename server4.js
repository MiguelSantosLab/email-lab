const express = require('express');
const sharp = require('sharp');
const { GifWriter } = require('omggif');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 3000;

// ==========================================
// WORD GENERATOR & DICTIONARY LOGIC
// ==========================================

const dictionaryFiles = {
  names:      { file: 'names.json',      fallback: ['sample', 'alpha', 'beta'] },
  verbs:      { file: 'verbs.json',      fallback: ['renders', 'builds', 'scales'] },
  adverbs:    { file: 'adverbs.json',    fallback: ['quickly', 'smoothly', 'natively'] },
  adjectives: { file: 'adjectives.json', fallback: ['modular', 'custom', 'flexible'] }
};

const dictCache = {};

/**
 * Returns the word list for a category (./data/<category>.json).
 * The file is re-read automatically whenever its modified time changes,
 * so editing the JSON does not require a server restart.
 * Falls back to a small default list if the file is missing or malformed.
 */
function getDictionary(category) {
  const entry = dictionaryFiles[category] || dictionaryFiles.names;
  const filePath = path.join(__dirname, 'data', entry.file);
  try {
    const mtime = fs.statSync(filePath).mtimeMs;
    if (!dictCache[filePath] || dictCache[filePath].mtime !== mtime) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      dictCache[filePath] = {
        mtime,
        words: Array.isArray(parsed) && parsed.length > 0 ? parsed : entry.fallback
      };
    }
    return dictCache[filePath].words;
  } catch (err) {
    return entry.fallback;
  }
}

/** Only accepts known category names (blocks things like "constructor"). */
function resolveCategory(value) {
  return Object.prototype.hasOwnProperty.call(dictionaryFiles, value) ? value : 'names';
}

/**
 * Returns 'sample' 50% of the time, or a random word from the requested dictionary category.
 */
function getWord(category = 'names') {
  if (Math.random() < 0.5) {
    return 'sample';
  }
  const wordList = getDictionary(category);
  return wordList[Math.floor(Math.random() * wordList.length)];
}

/** Small deterministic string hash (FNV-1a). */
function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministic word picker: the same category + id (+ time window) always
 * returns the same word, so an <img> and a CSS background using the same
 * URL always show the same word.
 *
 * @param {string}  category
 * @param {string}  id
 * @param {number}  everySecs      0 = never rotates, N = new word every N seconds
 * @param {boolean} alwaysFromJson true = never return the "sample" placeholder
 */
function pickWordById(category, id, everySecs, alwaysFromJson) {
  const list = getDictionary(category);
  const bucket = everySecs > 0 ? Math.floor(Date.now() / (everySecs * 1000)) : 0;
  const h = hashString(category + ':' + id + ':' + bucket);
  if (!alwaysFromJson && h % 2 === 0) return 'sample';
  return list[(h >>> 1) % list.length];
}

/**
 * Escapes special characters for safe SVG / Pango markup insertion
 */
function escapeXml(unsafe) {
  return String(unsafe).replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case "'": return '&apos;';
      case '"': return '&quot;';
      default: return c;
    }
  });
}

// Disable caching headers for dynamic routes
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

// 1. Serve static files (like index4.html, CSS, JS) from current folder
app.use(express.static(__dirname));

// 2. Serve index4.html at '/' and replace every __SEED__ with a fresh random
//    value on each page load. Use it in word-tag ids, e.g. id=2-__SEED__, so the
//    <img> and the CSS background share a word that changes on every refresh.
app.get('/', (req, res) => {
  fs.readFile(path.join(__dirname, 'index4.html'), 'utf8', (err, html) => {
    if (err) {
      console.error('Error loading index4.html:', err);
      return res.status(500).send('Error loading page');
    }
    const seed = Math.random().toString(36).slice(2, 8);
    res.type('html').send(html.split('__SEED__').join(seed));
  });
});

/**
 * Shared SVG 4x4 dither pattern matrix (IDs 0 to 6).
 */
function getDitherPatternSVG(densityIndex) {
  const matrix = [
    '<rect x="0" y="0" width="1" height="1" fill="#000000" /><rect x="2" y="2" width="1" height="1" fill="#000000" />',
    '<rect x="0" y="0" width="2" height="1" fill="#000000" /><rect x="2" y="2" width="2" height="1" fill="#000000" />',
    '<rect x="0" y="0" width="2" height="2" fill="#000000" /><rect x="2" y="3" width="2" height="1" fill="#000000" />',
    '<rect x="0" y="0" width="2" height="2" fill="#000000" /><rect x="2" y="2" width="2" height="2" fill="#000000" />'
  ];

  const patternContent = matrix[Math.min(Math.max(densityIndex, 0), 3)];

  return '<pattern id="ditherTile" width="4" height="4" patternUnits="userSpaceOnUse">' +
    '<rect width="4" height="4" fill="#ffffff" />' +
    patternContent +
    '</pattern>';
}

/**
 * Fisher-Yates shuffle helper
 */
function shuffleArray(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ==========================================
// WORD TAG HELPERS
// ==========================================

/** Renders text with Pango (via sharp) as raw RGBA pixels on a transparent canvas. */
async function renderRaw(str, fontPx, color) {
  return sharp({
    text: {
      text: '<span foreground="' + escapeXml(color) + '">' + escapeXml(str) + '</span>',
      font: 'Arial ' + fontPx,
      dpi: 72, // 1pt = 1px at 72 dpi
      rgba: true
    }
  }).raw().toBuffer({ resolveWithObject: true });
}

/** Finds the bounding box of the visible (non-transparent) pixels. */
function inkBounds(data, info) {
  const { width: W, height: H, channels: C } = info;
  let minX = W, maxX = -1, minY = H, maxY = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[(y * W + x) * C + (C - 1)] > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, maxX, minY, maxY };
}

// ==========================================
// DYNAMIC WORD TAG ENDPOINT (PNG)
//
// Query params:
//   type      names | verbs | adverbs | adjectives   (default names)
//   text      fixed word (overrides everything else)
//   id        same type + id (+ every) always gives the same word
//   every     with id: rotate the word every N seconds (default 0 = never)
//   sample    0 = always pick from the JSON (never the "sample" placeholder)
//   capHeight height of the capital letters in px (default 12)
//   case      "upper" to force CAPS (default: word exactly as written)
//   captop    1 = keep the top at the cap line even if the word has no tall letters
//   bg, color colours, e.g. %23000000
//
// The image is skintight: left/right edges touch the letters, the tallest
// letter touches the top and the lowest descender touches the bottom.
// ==========================================
app.get('/word-tag.png', async (req, res) => {
  try {
    const category = resolveCategory(req.query.type);
    const list = getDictionary(category);
    const fromJsonOnly = req.query.sample === '0';
    const hasId = req.query.id !== undefined;

    let raw;
    if (req.query.text) {
      raw = req.query.text;
    } else if (hasId) {
      raw = pickWordById(
        category,
        String(req.query.id),
        parseInt(req.query.every, 10) || 0,
        fromJsonOnly
      );
    } else if (fromJsonOnly) {
      raw = list[Math.floor(Math.random() * list.length)];
    } else {
      raw = getWord(category);
    }

    const clean = String(raw).trim().slice(0, 60);
    const text = req.query.case === 'upper' ? clean.toUpperCase() : clean;

    const capHeight = Math.min(Math.max(parseInt(req.query.capHeight, 10) || 12, 4), 120); // X
    const bgColor   = req.query.bg || '#000000';
    const textColor = req.query.color || '#ffffff';

    // Render large for precise edges, then scale down. Keep the big render reasonable.
    const baseFontPx = Math.round(capHeight / 0.716); // Arial/Liberation cap height ≈ 0.716 em
    const SCALE = Math.min(8, Math.max(1, Math.floor(320 / baseFontPx)));
    const fontPx = baseFontPx * SCALE;

    const word = await renderRaw(text, fontPx, textColor);
    const ref  = await renderRaw('H', fontPx, textColor); // measures the cap height

    const wb = inkBounds(word.data, word.info);
    const hb = inkBounds(ref.data, ref.info);
    if (wb.maxX < 0 || hb.maxX < 0) {
      throw new Error('No ink found for "' + text + '"');
    }

    // Crop to the word's real ink on all 4 sides
    const top = req.query.captop === '1' ? Math.min(wb.minY, hb.minY) : wb.minY;
    const cropW = wb.maxX - wb.minX + 1;
    const cropH = wb.maxY - top + 1;

    // One scale for every word: capitals are always exactly capHeight px tall
    const capPxBig = hb.maxY - hb.minY + 1;
    const factor = capHeight / capPxBig;
    const outW = Math.max(1, Math.round(cropW * factor));
    const outH = Math.max(1, Math.round(cropH * factor));

    const png = await sharp(word.data, {
      raw: { width: word.info.width, height: word.info.height, channels: word.info.channels }
    })
      .extract({ left: wb.minX, top, width: cropW, height: cropH })
      .resize(outW, outH, { fit: 'fill' })
      .flatten({ background: bgColor })
      .png({ compressionLevel: 9 })
      .toBuffer();

    res.setHeader('X-Word', encodeURIComponent(text));
    res.setHeader('X-Size', outW + 'x' + outH);
    res.setHeader('Content-Type', 'image/png');
    return res.send(png);
  } catch (err) {
    console.error('Error generating word tag:', err);
    res.status(500).send('Error generating word tag');
  }
});

// ==========================================
// 1. STATIC BACKGROUND TILE (PNG)
// ==========================================
app.get('/dither-bg.png', async (req, res) => {
  try {
    const width = 32;
    const height = 32;
    const level0Index = 0;

    const svgString = '<svg width="' + width + '" height="' + height + '" xmlns="http://www.w3.org/2000/svg"><defs>' +
      getDitherPatternSVG(level0Index) +
      '</defs><rect width="100%" height="100%" fill="url(#ditherTile)"/></svg>';

    const pngBuffer = await sharp(Buffer.from(svgString))
      .png({ compressionLevel: 9 })
      .toBuffer();

    res.setHeader('Content-Type', 'image/png');
    return res.send(pngBuffer);
  } catch (err) {
    console.error('Error generating background tile:', err);
    res.status(500).send('Error generating dither background');
  }
});

// ==========================================
// 2. ORIGINAL STATIC RECTANGLES (PNG)
// ==========================================
app.get('/dither-texture.png', async (req, res) => {
  try {
    const rawId = req.query.id;

    if (rawId === 'circle') {
      const size = 32;
      const radius = 12;

      const circleSvg = '<svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '" xmlns="http://www.w3.org/2000/svg">' +
        '<circle cx="' + (size / 2) + '" cy="' + (size / 2) + '" r="' + radius + '" fill="#000000" />' +
        '</svg>';

      const pngBuffer = await sharp(Buffer.from(circleSvg))
        .png({ compressionLevel: 9 })
        .toBuffer();

      res.setHeader('Content-Type', 'image/png');
      return res.send(pngBuffer);
    }

    const rectId = parseInt(rawId) || 0;
    const timeStep = Math.floor(Date.now() / 1000);

    const densityHash = Math.abs(Math.sin(timeStep * 12.9898 + rectId * 78.233));
    const densityIndex = Math.floor(densityHash * 3);

    const minWidth = 16;
    const maxWidth = 200;
    const widthHash = Math.abs(Math.sin(timeStep * 43758.5453 + rectId * 1.8));
    const width = Math.floor(minWidth + (widthHash * (maxWidth - minWidth)));
    const height = 32;

    if (width === 0) {
      const emptyBuffer = await sharp({
        create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
      }).png().toBuffer();

      res.setHeader('Content-Type', 'image/png');
      return res.send(emptyBuffer);
    }

    const svgString = '<svg width="' + width + '" height="' + height + '" xmlns="http://www.w3.org/2000/svg"><defs>' +
      getDitherPatternSVG(densityIndex) +
      '</defs><rect width="100%" height="100%" fill="url(#ditherTile)" rx="2"/></svg>';

    const pngBuffer = await sharp(Buffer.from(svgString))
      .png({ compressionLevel: 9 })
      .toBuffer();

    res.setHeader('Content-Type', 'image/png');
    res.send(pngBuffer);
  } catch (err) {
    console.error('Error generating static texture:', err);
    res.status(500).send('Error generating dither texture');
  }
});

// ==========================================
// 3. ANIMATED DITHER RECTANGLES (GIF)
// ==========================================
app.get('/dither-anim.gif', async (req, res) => {
  try {
    const width = parseInt(req.query.width) || 64;
    const height = 32;
    const frameDelayMs = parseInt(req.query.delay) || 1000;
    const delayCentisecs = Math.round(frameDelayMs / 10);

    const baseIDs = [0, 1, 2, 3];
    const randomIDSequence = shuffleArray(baseIDs);

    const palette = [0xFFFFFF, 0x000000];

    const gifBuffer = Buffer.alloc(width * height * randomIDSequence.length + 1024);
    const writer = new GifWriter(gifBuffer, width, height, { loop: 0, palette });

    for (const densityIndex of randomIDSequence) {
      const svgString = '<svg width="' + width + '" height="' + height + '" xmlns="http://www.w3.org/2000/svg"><defs>' +
        getDitherPatternSVG(densityIndex) +
        '</defs><rect width="100%" height="100%" fill="url(#ditherTile)" rx="2"/></svg>';

      const rawPixels = await sharp(Buffer.from(svgString))
        .grayscale()
        .raw()
        .toBuffer();

      const indexedPixels = new Uint8Array(width * height);
      for (let i = 0; i < rawPixels.length; i++) {
        indexedPixels[i] = rawPixels[i] < 128 ? 1 : 0;
      }

      writer.addFrame(0, 0, width, height, indexedPixels, {
        delay: delayCentisecs,
        palette
      });
    }

    const finalBuffer = gifBuffer.subarray(0, writer.end());

    res.setHeader('Content-Type', 'image/gif');
    res.send(finalBuffer);
  } catch (err) {
    console.error('Error generating animated GIF:', err);
    res.status(500).send('Error generating dither animation');
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});