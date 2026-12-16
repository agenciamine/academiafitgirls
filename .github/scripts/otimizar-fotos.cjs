// Otimiza o que o painel enviou (usado pela automação otimizar-fotos.yml).
//  • Fotos: reduz para no máx. 2000 px quando passam de 500 KB ou 2000 px (mesmo nome e formato).
//  • Vídeos: converte para MP4 leve (lado menor 720 px, H.264, som AAC, início rápido).
//    Se o arquivo não era .mp4 (ex.: .mov do iPhone), troca a extensão e corrige o caminho nos dados.
//  • Vídeos de fundo (capa e destaques do carrossel): corta em até 20 s e tira o som, para ficarem bem leves.
//  • Depoimentos: preenche capa (quadro do próprio vídeo) e duração quando ficaram vazias.
//  • Capa do site: cria a imagem de espera dos vídeos enviados.
//  • Limpeza: apaga vídeos (e suas capas) que deixaram de ser usados nos dados, quando foram trocados ou removidos.
const sharp = require('sharp');
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');

const [before, after] = process.argv.slice(2);
const MAX_PX = 2000, MAX_KB = 500;
const VIDEO_OK_MB = 12;            // abaixo disso, em H.264 e até 720p, o vídeo fica como está
const FUNDO_S = 20;                // duração máxima dos vídeos de fundo, em segundos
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
  const som = (j.streams || []).some(s => s.codec_type === 'audio');
  return { codec: v.codec_name, w: v.width || 0, h: v.height || 0, sar, som, dur: Number(j.format && j.format.duration) || 0 };
}

// troca um caminho antigo pelo novo em todos os data/*.json
function trocaCaminho(antigo, novo) {
  for (const d of fs.readdirSync('data').filter(x => x.endsWith('.json'))) {
    const p = path.join('data', d), t = fs.readFileSync(p, 'utf8');
    if (t.includes(antigo)) fs.writeFileSync(p, t.split(antigo).join(novo));
  }
}

const ler = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const naPasta = f => typeof f === 'string' && /^assets\//.test(f);

// vídeos usados como fundo (tocam sem som, em repetição)
function videosDeFundo() {
  const set = new Set(), capa = ler('data/capa.json'), dest = ler('data/destaques.json');
  if (capa && naPasta(capa.video_fundo_arquivo)) set.add(capa.video_fundo_arquivo);
  for (const it of (dest && dest.itens) || []) if (it && naPasta(it.video_arquivo)) set.add(it.video_arquivo);
  return set;
}

function videos() {
  const fundo = videosDeFundo();
  const lista = new Set([...changed.filter(f => /\.(mp4|mov|m4v|webm|3gp)$/i.test(f)), ...[...fundo].filter(f => fs.existsSync(f))]);
  for (const f of lista) {
    const size = fs.statSync(f).size, info = probe(f), bg = fundo.has(f);
    const mp4 = f.replace(/\.[^.]+$/, '.mp4');
    const precisa = info.sar !== '1:1' || !/\.mp4$/i.test(f) || info.codec !== 'h264' || Math.min(info.w, info.h) > 720 || size > VIDEO_OK_MB * 1048576
      || (bg && (info.som || info.dur > FUNDO_S + 0.5));
    if (!precisa) { console.log('vídeo ok:', f, mb(size)); continue; }
    const tmp = path.join(process.env.RUNNER_TEMP || '/tmp', 'video-' + Date.now() + '.mp4');
    const vf = "scale='trunc(iw*sar/2)*2':ih,setsar=1,scale=w='if(gt(iw,ih),-2,min(720,iw))':h='if(gt(iw,ih),min(720,ih),-2)'";
    run('ffmpeg', ['-y', '-v', 'error', '-i', f, ...(bg ? ['-t', String(FUNDO_S)] : []), '-vf', vf,
      '-c:v', 'libx264', '-preset', 'slow', '-crf', bg ? '28' : '26', '-maxrate', bg ? '1500k' : '1800k', '-bufsize', bg ? '3000k' : '3600k', '-pix_fmt', 'yuv420p',
      ...(bg ? ['-an'] : ['-c:a', 'aac', '-b:a', '96k', '-ac', '2']), '-movflags', '+faststart', tmp]);
    const novo = fs.statSync(tmp).size;
    if (!bg && /\.mp4$/i.test(f) && novo >= size && info.codec === 'h264') { fs.rmSync(tmp); console.log('vídeo mantido (não ficou menor):', f); continue; }
    if (mp4 !== f) { fs.rmSync(f); trocaCaminho(f, mp4); }
    fs.copyFileSync(tmp, mp4); fs.rmSync(tmp);
    console.log(`${bg ? 'vídeo de fundo' : 'vídeo'} otimizado: ${f} ${mb(size)} → ${mp4} ${mb(novo)}`);
  }
}

// imagem de espera (quadro do próprio vídeo) dos vídeos enviados na capa do site
async function quadro(video, largura, altura) {
  const capa = video.replace(/\.[^.]+$/, '') + '-capa.jpg';
  const info = probe(video), em = info.dur ? Math.min(1.5, info.dur / 3) : 0;
  const tmp = path.join(process.env.RUNNER_TEMP || '/tmp', 'quadro-' + Date.now() + '.jpg');
  run('ffmpeg', ['-y', '-v', 'error', '-ss', String(em), '-i', video, '-vf', "scale='trunc(iw*sar/2)*2':ih,setsar=1", '-frames:v', '1', '-q:v', '2', tmp]);
  await sharp(tmp).resize({ width: largura, height: altura, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80, mozjpeg: true }).toFile(capa);
  fs.rmSync(tmp);
  console.log('capa criada:', capa);
  return capa;
}

async function capaDoSite() {
  const p = 'data/capa.json', d = ler(p);
  if (!d) return;
  let mudou = false;
  for (const [campo, img] of [['video_fundo', 'video_fundo_capa'], ['video_completo', 'video_completo_capa']]) {
    const v = d[campo + '_arquivo'];
    if (naPasta(v) && fs.existsSync(v)) {
      const esperado = v.replace(/\.[^.]+$/, '') + '-capa.jpg';
      if (d[img] !== esperado || !fs.existsSync(esperado)) { d[img] = await quadro(v, 1600, 1600); mudou = true; }
    } else if (d[img]) { d[img] = ''; mudou = true; }
  }
  if (mudou) fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
}

// apaga vídeos (e capas) que eram usados nos dados antes deste envio e deixaram de ser
function limpeza() {
  if (zero) return;
  const refs = t => new Set((t.match(/assets\/videos\/[^"'\s)]+/g) || []));
  const antes = new Set(), agora = new Set();
  let arquivos = [];
  try { arquivos = run('git', ['ls-tree', '--name-only', before, 'data/']).split('\n').filter(f => f.endsWith('.json')); } catch (e) { return; }
  for (const f of arquivos) { try { refs(run('git', ['show', before + ':' + f])).forEach(x => antes.add(x)); } catch (e) {} }
  for (const f of fs.readdirSync('data').filter(x => x.endsWith('.json'))) refs(fs.readFileSync(path.join('data', f), 'utf8')).forEach(x => agora.add(x));
  for (const f of fs.readdirSync('.').filter(x => x.endsWith('.html'))) refs(fs.readFileSync(f, 'utf8')).forEach(x => agora.add(x));
  for (const f of antes) {
    if (agora.has(f) || !fs.existsSync(f)) continue;
    fs.rmSync(f); console.log('apagado (não é mais usado):', f);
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
  await capaDoSite();
  limpeza();
})().catch(e => { console.error(e.stderr || e); process.exit(1); });
