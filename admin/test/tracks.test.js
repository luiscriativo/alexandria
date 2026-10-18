const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const m = require('../src/main/media');

// Saída real do ffmpeg para um MKV com dois áudios, legenda embutida e capa anexada
const MKV = `Input #0, matroska,webm, from 'Filme.mkv':
  Metadata:
    title           : Filme
  Duration: 01:30:00.00, start: 0.000000, bitrate: 2500 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(tv, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 23.98 fps, 23.98 tbr, 1k tbn (default)
  Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 448 kb/s (default)
    Metadata:
      title           : English 5.1
  Stream #0:2(por): Audio: aac (LC), 48000 Hz, stereo, fltp
    Metadata:
      title           : Dublado
  Stream #0:3(por): Subtitle: subrip (srt)
    Metadata:
      title           : Português
  Stream #0:4(eng): Subtitle: hdmv_pgs_subtitle (pgssub), 1920x1080
  Stream #0:5(por): Subtitle: subrip (srt) (forced)
  Stream #0:6: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x900, 90k tbr, 90k tbn (attached pic)`;

test('lê todas as faixas: idioma, título, canais, tipo de legenda, capa anexada', () => {
  const info = m.parseProbe(MKV);
  assert.equal(info.videos.length, 1, 'a capa anexada não conta como vídeo');
  assert.equal(info.audios.length, 2);
  assert.deepEqual(info.audios.map((a) => [a.index, a.lang, a.title, a.channels, a.default]), [[1, 'eng', 'English 5.1', 6, true], [2, 'por', 'Dublado', 2, false]]);
  assert.deepEqual(info.subtitles.map((s) => [s.index, s.kind, s.forced, s.title]), [[3, 'text', false, 'Português'], [4, 'image', false, ''], [5, 'text', true, '']]);
  assert.equal(info.video.width, 1920);
  assert.equal(info.video.fps, 23.98);
});

test('idiomas: códigos e nomes de arquivo', () => {
  assert.equal(m.normLang('pt-BR'), 'por');
  assert.equal(m.normLang('pob'), 'por');
  assert.equal(m.normLang('ENG'), 'eng');
  assert.equal(m.normLang('und'), '');
  assert.equal(m.langName('fre'), 'Francês');
  assert.equal(m.langFromFileName('Filme (1950).pt-BR.srt'), 'por');
  assert.equal(m.langFromFileName('Filme_eng.srt'), 'eng');
  assert.equal(m.langFromFileName('Filme [Portugues].srt'), 'por');
  assert.equal(m.langFromFileName('Filme.srt'), '');
});

test('escolha automática: dublado como principal + original, legenda em português', () => {
  const info = m.parseProbe(MKV);
  const auto = m.defaultChoice(info, []);
  assert.deepEqual(auto.audios, [2, 1], 'português dublado primeiro, inglês original como opção');
  assert.deepEqual(auto.subtitles, [{ source: 'embedded', index: 3 }, { source: 'embedded', index: 5 }], 'legenda em português (para o original) + a forçada');
  assert.equal(auto.burn, null);
  const only = m.defaultChoice(info, [], { audioLangs: ['eng'], subtitleLangs: ['por'] });
  assert.deepEqual(only.audios, [1]);
  assert.deepEqual(only.subtitles, [{ source: 'embedded', index: 3 }], 'prefere a legenda de texto, não a forçada');
  const ext = [{ path: '/x/Filme.pt-BR.srt', name: 'Filme.pt-BR.srt', lang: 'por', kind: 'text' }];
  assert.deepEqual(m.defaultChoice(info, ext, { audioLangs: ['eng'], subtitleLangs: ['por'], subtitleSource: 'external' }).subtitles, [{ source: 'external', path: '/x/Filme.pt-BR.srt' }]);
  assert.deepEqual(m.defaultChoice(info, [], { subtitleLangs: [] }).subtitles, [], 'pediu sem legenda');
  const noLang = m.defaultChoice(info, [], { audioLangs: ['jpn'] });
  assert.deepEqual(noLang.audios, [1]);
  assert.match(noLang.notes[0], /Sem áudio em Japonês/);
  // Formato antigo continua aceito
  assert.deepEqual(m.normalizeChoice({ audio: 2, subtitle: { source: 'embedded', index: 3 }, subMode: 'burn' }), { audios: [2], subtitles: [], burn: { source: 'embedded', index: 3 }, forceTranscode: false, notes: [] });
});

