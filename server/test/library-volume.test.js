// Guarda da biblioteca (o HD): a marca, os estados e o que cada ação pode ou não gravar.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../../scripts/test-tmp');
const { LibraryVolume, mountOf, MARKER, SUBDIRS } = require('../src/main/library-volume');

/** Uma biblioteca numa pasta temporária; `settings` faz o papel das configurações do servidor. */
function setup({ dir = tmpDir('alexandria-hd-'), settings = { id: null }, ...extra } = {}) {
  const vol = new LibraryVolume({ dir, getId: () => settings.id, setId: (id) => { settings.id = id; }, appVersion: '9.9.9', inContainer: false, ...extra });
  return { dir, settings, vol };
}
const listing = (dir) => fs.readdirSync(dir).sort();

test('pasta vazia: nada é gravado até mandar preparar; depois ficam a marca e as pastas', () => {
  const { dir, settings, vol } = setup();
  const st = vol.inspect();
  assert.equal(st.state, 'unset');
  assert.equal(st.items, 0);
  assert.equal(st.writable, false);
  assert.deepEqual(listing(dir), [], 'conferir não cria nada');
  assert.throws(() => vol.assertWritable(), /ainda não foi preparada/);
  assert.equal(vol.tmpDir(), null);

  const ok = vol.init();
  assert.equal(ok.state, 'ok');
  assert.equal(ok.writable, true);
  assert.ok(settings.id && settings.id === ok.markerId);
  assert.deepEqual(listing(dir), [MARKER, ...SUBDIRS].sort());
  const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
  assert.equal(marker.app, 'alexandria');
  assert.equal(marker.createdBy, '9.9.9');
  assert.equal(vol.assertWritable().state, 'ok');
  assert.equal(vol.tmpDir(), path.join(dir, '.tmp'));
  assert.deepEqual(fs.readdirSync(path.join(dir, '.tmp')), [], 'o arquivo de teste de escrita não fica para trás');
  assert.throws(() => vol.init(), /não está pronta para ser preparada/);
});

test('pasta que já tem arquivos: pede confirmação e não mexe neles', () => {
  const { dir, vol } = setup();
  fs.writeFileSync(path.join(dir, 'fotos.zip'), 'x');
  fs.mkdirSync(path.join(dir, 'Filmes'));
  assert.equal(vol.inspect().items, 2);
  assert.throws(() => vol.init(), /já tem 2 itens/);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);
  assert.equal(vol.init({ confirmNotEmpty: true }).state, 'ok');
  assert.equal(fs.readFileSync(path.join(dir, 'fotos.zip'), 'utf8'), 'x');
  assert.equal(vol.inspect().items, 2, 'as pastas da biblioteca não contam como itens de fora');
});

test('HD desligado: a marca some → nada é gravado; quando volta, a biblioteca volta sozinha', () => {
  const { dir, vol } = setup();
  vol.init();
  const seen = [];
  vol.on('status', (s) => seen.push(s.state));
  // O HD sai: a pasta continua existindo (vazia, no disco do sistema), sem a marca
  const away = `${dir}-fora`;
  fs.renameSync(dir, away);
  fs.mkdirSync(dir);
  const gone = vol.inspect();
  assert.equal(gone.state, 'missing');
  assert.equal(gone.writable, false);
  assert.equal(vol.isWritable(), false);
  assert.throws(() => vol.assertWritable(), /HD da biblioteca não foi encontrado/);
  assert.equal(vol.tmpDir(), null);
  assert.throws(() => vol.init(), /não está pronta/, 'não prepara uma biblioteca nova por cima da que sumiu');
  assert.equal(vol.prepare(), false);
  assert.deepEqual(listing(dir), [], 'nada foi escrito na pasta vazia');
  // O HD volta
  fs.rmdirSync(dir);
  fs.renameSync(away, dir);
  assert.equal(vol.inspect().state, 'ok');
  assert.deepEqual(seen, ['missing', 'ok']);
});

