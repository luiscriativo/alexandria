// Vídeo no Admin: lê todas as faixas do arquivo (ffmpeg), encontra legendas externas,
// decide o que precisa ser convertido para tocar em qualquer lugar (MP4 + H.264 + AAC com
// "faststart"), converte com progresso e prepara a legenda escolhida (separada em WebVTT ou
// gravada na imagem).
//
// A saída é sempre MP4: é o formato que o Chromium (Pergamus) e os apps do Telegram tocam
// sem surpresas.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// ── ffmpeg ───────────────────────────────────────────────────────────────

function ffmpegPath() {
  if (process.env.PERGAMUS_FFMPEG) return process.env.PERGAMUS_FFMPEG;
  let p;
  try { p = require('ffmpeg-static'); } catch { p = null; }
  if (!p) return 'ffmpeg';
  // Dentro do app instalado o binário fica fora do .asar
  return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

function runFfmpeg(args, { onLine, signal, cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), args, { windowsHide: true, cwd, env: env ? { ...process.env, ...env } : process.env });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stdout.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 400000) stderr = stderr.slice(-200000); });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach((l) => onLine?.(l.trim()));
    });
    const abort = () => { try { child.kill('SIGKILL'); } catch { /* já terminou */ } };
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (err) => {
      signal?.removeEventListener('abort', abort);
      reject(err.code === 'ENOENT' ? Object.assign(new Error('O ffmpeg não foi encontrado. Reinstale o Pergamus Admin.'), { friendly: true }) : err);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(Object.assign(new Error('USER_CANCELED'), { name: 'AbortError' }));
      else resolve({ code, stderr });
    });
  });
}

/** "ffmpeg version 6.1.1 …" → "6.1.1" (lança erro se o ffmpeg não rodar). */
async function ffmpegVersion() {
  let first = '';
  await runFfmpeg(['-hide_banner', '-version'], { onLine: (l) => { if (!first && l) first = l; } });
  return (/ffmpeg version (\S+)/.exec(first) || [])[1] || first || 'desconhecida';
}

// ── Idiomas ──────────────────────────────────────────────────────────────

const LANGS = {
  por: 'Português', eng: 'Inglês', spa: 'Espanhol', fra: 'Francês', ita: 'Italiano', deu: 'Alemão', jpn: 'Japonês',
  kor: 'Coreano', zho: 'Chinês', rus: 'Russo', ara: 'Árabe', hin: 'Hindi', nld: 'Holandês', pol: 'Polonês', tur: 'Turco',
  swe: 'Sueco', dan: 'Dinamarquês', nor: 'Norueguês', fin: 'Finlandês', ces: 'Tcheco', hun: 'Húngaro', ell: 'Grego', heb: 'Hebraico',
  lat: 'Latim', cat: 'Catalão', glg: 'Galego', ron: 'Romeno', ukr: 'Ucraniano', tha: 'Tailandês', vie: 'Vietnamita', ind: 'Indonésio',
};
const LANG_ALIASES = {
  pt: 'por', 'pt-br': 'por', ptbr: 'por', pob: 'por', ptb: 'por', 'pt-pt': 'por', portuguese: 'por', portugues: 'por', brazilian: 'por', br: 'por',
  en: 'eng', english: 'eng', ingles: 'eng', es: 'spa', spanish: 'spa', espanol: 'spa', esp: 'spa', fr: 'fra', fre: 'fra', french: 'fra',
  it: 'ita', italian: 'ita', de: 'deu', ger: 'deu', german: 'deu', ja: 'jpn', japanese: 'jpn', ko: 'kor', zh: 'zho', chi: 'zho',
  ru: 'rus', ar: 'ara', nl: 'nld', dut: 'nld', pl: 'pol', tr: 'tur', sv: 'swe', da: 'dan', no: 'nor', nb: 'nor', fi: 'fin', cs: 'ces', cze: 'ces',
  hu: 'hun', el: 'ell', gre: 'ell', he: 'heb', ro: 'ron', rum: 'ron', uk: 'ukr', th: 'tha', vi: 'vie', id: 'ind',
};

/** Normaliza um código ou nome de idioma para ISO 639-2 ("pt-BR" → "por"). '' se desconhecido. */
function normLang(code) {
  const c = String(code || '').trim().toLowerCase().replace(/_/g, '-');
  if (!c || c === 'und' || c === 'unk' || c === 'mis') return '';
  if (LANGS[c]) return c;
  if (LANG_ALIASES[c]) return LANG_ALIASES[c];
  const base = c.split('-')[0];
  return LANG_ALIASES[base] || (LANGS[base] ? base : '');
}

const langName = (code) => LANGS[normLang(code)] || (code ? String(code).toUpperCase() : 'Idioma não informado');
const isPortuguese = (code) => normLang(code) === 'por';

// ── Leitura das faixas ───────────────────────────────────────────────────

const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'subviewer', 'subviewer1', 'microdvd', 'sami', 'realtext', 'jacosub', 'mpl2', 'pjs', 'vplayer', 'stl']);
const IMAGE_SUBS = new Set(['hdmv_pgs_subtitle', 'pgssub', 'dvd_subtitle', 'dvdsub', 'dvb_subtitle', 'dvbsub', 'xsub', 'dvb_teletext']);

const CODEC_NAMES = {
  h264: 'H.264', hevc: 'H.265/HEVC', mpeg4: 'MPEG-4 (Xvid/DivX)', mpeg2video: 'MPEG-2', mpeg1video: 'MPEG-1', vp8: 'VP8', vp9: 'VP9', av1: 'AV1',
  wmv1: 'WMV', wmv2: 'WMV', wmv3: 'WMV', vc1: 'VC-1', msmpeg4v3: 'DivX 3', msmpeg4v2: 'MS-MPEG4', flv1: 'FLV', theora: 'Theora', mjpeg: 'MJPEG', rv40: 'RealVideo',
  aac: 'AAC', mp3: 'MP3', ac3: 'Dolby Digital (AC-3)', eac3: 'Dolby Digital Plus (E-AC-3)', dts: 'DTS', truehd: 'Dolby TrueHD', flac: 'FLAC', opus: 'Opus',
  vorbis: 'Vorbis', mp2: 'MP2', pcm_s16le: 'PCM', pcm_s24le: 'PCM', wmav2: 'WMA', alac: 'ALAC',
  subrip: 'SRT (texto)', ass: 'ASS (texto)', ssa: 'SSA (texto)', webvtt: 'WebVTT (texto)', mov_text: 'MP4 (texto)',
  hdmv_pgs_subtitle: 'PGS (imagem, Blu-ray)', dvd_subtitle: 'VobSub (imagem, DVD)', dvb_subtitle: 'DVB (imagem)', xsub: 'XSUB (imagem)',
};
const codecName = (c) => CODEC_NAMES[c] || (c ? c.toUpperCase() : '?');