test('legenda em imagem: não vai separada; gravada exige reconverter', () => {
  const info = m.parseProbe(MKV);
  const c = m.defaultChoice(info, [], { audioLangs: ['eng'], subtitleLangs: ['eng'] });
  assert.deepEqual(c.subtitles, []);
  assert.match(c.notes.join(' '), /só dá para gravá-la na imagem/);
  const plan = m.buildPlan(info, { isMp4: false }, { audios: [1], burn: { source: 'embedded', index: 4 } }, { maxHeight: 720 });
  assert.equal(plan.mode, 'transcode');
  assert.equal(plan.burn.kind, 'image');
  assert.equal(plan.out.height, 720);
  const args = m.conversionArgs('in.mkv', 'out.mp4', plan).join(' ');
  assert.match(args, /\[0:4\]\[0:0\]scale2ref/);
  assert.match(args, /-map 0:1/);
});

test('plano com dois áudios: todas no mesmo formato, principal marcada', () => {
  const info = m.parseProbe(MKV);
  const plan = m.buildPlan(info, { isMp4: false }, { audios: [2, 1], subtitles: [{ source: 'embedded', index: 3 }] }, { audioBitrate: 192 });
  assert.equal(plan.mode, 'audio');
  assert.equal(plan.video.action, 'copy');
  // AC-3 5.1 precisa virar AAC; a AAC estéreo também é refeita para as duas ficarem iguais
  assert.deepEqual(plan.audios.map((a) => [a.index, a.action, a.primary]), [[2, 'encode', true], [1, 'encode', false]]);
  assert.match(plan.audios[0].reason, /mesmo formato/);
  assert.equal(plan.audios[1].to, 'AAC estéreo 192 kbps');
  assert.equal(plan.subtitles.length, 1);
  const args = m.conversionArgs('in.mkv', 'out.mp4', plan).join(' ');
  assert.match(args, /-map 0:0 -c:v copy -map 0:2 -c:a:0 aac -b:a:0 192k -ac:a:0 2 -ar:a:0 48000 -metadata:s:a:0 language=por .*-disposition:a:0 default -map 0:1 -c:a:1 aac -b:a:1 192k -ac:a:1 2 -ar:a:1 48000 -metadata:s:a:1 language=eng .*-disposition:a:1 0/);
  assert.match(args, / -sn /, 'legendas não vão dentro do MP4');
  assert.match(args, /\+faststart/);
  // Uma faixa só (AAC estéreo): copiada
  const one = m.buildPlan(info, { isMp4: false }, { audios: [2] });
  assert.equal(one.mode, 'remux');
  assert.equal(one.audios[0].action, 'copy');
  // Duas faixas já iguais (AAC estéreo 48 kHz): copiadas
  const same = m.parseProbe(MKV.replace('ac3, 48000 Hz, 5.1(side), fltp, 448 kb/s', 'aac (LC), 48000 Hz, stereo, fltp, 128 kb/s'));
  assert.deepEqual(m.buildPlan(same, { isMp4: false }, { audios: [2, 1] }).audios.map((a) => a.action), ['copy', 'copy']);
  const forced = m.buildPlan(info, { isMp4: false }, { audios: [2], forceTranscode: true }, { quality: 'small', maxHeight: 480 });
  assert.equal(forced.mode, 'transcode');
  assert.match(forced.video.to, /854×480 · CRF 25/);
});

test('limite do Telegram: reduz a taxa (e a resolução se precisar) para caber', () => {
  const film = m.parseProbe(`Input #0, matroska,webm, from 'x.mkv':
  Duration: 02:00:00.00, start: 0.000000, bitrate: 12500 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(progressive), 1920x1080, 12000 kb/s, 23.98 fps
  Stream #0:1(por): Audio: aac (LC), 48000 Hz, stereo, fltp, 192 kb/s (default)
  Stream #0:2(eng): Audio: dts (DTS), 48000 Hz, 5.1(side), fltp, 1509 kb/s`);
  const GB2 = 2000 * 1024 ** 2;
  const p2 = m.buildPlan(film, { isMp4: false }, { audios: [1, 2] }, { limitBytes: GB2 });
  assert.equal(p2.mode, 'transcode');
  assert.equal(p2.oversize.action, 'fit');
  assert.equal(p2.out.height, 720, 'em 2 GB a imagem fica melhor em 720p');
  assert.ok(p2.estimateBytes < GB2, 'cabe');
  assert.ok(m.conversionArgs('a', 'b', p2).includes(`${p2.fit.videoKbps}k`), 'usa taxa fixa, não CRF');
  const p4 = m.buildPlan(film, { isMp4: false }, { audios: [1, 2] }, { limitBytes: 2 * GB2 });
  assert.equal(p4.out.height, 1080, 'em 4 GB mantém 1080p');
  assert.equal(m.buildPlan(film, { isMp4: false }, { audios: [1, 2] }, { limitBytes: GB2, oversize: 'ask' }).oversize.action, 'stop');
  const tooLong = m.parseProbe(`Input #0, matroska,webm, from 'x.mkv':
  Duration: 300:00:00.00, start: 0.000000, bitrate: 1000 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(progressive), 640x480, 800 kb/s, 25 fps
  Stream #0:1(por): Audio: aac (LC), 48000 Hz, stereo, fltp, 128 kb/s (default)`);
  assert.equal(m.buildPlan(tooLong, { isMp4: false }, {}, { limitBytes: GB2 }).oversize.action, 'impossible');
  // Cabe com folga: nada muda
  assert.equal(m.buildPlan(film, { isMp4: false }, { audios: [1] }, { limitBytes: 100 * GB2 }).oversize, null);
});