test('espaço livre oscilando não vira aviso: só quando a situação muda ou o espaço anda de verdade', () => {
  const { vol } = setup();
  vol.init();
  // Um disco em uso: o espaço livre muda um pouco a cada conferência
  let free = 50 * 1024 ** 3;
  vol._space = () => ({ total: 100 * 1024 ** 3, free });
  vol.inspect();
  const seen = [];
  vol.on('status', (s) => seen.push([s.state, s.free]));
  for (let i = 0; i < 5; i++) { free -= 4096 * (i + 1); vol.inspect({ writeTest: i % 2 === 0 }); }
  assert.deepEqual(seen, [], 'alguns KB a menos não avisam ninguém');
  assert.equal(vol.current().free, free, 'mas quem pergunta recebe o número atual');
  // Chegou uma obra grande: a tela precisa do espaço novo
  free -= 300 * 1024 ** 2;
  vol.inspect();
  assert.deepEqual(seen, [['ok', free]]);
  // Várias mudanças pequenas somadas também contam, a partir do último aviso
  for (let i = 0; i < 4; i++) { free -= 30 * 1024 ** 2; vol.inspect(); }
  assert.equal(seen.length, 2);
  assert.equal(seen[1][1], free);
});

test('a pasta deixou de existir (ou não pode ser lida): estado próprio, com a explicação', () => {
  const { dir, vol } = setup();
  vol.init();
  fs.rmSync(dir, { recursive: true, force: true });
  const st = vol.inspect();
  assert.equal(st.state, 'unreachable');
  assert.match(st.error, /não existe/);
  assert.throws(() => vol.assertWritable(), /não existe/);
});

test('app reinstalado: a biblioteca que já está no HD é encontrada e pode ser usada', () => {
  const first = setup();
  first.vol.init();
  const id = first.settings.id;
  // Configurações novas (sem biblioteca), o mesmo HD
  const again = setup({ dir: first.dir });
  const st = again.vol.inspect();
  assert.equal(st.state, 'found');
  assert.equal(st.markerId, id);
  assert.ok(st.createdAt);
  assert.throws(() => again.vol.init(), /não está pronta/, 'não cria outra marca por cima');
  assert.equal(again.vol.adopt().state, 'ok');
  assert.equal(again.settings.id, id);
});

test('outro HD ligado: avisa, só troca com confirmação, e dá para esquecer a biblioteca anterior', () => {
  const a = setup();
  a.vol.init();
  const b = setup();
  b.vol.init();
  // O servidor da biblioteca A passa a ver a pasta do HD B
  const vol = new LibraryVolume({ dir: b.dir, getId: () => a.settings.id, setId: (id) => { a.settings.id = id; }, inContainer: false });
  assert.equal(vol.inspect().state, 'different');
  assert.throws(() => vol.assertWritable(), /outra biblioteca/);
  assert.throws(() => vol.adopt(), /Confirme a troca/);
  assert.equal(vol.adopt({ confirm: true }).state, 'ok');
  assert.equal(a.settings.id, b.settings.id);
  assert.throws(() => vol.forget(), /em uso/, 'biblioteca ligada não pode ser esquecida');
  // HD sumiu e a pessoa quer começar outra biblioteca na pasta vazia
  const c = setup();
  c.vol.init();
  fs.rmSync(path.join(c.dir, MARKER));
  assert.equal(c.vol.inspect().state, 'missing');
  assert.equal(c.vol.forget().state, 'unset');
  assert.equal(c.settings.id, null);
});

test('marca ilegível: nada é gravado; refazer usa o código das configurações', () => {
  const { dir, settings, vol } = setup();
  vol.init();
  const id = settings.id;
  fs.writeFileSync(path.join(dir, MARKER), '{ isto não é json');
  assert.equal(vol.inspect().state, 'damaged');
  assert.throws(() => vol.assertWritable(), /ilegível/);
  assert.equal(vol.repair().state, 'ok');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')).id, id);
  // Um arquivo com esse nome que não é do Alexandria também não vale como marca
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ app: 'outro', id: 'x' }));
  assert.equal(vol.inspect().state, 'damaged');
  assert.throws(() => setup({ dir, settings: { id: null } }).vol.repair(), /não precisa ser refeita/);
});