function toSeconds(hms) {
  const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(hms || '');
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

function channelsOf(line) {
  const ch = /\b(mono|stereo|2\.1|5\.0(?:\(side\))?|5\.1(?:\(side\))?|6\.1|7\.1(?:\(wide\))?|quad|(\d+) channels)\b/.exec(line);
  if (!ch) return 0;
  const t = ch[1];
  if (t === 'mono') return 1;
  if (t === 'stereo') return 2;
  if (t === 'quad') return 4;
  if (ch[2]) return Number(ch[2]);
  const [a, b] = t.replace(/\(.*\)/, '').split('.').map(Number);
  return a + (b || 0);
}

const channelLabel = (n) => (n === 1 ? 'mono' : n === 2 ? 'estéreo' : n === 6 ? '5.1' : n === 8 ? '7.1' : n ? `${n} canais` : '');

/** Interpreta a saída de `ffmpeg -i arquivo` (stderr): formato, duração e TODAS as faixas. */
function parseProbe(stderr) {
  const text = String(stderr || '').replace(/\r/g, '');
  const formatM = /Input #0, ([^\n]+?), from /.exec(text);
  const durM = /Duration: (\d+:\d+:\d+(?:\.\d+)?)/.exec(text);
  const brM = /Duration: [^\n]*bitrate: (\d+) kb\/s/.exec(text);
  const lines = text.split('\n');
  const streams = [];
  let current = null;
  let inMeta = false;
  for (const line of lines) {
    const m = /^\s*Stream #0:(\d+)(?:\[0x[0-9a-f]+\])?(?:\(([\w-]+)\))?: (Video|Audio|Subtitle|Data|Attachment): (.*)$/.exec(line);
    if (m) {
      const [, idx, lang, type, rest] = m;
      const codec = (/^(\w+)/.exec(rest) || [])[1] || '';
      current = {
        index: Number(idx), type: type.toLowerCase(), codec, lang: lang && lang !== 'und' ? lang : '', title: '',
        default: /\(default\)/.test(rest), forced: /\(forced\)/.test(rest), raw: rest,
      };
      if (type === 'Video') {
        const size = /,\s*(\d{2,5})x(\d{2,5})[\s,[]/.exec(rest);
        const pix = /\b(yuvj?\d{3}p\w*|nv12|p010\w*|rgb\w*|gray\w*|bgr\w*|pal8)\b/.exec(rest);
        const fps = /([\d.]+) fps/.exec(rest);
        const kbps = /(\d+) kb\/s/.exec(rest);
        Object.assign(current, {
          profile: (/^\w+ \(([^)]+)\)/.exec(rest) || [])[1] || '',
          width: size ? Number(size[1]) : 0, height: size ? Number(size[2]) : 0, pixFmt: pix ? pix[1] : '',
          fps: fps ? Number(fps[1]) : 0, kbps: kbps ? Number(kbps[1]) : 0, attachedPic: /\(attached pic\)/.test(rest),
        });
      } else if (type === 'Audio') {
        const kbps = /(\d+) kb\/s/.exec(rest);
        const hz = /(\d+) Hz/.exec(rest);
        Object.assign(current, { channels: channelsOf(rest), kbps: kbps ? Number(kbps[1]) : 0, sampleRate: hz ? Number(hz[1]) : 0 });
      } else if (type === 'Subtitle') {
        current.kind = TEXT_SUBS.has(codec) ? 'text' : IMAGE_SUBS.has(codec) ? 'image' : 'unknown';
      }
      streams.push(current);
      inMeta = false;
      continue;
    }
    if (current && /^\s+Metadata:\s*$/.test(line)) { inMeta = true; continue; }
    if (current && inMeta) {
      const kv = /^\s+(\w[\w-]*)\s*:\s?(.*)$/.exec(line);
      if (kv && /^\s{6,}/.test(line)) {
        const k = kv[1].toLowerCase();
        if (k === 'title' && !current.title) current.title = kv[2].trim();
        if (k === 'language' && !current.lang) current.lang = kv[2].trim();
        continue;
      }
      inMeta = false;
    }
  }
  const videos = streams.filter((s) => s.type === 'video' && !s.attachedPic);
  const audios = streams.filter((s) => s.type === 'audio');
  const subs = streams.filter((s) => s.type === 'subtitle');
  const v = videos[0] || null;
  const a = audios.find((x) => x.default) || audios[0] || null;
  return {
    formats: formatM ? formatM[1].split(',').map((s) => s.trim()) : [],
    durationSec: durM ? toSeconds(durM[1]) : 0,
    bitrateKbps: brM ? Number(brM[1]) : 0,
    streams,
    videos, audios, subtitles: subs,
    // Resumo (compatível com a versão anterior)
    video: v ? { codec: v.codec, profile: v.profile, width: v.width, height: v.height, pixFmt: v.pixFmt, fps: v.fps, index: v.index } : null,
    audio: a ? { codec: a.codec, channels: a.channels, index: a.index } : null,
    valid: !!formatM,
  };
}

async function probe(file) {
  const { stderr } = await runFfmpeg(['-hide_banner', '-nostdin', '-i', file]);
  const info = parseProbe(stderr);
  if (!info.valid) {
    const reason = /Invalid data found|could not find codec|moov atom not found/i.test(stderr) ? ' (o arquivo parece estar corrompido ou incompleto)' : '';
    throw Object.assign(new Error(`Não foi possível ler este vídeo${reason}.`), { friendly: true });
  }
  if (!info.video) throw Object.assign(new Error('Este arquivo não tem imagem de vídeo.'), { friendly: true });
  return info;
}

// ── MP4: o índice (moov) vem antes dos dados (mdat)? ─────────────────────

/** Lê a ordem dos blocos principais de um MP4 sem carregar o arquivo. */
function mp4TopAtoms(file, maxAtoms = 64) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const atoms = [];
    let pos = 0;
    const head = Buffer.alloc(16);
    while (pos + 8 <= size && atoms.length < maxAtoms) {
      fs.readSync(fd, head, 0, 16, pos);
      let len = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (!/^[\x20-\x7e]{4}$/.test(type)) break;
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      else if (len === 0) len = size - pos;
      if (len < 8) break;
      atoms.push(type);
      pos += len;
    }
    return atoms;
  } finally { fs.closeSync(fd); }
}