test('MP4 pronto com uma faixa só vai como está; com duas faixas de áudio é reorganizado', () => {
  const single = m.parseProbe(`Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':
  Duration: 00:10:00.00, start: 0.000000, bitrate: 1000 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 640x480, 900 kb/s, 25 fps
  Stream #0:1[0x2](por): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 96 kb/s (default)`);
  assert.equal(m.buildPlan(single, { isMp4: true, faststart: true }, {}).mode, 'ok');
  assert.equal(m.buildPlan(single, { isMp4: true, faststart: false }, {}).mode, 'remux');
});

test('legendas externas: acha ao lado do vídeo e lê Windows-1252 e UTF-8', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telinha-sub-'));
  fs.writeFileSync(path.join(dir, 'Filme.mkv'), '');
  fs.writeFileSync(path.join(dir, 'Filme.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi\n');
  fs.writeFileSync(path.join(dir, 'Filme.pt-BR.srt'), Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nOl\xe1, cora\xe7\xe3o\n', 'latin1'));
  fs.writeFileSync(path.join(dir, 'Outro.mkv'), '');
  fs.writeFileSync(path.join(dir, 'Outro.srt'), 'x');
  const subs = m.findExternalSubtitles(path.join(dir, 'Filme.mkv'));
  assert.deepEqual(subs.map((s) => [s.name, s.lang]), [['Filme.pt-BR.srt', 'por'], ['Filme.en.srt', 'eng']], 'português primeiro, sem a legenda do outro vídeo');
  const latin = m.readSubtitleText(path.join(dir, 'Filme.pt-BR.srt'));
  assert.equal(latin.encoding, 'Windows-1252');
  assert.match(latin.text, /Olá, coração/);
  fs.writeFileSync(path.join(dir, 'utf8.srt'), '﻿Áção');
  assert.deepEqual(m.readSubtitleText(path.join(dir, 'utf8.srt')), { text: 'Áção', encoding: 'UTF-8' });
});

test('legenda externa única sem idioma no nome: supõe português e entra no automático', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telinha-sub-'));
  for (const n of ['01', '02']) {
    fs.writeFileSync(path.join(dir, `The.Originals.S05E${n}.REPACK.720p.AMZN.WEB-DL.DDP5.1.H264-NTG.Dual.AndersonDJ.mkv`), '');
    fs.writeFileSync(path.join(dir, `The.Originals.S05E${n}.REPACK.720p.AMZN.WEB-DL.DDP5.1.H264-NTG.Dual.AndersonDJ.srt`), 'x');
  }
  const subs = m.findExternalSubtitles(path.join(dir, 'The.Originals.S05E01.REPACK.720p.AMZN.WEB-DL.DDP5.1.H264-NTG.Dual.AndersonDJ.mkv'));
  assert.deepEqual(subs.map((s) => [s.name, s.lang, !!s.langGuessed]), [['The.Originals.S05E01.REPACK.720p.AMZN.WEB-DL.DDP5.1.H264-NTG.Dual.AndersonDJ.srt', 'por', true]]);
  const dual = m.parseProbe(`Input #0, matroska,webm, from 'x.mkv':
  Duration: 00:42:08.00, start: 0.000000, bitrate: 3000 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(progressive), 1280x720, 23.98 fps
  Stream #0:1(por): Audio: eac3, 48000 Hz, 5.1(side), fltp, 640 kb/s (default)
  Stream #0:2(eng): Audio: eac3, 48000 Hz, 5.1(side), fltp, 640 kb/s`);
  assert.deepEqual(m.defaultChoice(dual, subs).subtitles, [{ source: 'external', path: subs[0].path }]);

  // Duas legendas sem idioma: não supõe nada, mas dá para escolher "idioma não identificado"
  fs.writeFileSync(path.join(dir, 'The.Originals.S05E01.REPACK.720p.AMZN.WEB-DL.DDP5.1.H264-NTG.Dual.AndersonDJ.forced.srt'), 'x');
  const two = m.findExternalSubtitles(path.join(dir, 'The.Originals.S05E01.REPACK.720p.AMZN.WEB-DL.DDP5.1.H264-NTG.Dual.AndersonDJ.mkv'));
  assert.ok(two.every((s) => !s.lang && !s.langGuessed));
  assert.deepEqual(m.defaultChoice(dual, two).subtitles, []);
  assert.equal(m.defaultChoice(dual, two, { subtitleLangs: [''] }).subtitles.length, 1);
});
