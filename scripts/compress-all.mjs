/**
 * Compress images, CSS, JS, and HTML for production deploy.
 * Run: npm run compress
 */
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import CleanCSS from 'clean-css';
import { minify as minifyJs } from 'terser';
import { minify as minifyHtml } from 'html-minifier-terser';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const IMAGES_DIR = path.join(ROOT, 'images');

const IMAGE_MAX_WIDTH = {
  png_icons: 320,
  sections: 1600,
  default: 1920,
};

const SKIP_IMAGE_NAMES = new Set([
  'favicon.ico',
]);

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function walkFiles(dir, extensions) {
  const results = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'scripts') continue;
      results.push(...(await walkFiles(full, extensions)));
    } else if (extensions.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

async function compressImage(filePath) {
  if (SKIP_IMAGE_NAMES.has(path.basename(filePath))) return null;

  const ext = path.extname(filePath).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) return null;

  const before = (await fs.stat(filePath)).size;
  if (before < 40 * 1024) return null;

  const rel = path.relative(IMAGES_DIR, filePath).replace(/\\/g, '/');
  const topFolder = rel.split('/')[0];
  const maxWidth = IMAGE_MAX_WIDTH[topFolder] ?? IMAGE_MAX_WIDTH.default;
  const tmpPath = `${filePath}.compress-tmp`;

  try {
    const meta = await sharp(filePath).metadata();
    let pipeline = sharp(filePath).rotate();

    if (meta.width && meta.width > maxWidth) {
      pipeline = pipeline.resize(maxWidth, null, {
        withoutEnlargement: true,
        fit: 'inside',
      });
    }

    if (ext === '.png') {
      const hasAlpha = meta.hasAlpha;
      if (hasAlpha) {
        await pipeline
          .png({ compressionLevel: 9, effort: 10, palette: false })
          .toFile(tmpPath);
      } else {
        await pipeline
          .png({ compressionLevel: 9, effort: 10, palette: true, quality: 80 })
          .toFile(tmpPath);
      }
    } else if (ext === '.webp') {
      await pipeline.webp({ quality: 82, effort: 6 }).toFile(tmpPath);
    } else {
      await pipeline.jpeg({ quality: 82, mozjpeg: true }).toFile(tmpPath);
    }

    const after = (await fs.stat(tmpPath)).size;
    if (after < before) {
      await fs.copyFile(tmpPath, filePath);
      await fs.unlink(tmpPath);
      return { file: rel, before, after, saved: before - after };
    }

    await fs.unlink(tmpPath);
    return null;
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch (_) {
      /* ignore */
    }
    console.warn(`  skip ${rel}: ${err.message}`);
    return null;
  }
}

async function minifyCssFiles() {
  const files = await walkFiles(path.join(ROOT, 'css'), ['.css']);
  const results = [];

  for (const file of files) {
    const before = (await fs.stat(file)).size;
    const source = await fs.readFile(file, 'utf8');
    const output = new CleanCSS({ level: 2 }).minify(source);
    if (output.errors.length) {
      console.warn(`  CSS errors in ${path.basename(file)}:`, output.errors);
      continue;
    }
    const minified = output.styles;
    if (minified.length < before) {
      await fs.writeFile(file, minified, 'utf8');
      results.push({
        file: path.relative(ROOT, file),
        before,
        after: minified.length,
        saved: before - minified.length,
      });
    }
  }

  return results;
}

async function minifyJsFiles() {
  const files = await walkFiles(path.join(ROOT, 'js'), ['.js']);
  const results = [];

  for (const file of files) {
    const before = (await fs.stat(file)).size;
    const source = await fs.readFile(file, 'utf8');
    const output = await minifyJs(source, {
      compress: true,
      mangle: false,
      format: { comments: false },
    });
    if (!output.code || output.code.length >= before) continue;
    await fs.writeFile(file, output.code, 'utf8');
    results.push({
      file: path.relative(ROOT, file),
      before,
      after: output.code.length,
      saved: before - output.code.length,
    });
  }

  return results;
}

async function minifyHtmlFiles() {
  const files = await walkFiles(ROOT, ['.html']);
  const results = [];

  for (const file of files) {
    if (file.includes(`${path.sep}node_modules${path.sep}`)) continue;
    const before = (await fs.stat(file)).size;
    const source = await fs.readFile(file, 'utf8');
    const minified = await minifyHtml(source, {
      collapseWhitespace: true,
      removeComments: true,
      removeRedundantAttributes: true,
      removeEmptyAttributes: true,
      minifyCSS: false,
      minifyJS: false,
      keepClosingSlash: true,
    });
    if (minified.length < before) {
      await fs.writeFile(file, minified, 'utf8');
      results.push({
        file: path.relative(ROOT, file),
        before,
        after: minified.length,
        saved: before - minified.length,
      });
    }
  }

  return results;
}

function printResults(label, items) {
  const saved = items.reduce((sum, item) => sum + item.saved, 0);
  console.log(`\n${label}: ${items.length} files, saved ${formatBytes(saved)}`);
  items
    .sort((a, b) => b.saved - a.saved)
    .slice(0, 10)
    .forEach((item) => {
      console.log(
        `  - ${item.file}: ${formatBytes(item.before)} → ${formatBytes(item.after)} (-${formatBytes(item.saved)})`
      );
    });
  if (items.length > 10) console.log(`  … and ${items.length - 10} more`);
  return saved;
}

async function main() {
  console.log('Compressing images…');
  const imageFiles = await walkFiles(IMAGES_DIR, ['.png', '.jpg', '.jpeg', '.webp']);
  const imageResults = [];
  for (const file of imageFiles) {
    const result = await compressImage(file);
    if (result) imageResults.push(result);
  }

  console.log('Minifying CSS…');
  const cssResults = await minifyCssFiles();

  console.log('Minifying JS…');
  const jsResults = await minifyJsFiles();

  console.log('Minifying HTML…');
  const htmlResults = await minifyHtmlFiles();

  const totalSaved =
    printResults('Images', imageResults) +
    printResults('CSS', cssResults) +
    printResults('JS', jsResults) +
    printResults('HTML', htmlResults);

  console.log(`\nTotal saved: ${formatBytes(totalSaved)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