function hasFaststart(file) {
  try {
    const atoms = mp4TopAtoms(file);
    const moov = atoms.indexOf('moov');
    const mdat = atoms.indexOf('mdat');
    return moov >= 0 && (mdat < 0 || moov < mdat);
  } catch { return false; }
}

// ── Legendas externas ────────────────────────────────────────────────────

const SUB_EXT = /\.(srt|ass|ssa|vtt|idx|sub|smi|sami)$/i;

/** Idioma pelo nome do arquivo: "Filme.pt-BR.srt", "Filme_por.srt", "Filme [Portugues].srt". */
function langFromFileName(name) {
  const base = name.replace(SUB_EXT, '');
  const tokens = base.toLowerCase().split(/[.\s_[\]()-]+/).filter(Boolean).reverse();
  // "pt-BR" vira "pt" + "br": tenta pares também
  for (let i = 0; i < Math.min(tokens.length, 4); i++) {
    const pair = tokens[i + 1] ? `${tokens[i + 1]}-${tokens[i]}` : '';
    const l = normLang(pair) || normLang(tokens[i]);
    if (l) return l;
  }
  return '';
}

/**
 * Procura legendas na pasta do vídeo: arquivos que começam com o mesmo nome (ou, se a pasta
 * tiver um único vídeo, qualquer legenda).
 */
function findExternalSubtitles(videoPath) {
  const dir = path.dirname(videoPath);
  const base = path.parse(videoPath).name.toLowerCase();
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return []; }
  const videoCount = entries.filter((f) => isVideoFile(f)).length;
  const subs = entries.filter((f) => SUB_EXT.test(f) && !/\.sub$/i.test(f)) // .sub do VobSub é lido pelo .idx
    .filter((f) => f.toLowerCase().startsWith(base) || videoCount <= 1);
  const found = subs.map((f) => {
    const ext = path.extname(f).slice(1).toLowerCase();
    return { path: path.join(dir, f), name: f, ext, lang: langFromFileName(f.slice(Math.min(base.length, f.length - ext.length - 1))) || langFromFileName(f), kind: ext === 'idx' ? 'image' : 'text' };
  });
  // Uma única legenda de texto cujo nome não diz o idioma (ex.: "Serie.S05E01.720p.srt"):
  // quase sempre é a legenda em português que veio junto — supõe isso.
  if (found.length === 1 && !found[0].lang && found[0].kind === 'text') Object.assign(found[0], { lang: 'por', langGuessed: true });
  return found.sort((a, b) => Number(isPortuguese(b.lang)) - Number(isPortuguese(a.lang)) || a.name.localeCompare(b.name));
}

/** Lê uma legenda de texto em qualquer codificação comum (UTF-8/16 com ou sem BOM, Windows-1252). */
function readSubtitleText(file) {
  const buf = fs.readFileSync(file);
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString('utf8'), encoding: 'UTF-8' };
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'UTF-16' };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'UTF-16' };
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'UTF-8' }; } catch {
    return { text: new TextDecoder('windows-1252').decode(buf), encoding: 'Windows-1252' };
  }
}

/** Duas primeiras falas de uma legenda de texto, para conferir o idioma/codificação. */
function subtitlePreview(file) {
  const t = readSubtitleText(file);
  return `${t.encoding}: ${t.text.replace(/\r/g, '').split('\n').filter((l) => l && !/^\d+$/.test(l) && !/-->/.test(l) && !/^WEBVTT/.test(l)).slice(0, 2).join(' / ').slice(0, 120)}`;
}

const LANG_LIST = Object.entries(LANGS).map(([code, name]) => ({ code, name }));

// ── Escolha das faixas ───────────────────────────────────────────────────
//
// A escolha tem o formato:
//   { audios: [índice, ...]          faixas de áudio a manter; a primeira é a principal
//                                   (é a que o Telegram toca; no Pergamus dá para trocar)
//     subtitles: [{ source, index | path }, ...]   legendas separadas (WebVTT), liga/desliga no Pergamus
//     burn: null | { source, index | path }        uma legenda gravada na imagem (opcional)
//     forceTranscode }

function audioLabel(a) {
  return [langName(a.lang), a.title && a.title !== langName(a.lang) ? `"${a.title}"` : '', codecName(a.codec), channelLabel(a.channels), a.default ? 'padrão' : ''].filter(Boolean).join(' · ');
}

function subLabel(s) {
  if (s.source === 'external') return [langName(s.lang), s.name, s.kind === 'image' ? 'imagem' : 'texto'].filter(Boolean).join(' · ');
  return [langName(s.lang), s.title && s.title !== langName(s.lang) ? `"${s.title}"` : '', codecName(s.codec), s.forced ? 'forçada' : '', s.default ? 'padrão' : ''].filter(Boolean).join(' · ');
}

const sameSub = (a, b) => !!a && !!b && a.source === b.source && (a.source === 'embedded' ? a.index === b.index : a.path === b.path);

/** Aceita também o formato antigo { audio, subtitle, subMode }. */
function normalizeChoice(c = {}) {
  if (Array.isArray(c.audios) || Array.isArray(c.subtitles) || 'burn' in c) {
    return { audios: c.audios || [], subtitles: c.subtitles || [], burn: c.burn || null, forceTranscode: !!c.forceTranscode, notes: c.notes || [] };
  }
  const audios = c.audio != null ? [c.audio] : [];
  const burn = c.subtitle && c.subMode === 'burn' ? c.subtitle : null;
  const subtitles = c.subtitle && !burn ? [c.subtitle] : [];
  return { audios, subtitles, burn, forceTranscode: !!c.forceTranscode, notes: c.notes || [] };
}