test('ao ligar: os temporários que sobraram são apagados (só numa biblioteca com a marca certa)', () => {
  const { dir, vol } = setup();
  vol.init();
  fs.mkdirSync(path.join(dir, '.tmp', 'extracao-antiga'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.tmp', 'extracao-antiga', 'p1.jpg'), 'x');
  fs.writeFileSync(path.join(dir, '.tmp', 'capa.part'), 'x');
  fs.writeFileSync(path.join(dir, 'acervo', 'obra.cbz'), 'obra');
  fs.rmSync(path.join(dir, 'lixeira'), { recursive: true });
  assert.equal(vol.prepare(), true);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.tmp')), []);
  assert.ok(fs.existsSync(path.join(dir, 'lixeira')), 'pasta que faltava é recriada');
  assert.equal(fs.readFileSync(path.join(dir, 'acervo', 'obra.cbz'), 'utf8'), 'obra', 'o acervo não é tocado');
  // Sem a marca, não apaga nada
  const other = setup();
  fs.mkdirSync(path.join(other.dir, '.tmp'));
  fs.writeFileSync(path.join(other.dir, '.tmp', 'nao-e-meu.txt'), 'x');
  assert.equal(other.vol.prepare(), false);
  assert.ok(fs.existsSync(path.join(other.dir, '.tmp', 'nao-e-meu.txt')));
});

test('a conferência periódica não grava no HD (reaproveita o último teste de escrita)', () => {
  const { dir, vol } = setup();
  vol.init();
  const tmp = path.join(dir, '.tmp');
  const before = fs.statSync(tmp).mtimeMs;
  const writes = [];
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (...a) => { writes.push(String(a[0])); return realWrite(...a); };
  try {
    assert.equal(vol.inspect({ writeTest: false }).state, 'ok');
    assert.equal(vol.inspect({ writeTest: false }).writable, true);
    assert.deepEqual(writes, []);
    vol.inspect();
    assert.equal(writes.length, 1, 'a conferência completa testa a escrita');
  } finally { fs.writeFileSync = realWrite; }
  assert.ok(fs.statSync(tmp).mtimeMs >= before);
});

test('dentro do container sem pasta do Zima ligada: recusa preparar (os dados sumiriam ao atualizar)', () => {
  const dir = tmpDir('alexandria-hd-');
  const settings = { id: null };
  const vol = new LibraryVolume({ dir, getId: () => settings.id, setId: (id) => { settings.id = id; }, inContainer: true });
  const st = vol.inspect();
  if (process.platform !== 'linux') { assert.equal(st.onContainerDisk, false); return; } // só dá para medir no Linux
  if (!st.onContainerDisk) return; // a Temp está em outro disco que não o da raiz: não há o que testar aqui
  assert.throws(() => vol.init(), /Nenhuma pasta do Zima/);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);
});

test('em que disco está a pasta: a montagem mais específica de /proc/self/mountinfo', () => {
  const info = [
    '1245 1100 0:201 / / rw,relatime master:412 - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l/AAA',
    '1250 1245 0:205 / /proc rw,nosuid - proc proc rw',
    '1300 1245 8:1 /AppData/alexandria/config /config rw,relatime - ext4 /dev/sda1 rw',
    '1301 1245 8:17 /Alexandria /biblioteca rw,relatime - exfat /dev/sdb1 rw,uid=0,gid=0',
    '1302 1245 8:33 / /mnt/HD\\040Externo rw - fuseblk /dev/sdc1 rw',
  ].join('\n');
  assert.deepEqual(mountOf('/biblioteca', info), { point: '/biblioteca', fsType: 'exfat', source: '/dev/sdb1' });
  assert.deepEqual(mountOf('/biblioteca/acervo/HQs', info), { point: '/biblioteca', fsType: 'exfat', source: '/dev/sdb1' });
  assert.equal(mountOf('/bibliotecas', info).point, '/', 'prefixo parecido não é a mesma pasta');
  assert.equal(mountOf('/config', info).source, '/dev/sda1');
  assert.deepEqual(mountOf('/mnt/HD Externo/x', info), { point: '/mnt/HD Externo', fsType: 'fuseblk', source: '/dev/sdc1' });
  assert.equal(mountOf('/qualquer', ''), null);
});
