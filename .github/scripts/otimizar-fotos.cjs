// Otimiza o que o painel enviou (usado pela automação otimizar-fotos.yml).
//  • Fotos: reduz para no máx. 2000 px quando passam de 500 KB ou 2000 px (mesmo nome e formato).
//  • Vídeos: converte para MP4 leve (lado menor 720 px, H.264, som AAC, início rápido).
//    Se o arquivo não era .mp4 (ex.: .mov do iPhone), troca a extensão e corrige o caminho nos dados.
//  • Depoimentos: preenche capa (quadro do próprio vídeo) e duração quando ficaram vazias.
const sharp = require('sharp');
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');

const [before, after] = process.argv.slice(2);
const MAX_PX = 2000, MAX_KB = 500;
const VIDEO_OK_MB = 12;            // abaixo disso, em H.264 e até 720p, o vídeo fica como está
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const zero = !before || /^0+$/.test(before);

const changed = run('git', zero
  ? ['show', '--name-only', '--diff-filter=AM', '--format=', after]
  : ['diff', '--name-only', '--diff-filter=AM', before, after])
  .split('\n').map(s => s.trim()).filter(f => f.startsWith('assets/') && fs.existsSync(f));

const kb = n => (n / 1024).toFixed(0) + ' KB', mb = n => (n / 1048576).toFixed(1) + ' MB';

async function fotos() {
  for (const f of changed.filter(f => /\.(jpe?g|png|webp)$/i.test(f))) {
    const buf = fs.readFileSync(f);
    const img = sharp(buf, { failOn: 'none' }).rotate();
    const meta = await img.metadata();
    if (Math.max(meta.width || 0, meta.height || 0) <= MAX_PX && buf.length <= MAX_KB * 1024) { console.log('foto ok:', f); continue; }
    let out = img.resize({ width: MAX_PX, height: MAX_PX, fit: 'inside', withoutEnlargement: true });
    const ext = f.split('.').pop().toLowerCase();
    out = ext === 'png' ? out.png({ compressionLevel: 9 }) : ext === 'webp' ? out.webp({ quality: 80 }) : out.jpeg({ quality: 80, mozjpeg: true });
    const res = await out.toBuffer();
    if (res.length < buf.length) { fs.writeFileSync(f, res); console.log(`foto reduzida: ${f} ${kb(buf.length)} → ${kb(res.length)}`); }
  }
}

function probe(f) {
  const j = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,sample_aspect_ratio:format=duration', '-of', 'json', f]));
  const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
  const sar = !v.sample_aspect_ratio || v.sample_aspect_ratio === '0:1' ? '1:1' : v.sample_aspect_ratio;
  return { codec: v.codec_name, w: v.width || 0, h: v.height || 0, sar, dur: Number(j.format && j.format.duration) || 0 };
}

// troca um caminho antigo pelo novo em todos os data/*.json
function trocaCaminho(antigo, novo) {
  for (const d of fs.readdirSync('data').filter(x => x.endsWith('.json'))) {
    const p = path.join('data', d), t = fs.readFileSync(p, 'utf8');
    if (t.includes(antigo)) fs.writeFileSync(p, t.split(antigo).join(novo));
  }
}

function videos() {
  for (const f of changed.filter(f => /\.(mp4|mov|m4v|webm|3gp)$/i.test(f))) {
    const size = fs.statSync(f).size, info = probe(f);
    const mp4 = f.replace(/\.[^.]+$/, '.mp4');
    const precisa = info.sar !== '1:1' || !/\.mp4$/i.test(f) || info.codec !== 'h264' || Math.min(info.w, info.h) > 720 || size > VIDEO_OK_MB * 1048576;
    if (!precisa) { console.log('vídeo ok:', f, mb(size)); continue; }
    const tmp = path.join(process.env.RUNNER_TEMP || '/tmp', 'video-' + Date.now() + '.mp4');
    run('ffmpeg', ['-y', '-v', 'error', '-i', f,
      '-vf', "scale='trunc(iw*sar/2)*2':ih,setsar=1,scale=w='if(gt(iw,ih),-2,min(720,iw))':h='if(gt(iw,ih),min(720,ih),-2)'",
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-maxrate', '1800k', '-bufsize', '3600k', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', tmp]);
    const novo = fs.statSync(tmp).size;
    if (/\.mp4$/i.test(f) && novo >= size && info.codec === 'h264') { fs.rmSync(tmp); console.log('vídeo mantido (não ficou menor):', f); continue; }
    if (mp4 !== f) { fs.rmSync(f); trocaCaminho(f, mp4); }
    fs.copyFileSync(tmp, mp4); fs.rmSync(tmp);
    console.log(`vídeo otimizado: ${f} ${mb(size)} → ${mp4} ${mb(novo)}`);
  }
}

async function depoimentos() {
  const p = 'data/depoimentos.json';
  if (!fs.existsSync(p)) return;
  const d = JSON.parse(fs.readFileSync(p, 'utf8'));
  let mudou = false;
  for (const t of d.depoimentos || []) {
    if (!t || !t.arquivo || !fs.existsSync(t.arquivo)) continue;
    const info = (!t.capa || !t.duracao) ? probe(t.arquivo) : null;
    if (!t.duracao && info && info.dur) {
      const s = Math.round(info.dur);
      t.duracao = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); mudou = true;
      console.log('duração preenchida:', t.arquivo, t.duracao);
    }
    if (!t.capa && info) {
      const capa = t.arquivo.replace(/\.[^.]+$/, '') + '-capa.jpg';
      const tmp = path.join(process.env.RUNNER_TEMP || '/tmp', 'quadro-' + Date.now() + '.jpg');
      const em = info.dur ? Math.min(1.5, info.dur / 3) : 0;
      run('ffmpeg', ['-y', '-v', 'error', '-ss', String(em), '-i', t.arquivo, '-vf', "scale='trunc(iw*sar/2)*2':ih,setsar=1", '-frames:v', '1', '-q:v', '2', tmp]);
      await sharp(tmp).resize({ width: 720, height: 1280, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80, mozjpeg: true }).toFile(capa);
      fs.rmSync(tmp);
      t.capa = capa; mudou = true;
      console.log('capa criada:', capa);
    }
  }
  if (mudou) fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
}

(async () => {
  await fotos();
  videos();
  await depoimentos();
})().catch(e => { console.error(e.stderr || e); process.exit(1); });