function findSub(info, externals, ref) {
  if (!ref) return null;
  if (ref.source === 'embedded') {
    const s = (info.subtitles || []).find((x) => x.index === ref.index);
    return s ? { ...s, source: 'embedded' } : null;
  }
  const e = externals.find((x) => x.path === ref.path);
  if (e) return { ...e, source: 'external' };
  const name = path.basename(ref.path || '');
  return { source: 'external', path: ref.path, name, lang: langFromFileName(name), kind: /\.idx$/i.test(name) ? 'image' : 'text' };
}

const asList = (v) => (v == null ? null : Array.isArray(v) ? v : [v]);

/**
 * Escolha padrão (ou seguindo preferências por idioma, para vários arquivos de uma vez).
 * prefs: {
 *   audioLangs: ['por', 'eng'] (ordem = principal primeiro) | audioLang,
 *   subtitleLangs: ['por'] | [] (sem legenda) | null (automático) — ou subtitleLang,
 *   burnLang: 'por' | null, subtitleSource: 'embedded' | 'external' | undefined }
 */
function defaultChoice(info, externals = [], prefs = {}) {
  const notes = [];
  const audios = info.audios || [];
  const embedded = (info.subtitles || []).filter((s) => s.kind !== 'unknown');
  const audioLangs = asList(prefs.audioLangs) || asList(prefs.audioLang);

  // Áudio
  let chosen = [];
  if (audioLangs?.length) {
    for (const l of audioLangs.map(normLang).filter(Boolean)) {
      const a = audios.find((x) => normLang(x.lang) === l && !chosen.includes(x));
      if (a) chosen.push(a);
    }
    if (!chosen.length && audios.length) {
      chosen = [audios.find((a) => a.default) || audios[0]];
      if (audios.length > 1 || normLang(chosen[0].lang)) notes.push(`Sem áudio em ${audioLangs.map(langName).join(' ou ')}: usando ${langName(chosen[0].lang)}.`);
    } else if (chosen.length < audioLangs.length && audios.length > 1) {
      const missing = audioLangs.filter((l) => !chosen.some((a) => normLang(a.lang) === normLang(l)));
      if (missing.length) notes.push(`Sem áudio em ${missing.map(langName).join(', ')}.`);
    }
  } else {
    // Automático: dublado em português como principal + o áudio original como opção
    const pt = audios.find((a) => isPortuguese(a.lang));
    const original = audios.find((a) => a !== pt && !isPortuguese(a.lang) && (a.default || !audios.some((x) => x.default && x !== pt)))
      || audios.find((a) => a !== pt && !isPortuguese(a.lang));
    if (pt) chosen.push(pt);
    if (original) chosen.push(original);
    if (!chosen.length && audios.length) chosen.push(audios.find((a) => a.default) || audios[0]);
  }

  // Legendas (separadas)
  const pick = (lang) => {
    const ext = externals.find((e) => normLang(e.lang) === lang && e.kind === 'text');
    const emb = embedded.find((s) => normLang(s.lang) === lang && s.kind === 'text' && !s.forced) || embedded.find((s) => normLang(s.lang) === lang && s.kind === 'text');
    if (prefs.subtitleSource === 'embedded') return emb ? { source: 'embedded', index: emb.index } : null;
    if (prefs.subtitleSource === 'external') return ext ? { source: 'external', path: ext.path } : null;
    if (emb) return { source: 'embedded', index: emb.index };
    return ext ? { source: 'external', path: ext.path } : null;
  };
  const subLangs = asList(prefs.subtitleLangs) ?? (prefs.subtitleLang === undefined || prefs.subtitleLang === null ? null : prefs.subtitleLang === '' ? [] : [prefs.subtitleLang]);
  const subtitles = [];
  let burn = null;
  if (subLangs) {
    for (const l of subLangs.map((x) => normLang(x) || x)) {
      const s = pick(l);
      if (s) subtitles.push(s);
      else if (embedded.some((x) => normLang(x.lang) === l && x.kind === 'image') || externals.some((x) => normLang(x.lang) === l && x.kind === 'image')) {
        notes.push(`A legenda em ${langName(l)} é de imagem (DVD/Blu-ray): só dá para gravá-la na imagem.`);
      } else notes.push(`Sem legenda em ${langName(l)}.`);
    }
  } else {
    // Automático: legenda em português (texto) sempre que houver um áudio estrangeiro
    const hasForeign = chosen.some((a) => !isPortuguese(a.lang));
    const ptText = pick('por');
    if (hasForeign && ptText) subtitles.push(ptText);
    // Falas em outro idioma num áudio dublado: legenda "forçada"
    const forced = embedded.find((s) => s.forced && isPortuguese(s.lang) && s.kind === 'text');
    if (forced && !subtitles.some((x) => sameSub(x, { source: 'embedded', index: forced.index }))) subtitles.push({ source: 'embedded', index: forced.index });
    // Só há legenda em português de imagem e só áudio estrangeiro: grava na imagem
    if (hasForeign && !chosen.some((a) => isPortuguese(a.lang)) && !ptText) {
      const img = embedded.find((s) => isPortuguese(s.lang) && s.kind === 'image') || externals.find((e) => isPortuguese(e.lang) && e.kind === 'image');
      if (img) burn = img.path ? { source: 'external', path: img.path } : { source: 'embedded', index: img.index };
    }
  }
  if (prefs.burnLang) {
    const l = normLang(prefs.burnLang);
    const s = embedded.find((x) => normLang(x.lang) === l && !x.forced) || externals.find((x) => normLang(x.lang) === l);
    if (s) burn = s.path ? { source: 'external', path: s.path } : { source: 'embedded', index: s.index };
    else notes.push(`Sem legenda em ${langName(l)} para gravar na imagem.`);
  }

  return { audios: chosen.map((a) => a.index), subtitles, burn, notes };
}

// ── Plano de conversão ───────────────────────────────────────────────────

const OK_AUDIO = new Set(['aac', 'mp3']);
const QUALITY = { high: 19, balanced: 22, small: 25 };
const SPEED = { fast: 'faster', medium: 'medium', slow: 'slow' };
const DEFAULT_SETTINGS = { quality: 'balanced', maxHeight: 1080, speed: 'fast', audioBitrate: 160, oversize: 'fit' };
const HEIGHT_STEPS = [2160, 1440, 1080, 720, 576, 480, 360];
/** Dados por pixel que um H.264 costuma gastar em cada nível de qualidade (para estimar tamanho). */
const BPP = { 16: 0.16, 17: 0.14, 18: 0.12, 19: 0.105, 20: 0.09, 21: 0.08, 22: 0.07, 23: 0.06, 24: 0.052, 25: 0.045, 26: 0.04, 27: 0.035, 28: 0.03 };
/** Abaixo disso por pixel a imagem fica ruim: melhor diminuir a resolução. */
const MIN_BPP = 0.04;

