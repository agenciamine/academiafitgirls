// Reduz as fotos que mudaram entre dois commits (usado pela automação otimizar-fotos.yml).
// Mantém nome e formato do arquivo (o site continua apontando para o mesmo caminho).
// Só mexe se a foto tiver mais de 500 KB ou mais de 2000 px, e só grava se ficar menor.
const sharp = require('sharp');
const fs = require('fs');
const { execFileSync } = require('child_process');

const [before, after] = process.argv.slice(2);
const MAX_PX = 2000, MAX_KB = 500;
const zero = !before || /^0+$/.test(before);

const changed = execFileSync('git', zero
  ? ['show', '--name-only', '--diff-filter=AM', '--format=', after]
  : ['diff', '--name-only', '--diff-filter=AM', before, after], { encoding: 'utf8' })
  .split('\n').map(s => s.trim())
  .filter(f => f.startsWith('assets/') && /\.(jpe?g|png|webp)$/i.test(f) && fs.existsSync(f));

(async () => {
  for (const f of changed) {
    const buf = fs.readFileSync(f);
    const img = sharp(buf, { failOn: 'none' }).rotate();
    const meta = await img.metadata();
    const big = Math.max(meta.width || 0, meta.height || 0) > MAX_PX;
    if (!big && buf.length <= MAX_KB * 1024) { console.log('ok, já leve:', f); continue; }
    let out = img.resize({ width: MAX_PX, height: MAX_PX, fit: 'inside', withoutEnlargement: true });
    const ext = f.split('.').pop().toLowerCase();
    if (ext === 'png') out = out.png({ compressionLevel: 9 });
    else if (ext === 'webp') out = out.webp({ quality: 80 });
    else out = out.jpeg({ quality: 80, mozjpeg: true });
    const res = await out.toBuffer();
    if (res.length < buf.length) {
      fs.writeFileSync(f, res);
      console.log(`reduzida: ${f}  ${(buf.length / 1024).toFixed(0)} KB → ${(res.length / 1024).toFixed(0)} KB`);
    } else console.log('mantida (não ficou menor):', f);
  }
})().catch(e => { console.error(e); process.exit(1); });