function outputSize(v, maxHeight) {
  if (!v?.height) return { width: v?.width || 0, height: v?.height || 0 };
  if (!maxHeight || v.height <= maxHeight) return { width: v.width, height: v.height };
  const h = maxHeight;
  const w = Math.round((v.width * h) / v.height / 2) * 2;
  return { width: w, height: h };
}

const gbText = (bytes) => `${(bytes / 1024 ** 3).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} GB`;

/**
 * Plano completo para um arquivo: o que acontece com imagem, cada áudio e cada legenda, por
 * quê, com que parâmetros técnicos, o tamanho estimado e — se passar do limite do Telegram —
 * como o app ajusta para caber.
 * settings: { quality, maxHeight, speed, audioBitrate, limitBytes, oversize: 'fit' | 'ask', forceFit }
 */
function buildPlan(info, { isMp4 = false, faststart = false } = {}, rawChoice = {}, settings = {}, externals = []) {
  const cfg = { ...DEFAULT_SETTINGS, ...settings };
  const choice = normalizeChoice(rawChoice);
  const v = info.videos?.[0] || info.video || {};
  const eightBit = !v.pixFmt || /^(yuvj?420p|nv12)$/.test(v.pixFmt);
  const h264ok = v.codec === 'h264' && eightBit && !/High 10|High 4:2:2|High 4:4:4/i.test(v.profile || '');
  const allAudios = info.audios || (info.audio ? [{ ...info.audio, index: info.audio.index ?? 1 }] : []);
  let audios = choice.audios.map((i) => allAudios.find((a) => a.index === i)).filter(Boolean);
  if (!audios.length && !rawChoice.audios && rawChoice.audio === undefined && allAudios.length) audios = [allAudios.find((a) => a.default) || allAudios[0]];
  const burnSub = findSub(info, externals, choice.burn);
  const softSubs = choice.subtitles.map((r) => findSub(info, externals, r)).filter((s) => s && s.kind !== 'image' && !sameSub(s, burnSub));
  const crf = QUALITY[cfg.quality] ?? 22;
  const dur = info.durationSec || 0;

  // Imagem
  let videoReason = '';
  if (!h264ok) videoReason = `${codecName(v.codec)}${v.pixFmt && !eightBit ? ` ${v.pixFmt}` : ''} não toca em todos os aparelhos`;
  else if (burnSub) videoReason = 'para gravar a legenda na imagem';
  else if (choice.forceTranscode) videoReason = 'você pediu para reconverter';
  let encodeVideo = !!videoReason;
  let out = encodeVideo ? outputSize(v, cfg.maxHeight) : { width: v.width, height: v.height };

  // Som: cada faixa é copiada (AAC/MP3 estéreo) ou convertida para AAC estéreo.
  // Com mais de uma faixa, todas precisam do mesmo formato (AAC estéreo, mesma frequência):
  // senão o player só consegue trocar de idioma reiniciando o trecho.
  const uniform = audios.length < 2 || audios.every((a) => a.codec === 'aac' && a.channels === 2 && a.sampleRate && a.sampleRate === audios[0].sampleRate);
  const audioPlans = audios.map((a, i) => {
    const copyOk = OK_AUDIO.has(a.codec) && a.channels <= 2 && !choice.forceTranscode && uniform;
    return {
      index: a.index, lang: normLang(a.lang), label: langName(a.lang), title: a.title || '', primary: i === 0,
      action: copyOk ? 'copy' : 'encode', from: audioLabel(a),
      to: copyOk ? 'copiado como está' : `AAC estéreo ${cfg.audioBitrate} kbps`,
      reason: copyOk ? '' : !uniform && OK_AUDIO.has(a.codec) && a.channels <= 2 ? 'mesmo formato em todas as faixas (troca de idioma instantânea)' : OK_AUDIO.has(a.codec) ? 'mais de 2 canais' : `${codecName(a.codec)} não toca em todos os aparelhos`,
      kbps: copyOk ? a.kbps || 128 : cfg.audioBitrate,
    };
  });
  const audioKbps = audioPlans.reduce((n, a) => n + a.kbps, 0);

  // Tamanho estimado
  const fps = v.fps || 25;
  const sourceVideoKbps = v.kbps || Math.max(0, (info.bitrateKbps || 0) - allAudios.reduce((n, a) => n + (a.kbps || 0), 0));
  const estimate = (videoKbps) => (dur ? Math.round(((videoKbps + audioKbps) * 1000 * dur) / 8 * 1.02) : 0);
  let videoKbps = encodeVideo ? (out.width * out.height * fps * (BPP[crf] || 0.07)) / 1000 : sourceVideoKbps;
  let estimateBytes = estimate(videoKbps);
  let estimateIsGuess = encodeVideo;
  const unfittedBytes = estimateBytes;

  // Passou do limite do Telegram?
  const limit = cfg.limitBytes || 0;
  let fit = null; // { videoKbps, height }
  let oversize = null;
  const overLimit = limit && estimateBytes > limit * 0.96;
  if (limit && dur && (overLimit || cfg.forceFit)) {
    if (cfg.oversize === 'ask' && !cfg.forceFit) {
      oversize = { action: 'stop', text: `Deve ficar com ~${gbText(estimateBytes)}, acima do limite de ${limit > 2100 * 1024 ** 2 ? '4' : '2'} GB. Pela configuração, a conversão vai parar e avisar.` };
    } else {
      // Taxa de vídeo que cabe (com 6% de folga), descontado o som
      const targetKbps = Math.floor((limit * 0.94 * 8) / dur / 1000 - audioKbps);
      if (targetKbps < 150) {
        oversize = { action: 'impossible', text: `Mesmo bem comprimido não cabe em ${limit > 2100 * 1024 ** 2 ? '4' : '2'} GB (o vídeo é muito longo). Tire faixas de áudio ou divida o arquivo antes.` };
      } else {
        // Reduz a resolução até a imagem ter dados suficientes por pixel
        let size = encodeVideo ? out : outputSize(v, cfg.maxHeight);
        const bpp = (s) => (targetKbps * 1000) / (s.width * s.height * fps);
        for (const hStep of HEIGHT_STEPS) {
          if (bpp(size) >= MIN_BPP || size.height <= 360) break;
          if (hStep < size.height) size = outputSize(v, hStep);
        }
        encodeVideo = true;
        out = size;
        videoKbps = targetKbps;
        estimateBytes = estimate(targetKbps);
        estimateIsGuess = false;
        fit = { videoKbps: targetKbps, height: size.height };
        if (!videoReason) videoReason = `para caber no limite de ${limit > 2100 * 1024 ** 2 ? '4' : '2'} GB do Telegram`;
        else videoReason += ` e para caber no limite de ${limit > 2100 * 1024 ** 2 ? '4' : '2'} GB`;
        oversize = { action: 'fit', text: `${overLimit ? `Sem ajuste ficaria com ~${gbText(unfittedBytes)}: ` : ''}a imagem será convertida a ~${targetKbps} kbps${size.height < (v.height || 0) ? ` em ${size.height}p` : ''} para caber.` };
      }
    }
  }

  const videoPlan = encodeVideo
    ? { action: 'encode', from: `${codecName(v.codec)} ${v.width}×${v.height}`, to: fit ? `H.264 ${out.width}×${out.height} · ~${fit.videoKbps} kbps (ajustado ao limite) · preset ${SPEED[cfg.speed] || 'faster'}` : `H.264 ${out.width}×${out.height} · CRF ${crf} · preset ${SPEED[cfg.speed] || 'faster'}`, reason: videoReason }
    : { action: 'copy', from: `${codecName(v.codec)} ${v.width}×${v.height}`, to: 'copiada sem perder qualidade', reason: 'já está em H.264' };

  // Legendas
  const subtitlePlans = softSubs.map((s) => ({ action: 'soft', ref: s.source === 'embedded' ? { source: 'embedded', index: s.index } : { source: 'external', path: s.path }, lang: normLang(s.lang), label: `${langName(s.lang)}${s.forced ? ' (falas estrangeiras)' : ''}`, from: subLabel(s), to: 'arquivo separado WebVTT (liga/desliga no Pergamus)' }));
  const burnPlan = burnSub ? { action: 'burn', ref: burnSub.source === 'embedded' ? { source: 'embedded', index: burnSub.index } : { source: 'external', path: burnSub.path }, kind: burnSub.kind, lang: normLang(burnSub.lang), from: subLabel(burnSub), to: 'gravada na imagem (aparece sempre, inclusive no Telegram)' } : null;

  // Precisa mexer no arquivo?
  const sourceAudioOrder = allAudios.map((a) => a.index);
  const sameAudios = audioPlans.length === allAudios.length && audioPlans.every((a, i) => a.index === sourceAudioOrder[i]);
  const extraStreams = (info.streams || []).some((x) => x.type === 'subtitle' || (x.type === 'video' && x.attachedPic) || x.type === 'data');
  let mode;
  if (encodeVideo) mode = 'transcode';
  else if (audioPlans.some((a) => a.action === 'encode')) mode = 'audio';
  else if (!isMp4 || !faststart || !sameAudios || extraStreams) mode = 'remux';
  else mode = 'ok';
  const modeText = {
    ok: 'Já está pronto: vai como está',
    remux: !isMp4 ? 'Troca o "envelope" para MP4, sem perder qualidade (rápido)' : !faststart ? 'Reorganiza o MP4 para começar a tocar na hora (rápido)' : 'Deixa só as faixas escolhidas (rápido)',
    audio: 'Mantém a imagem e converte o som (rápido)',
    transcode: fit ? 'Converte a imagem numa taxa calculada para caber no limite (demora)' : 'Converte a imagem para H.264 (demora: depende do tamanho do filme)',
  }[mode];

  // Resumos (para telas que mostram uma linha só)
  const audioSummary = audioPlans.length
    ? { action: audioPlans.some((a) => a.action === 'encode') ? 'encode' : 'copy', from: audioPlans.map((a) => a.from).join(' + '), to: audioPlans.map((a) => `${a.label}${a.primary && audioPlans.length > 1 ? ' (principal)' : ''}: ${a.to}`).join(' · ') }
    : { action: 'none', from: 'sem som', to: '—' };
  const subParts = [...subtitlePlans.map((s) => `${s.label} separada`), burnPlan ? `${langName(burnPlan.lang)} gravada na imagem` : null].filter(Boolean);
  const subtitleSummary = subParts.length
    ? { action: burnPlan ? 'burn' : 'soft', from: [...subtitlePlans.map((s) => s.from), burnPlan?.from].filter(Boolean).join(' + '), to: subParts.join(' · '), lang: subtitlePlans[0]?.lang || burnPlan?.lang || '' }
    : { action: 'none', from: 'sem legenda', to: '—' };

  return {
    mode, modeText, video: videoPlan, audios: audioPlans, subtitles: subtitlePlans, burn: burnPlan,
    audio: audioSummary, subtitle: subtitleSummary,
    videoIndex: v.index ?? 0, out, crf, preset: SPEED[cfg.speed] || 'faster', audioBitrate: cfg.audioBitrate, maxHeight: cfg.maxHeight,
    fit, oversize, estimateBytes, estimateIsGuess, limitBytes: limit,
    reason: modeText,
  };
}

/** Versão simples (sem escolha de faixas). */
function planConversion(info, flags) {
  const p = buildPlan(info, flags, {});
  return { mode: p.mode, reason: p.modeText };
}

/** Argumentos do ffmpeg para o plano. burnFile/subInput: legenda preparada para gravar na imagem. */
function conversionArgs(input, output, plan, { burnFile = null, subInput = null, subFile = null } = {}) {
  burnFile = burnFile || subFile;
  const args = ['-hide_banner', '-nostdin', '-y', '-i', input];
  if (subInput) args.push('-i', subInput); // legenda VobSub externa (.idx)
  const vIdx = plan.videoIndex ?? 0;
  if (plan.mode === 'transcode') {
    const scale = plan.out?.height && plan.out.height !== undefined ? `scale=-2:'min(${plan.out.height},ih)'` : (plan.maxHeight ? `scale=-2:'min(${plan.maxHeight},ih)'` : null);
    if (plan.burn && plan.burn.kind === 'image') {
      // Legenda em imagem (PGS/VobSub): ajusta ao tamanho do vídeo e sobrepõe
      const subRef = subInput ? '[1:0]' : `[0:${plan.burn.ref.index}]`;
      args.push('-filter_complex', `${subRef}[0:${vIdx}]scale2ref[sub][base];[base][sub]overlay=eof_action=pass:format=auto${scale ? `,${scale}` : ''},format=yuv420p[v]`, '-map', '[v]');
    } else {
      const filters = [];
      if (scale) filters.push(scale);
      if (plan.burn && burnFile) filters.push(`subtitles=${burnFile}`);
      filters.push('format=yuv420p');
      args.push('-map', `0:${vIdx}`, '-vf', filters.join(','));
    }
    args.push('-c:v', 'libx264', '-preset', plan.preset || 'faster', '-profile:v', 'high', '-level', '4.1');
    if (plan.fit) args.push('-b:v', `${plan.fit.videoKbps}k`, '-maxrate', `${Math.round(plan.fit.videoKbps * 1.5)}k`, '-bufsize', `${plan.fit.videoKbps * 2}k`);
    else args.push('-crf', String(plan.crf ?? 22));
  } else {
    args.push('-map', `0:${vIdx}`, '-c:v', 'copy');
  }
  (plan.audios || []).forEach((a, i) => {
    args.push('-map', `0:${a.index}`);
    if (a.action === 'encode') {
      args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, `${plan.audioBitrate || 160}k`, `-ac:a:${i}`, '2');
      if ((plan.audios || []).length > 1) args.push(`-ar:a:${i}`, '48000');
    }
    else args.push(`-c:a:${i}`, 'copy');
    if (a.lang) args.push(`-metadata:s:a:${i}`, `language=${a.lang}`);
    args.push(`-metadata:s:a:${i}`, `title=${a.title || a.label}`, `-disposition:a:${i}`, a.primary ? 'default' : '0');
  });
  args.push('-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', output);
  return args;
}

/** fonts.conf mínimo para gravar legendas de texto (o ffmpeg embutido não traz configuração de fontes). */
function writeFontsConf(dir) {
  const dirs = process.platform === 'win32'
    ? [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'Windows', 'Fonts')]
    : process.platform === 'darwin' ? ['/System/Library/Fonts', '/Library/Fonts', path.join(os.homedir(), 'Library', 'Fonts')]
      : ['/usr/share/fonts', '/usr/local/share/fonts', path.join(os.homedir(), '.fonts'), path.join(os.homedir(), '.local', 'share', 'fonts')];
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const xml = `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n${dirs.map((d) => `  <dir>${esc(d)}</dir>`).join('\n')}\n  <cachedir>${esc(path.join(dir, 'fc-cache'))}</cachedir>\n</fontconfig>\n`;
  const file = path.join(dir, 'fonts.conf');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, xml);
  return file;
}

/** Argumentos de entrada do ffmpeg para uma legenda de texto (externa vira UTF-8 antes). */
function subtitleSource(input, ref, workDir, n) {
  if (ref.source === 'external') {
    const ext = path.extname(ref.path).toLowerCase();
    const { text } = readSubtitleText(ref.path);
    const tmp = path.join(workDir, `origem-${n}${ext === '.vtt' ? '.vtt' : ext === '.ass' || ext === '.ssa' ? ext : '.srt'}`);
    fs.writeFileSync(tmp, text.replace(/^\uFEFF/, ''), 'utf8');
    return ['-i', tmp, '-map', '0:0'];
  }
  return ['-i', input, '-map', `0:${ref.index}`];
}

/**
 * Prepara as legendas dentro da pasta de trabalho:
 *  - separadas → legenda-N.vtt (UTF-8) para enviar ao canal;
 *  - gravada (texto) → legenda-gravada.ass para o filtro "subtitles";
 *  - gravada (imagem) → nada aqui, ou o .idx externo como segunda entrada.
 * Devolve { vtts: [{ file, lang, label }], burnFile?, subInput? }.
 */
async function prepareSubtitles(input, plan, workDir, { signal } = {}) {
  fs.mkdirSync(workDir, { recursive: true });
  const result = { vtts: [] };
  let n = 0;
  for (const s of plan.subtitles || []) {
    const out = path.join(workDir, `legenda-${n}.vtt`);
    const r = await runFfmpeg(['-hide_banner', '-nostdin', '-y', ...subtitleSource(input, s.ref, workDir, n), '-c:s', 'webvtt', out], { signal });
    n++;
    if (r.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 10) {
      throw Object.assign(new Error(`Não foi possível converter a legenda "${s.label}" para WebVTT (o arquivo pode estar vazio ou num formato não suportado).`), { friendly: true });
    }
    result.vtts.push({ file: out, lang: s.lang, label: s.label });
  }
  if (plan.burn) {
    if (plan.burn.kind === 'image') {
      if (plan.burn.ref.source === 'external') result.subInput = plan.burn.ref.path;
    } else {
      const out = path.join(workDir, 'legenda-gravada.ass');
      const r = await runFfmpeg(['-hide_banner', '-nostdin', '-y', ...subtitleSource(input, plan.burn.ref, workDir, 'g'), '-c:s', 'ass', out], { signal });
      if (r.code !== 0 || !fs.existsSync(out)) throw Object.assign(new Error('Não foi possível ler a legenda escolhida para gravar na imagem.'), { friendly: true });
      result.burnFile = 'legenda-gravada.ass'; // relativo: o ffmpeg roda dentro da pasta de trabalho
    }
  }
  return result;
}

/** Compatibilidade: uma legenda só (formato antigo). */
async function prepareSubtitle(input, choice, plan, workDir, opts) {
  const r = await prepareSubtitles(input, plan, workDir, opts);
  return { vtt: r.vtts[0]?.file, burnFile: r.burnFile, subInput: r.subInput, vtts: r.vtts };
}

/**
 * Converte com progresso: onProgress({ fraction, speed, sizeBytes, projectedBytes }).
 * maxBytes: interrompe cedo (erro com .tooBig) se o tamanho previsto passar do limite.
 */
async function convert(input, output, plan, { durationSec, onProgress, signal, workDir, burnFile, subFile, subInput, maxBytes }) {
  burnFile = burnFile || subFile;
  fs.mkdirSync(path.dirname(output), { recursive: true });
  let speed = 0;
  let size = 0;
  let tooBig = null;
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const env = plan.burn && burnFile ? { FONTCONFIG_FILE: writeFontsConf(workDir) } : undefined;
  const { code, stderr } = await runFfmpeg(conversionArgs(input, output, plan, { burnFile, subInput }), {
    signal: ac.signal, cwd: workDir, env,
    onLine: (line) => {
      const [k, val] = line.split('=');
      if (k === 'speed') speed = parseFloat(val) || speed;
      if (k === 'total_size') size = Number(val) || size;
      if ((k === 'out_time_us' || k === 'out_time_ms') && durationSec) {
        const sec = Number(val) / 1e6;
        if (Number.isFinite(sec) && sec >= 0) {
          const fraction = Math.min(1, sec / durationSec);
          const projected = fraction > 0.03 && size ? Math.round(size / fraction) : 0;
          onProgress?.({ fraction, speed, sizeBytes: size, projectedBytes: projected });
          // Taxa ajustada ao limite já está calculada: não interrompe por previsão
          if (maxBytes && !plan.fit && fraction > 0.12 && projected > maxBytes * 1.03 && !tooBig) { tooBig = projected; ac.abort(); }
        }
      }
      if (k === 'progress' && val === 'end') onProgress?.({ fraction: 1, speed, sizeBytes: size, projectedBytes: size });
    },
  }).catch((err) => {
    if (tooBig) return { code: -1, stderr: '' };
    throw err;
  }).finally(() => signal?.removeEventListener('abort', onAbort));
  if (tooBig) {
    fs.rmSync(output, { force: true });
    throw Object.assign(new Error(`TOO_BIG:${tooBig}`), { tooBig });
  }
  if (code !== 0) {
    fs.rmSync(output, { force: true });
    const last = stderr.trim().split('\n').filter((l) => !/^\s*$/.test(l)).slice(-2).join(' ').slice(0, 220);
    throw Object.assign(new Error(`A conversão falhou: ${last || `código ${code}`}`), { friendly: true });
  }
  return output;
}

/** Miniatura (até 320 px, como o Telegram exige) tirada a ~10% do vídeo. */
async function thumbnail(input, output, durationSec) {
  const at = Math.max(1, Math.min(durationSec * 0.1 || 5, 300));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const { code } = await runFfmpeg(['-hide_banner', '-nostdin', '-y', '-ss', String(at), '-i', input, '-frames:v', '1',
    '-vf', 'scale=320:320:force_original_aspect_ratio=decrease', '-q:v', '5', output]);
  return code === 0 && fs.existsSync(output) ? output : null;
}

/**
 * Converte uma imagem qualquer (jpg, png, webp, gif, bmp, avif) para JPEG de até maxSide px.
 * Devolve { width, height } da imagem original, ou null se não for uma imagem válida.
 */
async function imageToJpeg(input, output, { maxSide = 1400, quality = 3, signal } = {}) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const { code, stderr } = await runFfmpeg(['-hide_banner', '-nostdin', '-y', '-i', input, '-frames:v', '1',
    '-vf', `scale=${maxSide}:${maxSide}:force_original_aspect_ratio=decrease:flags=lanczos,format=yuvj420p`, '-q:v', String(quality), output], { signal });
  const m = /Stream #\d+:\d+[^\n]*?Video:[^\n]*?(\d{2,5})x(\d{2,5})/.exec(stderr);
  if (code !== 0 || !m || !fs.existsSync(output)) return null;
  return { width: Number(m[1]), height: Number(m[2]) };
}

/** Quantas páginas tem um PDF (lê o "/Count" da árvore de páginas; 0 se não achar). */
function pdfPageCount(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
      let max = 0;
      for (const m of buf.toString('latin1').matchAll(/\/Type\s*\/Pages[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages/g)) max = Math.max(max, Number(m[1] || m[2]));
      return max;
    } finally { fs.closeSync(fd); }
  } catch { return 0; }
}

const VIDEO_EXT = /\.(mp4|m4v|mov|mkv|avi|wmv|mpg|mpeg|ts|m2ts|webm|flv|3gp|vob|divx|ogv|rmvb|rm|asf)$/i;
const isVideoFile = (f) => VIDEO_EXT.test(f);
const isSubtitleFile = (f) => SUB_EXT.test(f);

/** Tudo o que a tela de opções precisa sobre um arquivo. */
async function analyzeFile(file) {
  const info = await probe(file);
  const isMp4 = /\.(mp4|m4v|mov)$/i.test(file) && info.formats.some((f) => /mp4|mov/.test(f));
  const faststart = isMp4 && hasFaststart(file);
  const externals = findExternalSubtitles(file);
  return {
    path: file, name: path.basename(file), size: fs.statSync(file).size, isMp4, faststart,
    externals: externals.map((e) => ({ ...e, langName: e.lang ? langName(e.lang) : 'Idioma não identificado' })),
    durationSec: info.durationSec,
    video: info.videos[0] ? { ...info.videos[0], label: `${codecName(info.videos[0].codec)} ${info.videos[0].width}×${info.videos[0].height}${info.videos[0].fps ? ` · ${info.videos[0].fps} fps` : ''}` } : null,
    audios: info.audios.map((a) => ({ index: a.index, lang: normLang(a.lang), langName: langName(a.lang), codec: a.codec, channels: a.channels, title: a.title, default: a.default, label: audioLabel(a) })),
    subtitles: info.subtitles.map((s) => ({ index: s.index, lang: normLang(s.lang), langName: langName(s.lang), codec: s.codec, kind: s.kind, forced: s.forced, default: s.default, title: s.title, label: subLabel({ ...s, source: 'embedded' }) })),
    info,
  };
}

module.exports = {
  ffmpegPath, runFfmpeg, ffmpegVersion, parseProbe, probe, mp4TopAtoms, hasFaststart,
  normLang, langName, isPortuguese, langFromFileName, findExternalSubtitles, readSubtitleText, subtitlePreview, LANG_LIST,
  normalizeChoice, defaultChoice, buildPlan, planConversion, conversionArgs, prepareSubtitles, prepareSubtitle, convert, thumbnail, writeFontsConf, imageToJpeg, pdfPageCount,
  isVideoFile, isSubtitleFile, analyzeFile, codecName, toSeconds, QUALITY, SPEED, DEFAULT_SETTINGS, subLabel, audioLabel,
};
