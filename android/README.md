# Alexandria para Android

O Alexandria de quem lê, para **celular e tablet** (Android 8 ou mais novo). O Alexandria Admin continua só no computador.

O app conecta **direto ao Telegram**, com a conta de quem lê, e busca as obras no canal privado — igual ao Alexandria do computador. Não existe servidor no meio e nenhum PC precisa ficar ligado.

## Como funciona por dentro

| Peça | O que é | Onde está |
|---|---|---|
| Parte principal | Telegram, catálogo, progresso, cópias de leitura, abertura das obras e o servidor local em `127.0.0.1`, rodando no Node embutido ([nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) 18) | `android/node-src/` (com `shared/main` e a parte principal do leitor, copiadas pelo `sync-shared.js`) |
| Telas | As mesmas do computador, num WebView, com os ajustes de toque, celular e tablet | `reader/src/renderer/` + `android/web/` (`api.js`, `android.css`) |
| App | Abre o Node, mostra as telas, cuida das barras do sistema, da tela cheia e do botão voltar | `android/app/src/main/java/.../MainActivity.kt`, `NodeRuntime.kt` |

- O Node serve as telas em `/<código>/src/web/`, as chamadas em `/<código>/api/rpc/<nome>` e os avisos em `/<código>/api/events` (Server-Sent Events). `android/web/api.js` recria o `window.api` do `preload.js` por cima disso.
- O código das URLs muda a cada abertura e só o app conhece. A chave que cifra a sessão do Telegram fica no Keystore do Android (`SecretKey.kt`).
- As HQs e os e-books abertos ficam guardados no aparelho (com limite, em **Configurações › Armazenamento**) e abrem sem internet; os PDFs abrem por trechos, direto do canal.
- **Minhas obras** (em Minha estante): a pessoa adiciona as próprias HQs e livros, que vão para um canal privado só dela e aparecem também no computador (`shared/main/shelf.js`, o mesmo do leitor de desktop). No Android o arquivo escolhido é copiado para o app (`files/data/estante/recebidos`) enquanto é enviado, e apagado em seguida.
- O progresso de leitura fica no aparelho e segue para os outros aparelhos da mesma conta (o computador, outro celular): o app o guarda num canal privado só da pessoa, "Alexandria · Leitura", criado por ele (`shared/main/progress-sync.js`, o mesmo do leitor de desktop). Grava ao fechar a obra, ao sair do app e, lendo, no máximo a cada dois minutos; confere o que veio dos outros ao abrir e ao voltar para o app. Sem internet, fica no aparelho e segue quando a conexão voltar.
- O app se atualiza por ele mesmo, sem loja (veja **Atualização**, mais abaixo): a conta, o progresso e as cópias de leitura continuam.

O que existe no computador e **não** existe no Android: baixar obras para uma pasta e enviar ao Kindle.

### Pedidos

Em Minha estante › Pedidos dá para pedir uma obra a quem cuida do acervo, como no leitor de desktop (`shared/main/requests-client.js`): o pedido vai por mensagem do Telegram, da conta de quem lê para o @usuário que o Admin deixou numa nota no canal. A busca de livros roda no núcleo do app (as telas não carregam nada da internet).

### Ler pela internet e ler offline

- **HQ em CBZ abre por streaming:** o app lê só o índice do arquivo e busca cada página quando ela é pedida (mais quatro à frente). Nada do arquivo inteiro é baixado (`shared/main/remote-zip.js`). PDF já funcionava assim. EPUB é baixado inteiro (é pequeno).
- **CBR, CB7 e CBT são baixados inteiros antes de abrir.** Foi testado tirar páginas de um arquivo ainda pela metade: o RAR recusa abrir e o 7z não lista nada (o índice dele fica no fim e as páginas costumam estar num bloco só). Não dá para fazer streaming desses formatos.
- **Baixar para ler offline** (`shared/main/offline.js`): na página da obra, "Baixar para ler offline"; na da série, "Baixar a série". O que foi baixado aparece em Minha estante › "No aparelho", com o tamanho, e ganha uma marca na capa. Fica até a pessoa usar "Remover do aparelho", que apaga só a cópia: a obra continua na biblioteca. Essas cópias não entram no limite das cópias de leitura nem saem em "Apagar cópias de leitura". A lista fica em `offline.json`, na pasta de dados.

## Atualização

Como no computador: ao abrir (e a cada 6 horas, ou em **Configurações › Aparência**, "Verificar agora") o app confere no GitHub se saiu versão. Se saiu, pergunta, baixa o APK com o andamento na tela (dá para cancelar ou continuar usando o app) e, no fim, chama a **tela de instalação do Android**. O Android não deixa um app se substituir em silêncio, então a pessoa confirma ali com um toque; depois o app reabre na versão nova.

| Peça | O que faz | Onde está |
|---|---|---|
| Conferir e baixar | Lê a última versão publicada (`api.github.com/repos/…/releases/latest`), só aceita o arquivo `Alexandria-<versão>-android.apk` vindo do próprio repositório e confere o tamanho e a assinatura de conferência (SHA-256) que o GitHub publica | `android/node-src/apk-updater.js` |
| Instalar | Confere de novo o arquivo (o mesmo app, mais novo, com a mesma assinatura) e abre a tela de instalação do sistema | `MainActivity.kt` (`installUpdate`), `AndroidManifest.xml` (`REQUEST_INSTALL_PACKAGES`, `FileProvider`) |
| Telas | As mesmas do computador, com os textos do Android | `shared/renderer/update.js`, ponte em `android/web/api.js` |

- **Primeira vez:** o Android pede que a pessoa permita ao Alexandria instalar as atualizações dele ("Instalar apps desconhecidos"). A janela explica, abre a tela dessa permissão e, na volta, a instalação continua sozinha.
- **Google Play Protect:** numa versão que ele ainda não viu, o Android pode mostrar "Verificação do app recomendada". É uma tela do Google, igual à de quem instala o APK à mão: "Verificar app" (envia o app ao Google e leva alguns segundos) ou, em "Mais detalhes", "Instalar sem verificar".
- **"Mais tarde":** a versão baixada fica guardada (`files/data/atualizacao`) e não é baixada de novo; o aviso continua na tela. Depois de instalada, o arquivo é apagado. Download cancelado ou com erro não deixa nada no aparelho.
- **APK de teste:** não se atualiza com a versão publicada (é outro app para o Android, com outra assinatura) e, sozinho, não procura atualizações. Para testar o caminho inteiro nele, um servidor do computador faz o papel do GitHub: sirva um `latest.json` no formato da API (`tag_name` e `assets` com `name`, `size`, `digest` e `browser_download_url`) e o APK de teste de uma versão maior, e abra o app com `--es updateFeed http://10.0.2.2:<porta>/` (o endereço do computador visto pelo emulador). Só são aceitos endereços do próprio computador.

## Telas pequenas

`small.css` só rearruma as peças que já existem (nenhuma cor, letra ou peça nova):

| Largura da tela | Aparelho | Arrumação |
|---|---|---|
| até 640 | celular em pé | uma coluna, menu embaixo, três capas por linha |
| 641 a 1059 | celular deitado, tablet em pé | menu embaixo, peças lado a lado quando cabem |
| 1060 ou mais | tablet deitado | o mesmo desenho do computador |

No leitor: a página acompanha o dedo ao deslizar para o lado (soltando depois de um pedaço da tela, ou num gesto rápido, ela vira; senão volta), dois dedos aproximam e afastam no ponto tocado, dois toques seguidos no meio dão zoom e voltam ao normal, tocar nas bordas vira a página, tocar no meio mostra ou esconde as barras, e o botão voltar do Android fecha a obra.

Os tamanhos de toque (`touch.css`) e a arrumação em telas pequenas (`small.css`) ficam em `reader/src/renderer` e são os mesmos do visualizador do servidor (`/ler/`); `android.css` guarda só o que é do app.

## Desenvolver as telas no computador

```bash
npm run android
```

Abre a mesma parte principal com o Node do computador e o canal de demonstração (`demo-data/`, gerado por `npm run demo:data`). As telas ficam em `http://localhost:8490/dev/src/web/index.html`: use o modo de celular ou tablet do navegador.

Os testes do núcleo rodam com `npm test` (ou só eles: `node --test "android/test/*.test.js"`).

## Gerar o APK

Precisa de: Node 22, Android Studio (com o SDK, o NDK e o CMake) e as dependências do projeto (`npm run setup` na raiz).

```bash
npm run android:apk
```

Isso baixa o nodejs-mobile (uma vez, ~170 MB, em `android/app/libnode/`), empacota a parte principal e as telas em `android/app/src/main/assets/nodejs-project/` e roda o Gradle. O APK de teste sai em `android/app/build/outputs/apk/debug/Alexandria-<versão>-android-teste.apk` e instala **ao lado** do Alexandria de verdade (nome "Alexandria (teste)").

Também dá para abrir a pasta `android/` no Android Studio depois de rodar `node scripts/android-build.js` (sem `--apk`) uma vez.

> **Neste PC (Windows):** o Java só consegue abrir as conexões internas do Gradle com a variável
> `JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=C:\gtmp` (crie a pasta `C:\gtmp`). Sem ela, o Gradle pode falhar com
> "Unable to establish loopback connection".

### APK assinado (para instalar de verdade)

```bash
npm run android:release
```

Usa a chave de `android/keystore.properties` (fora do git):

```properties
storeFile=keystore/alexandria-release.jks
storePassword=...
keyAlias=alexandria
keyPassword=...
```

**Guarde uma cópia da chave (`android/keystore/alexandria-release.jks`) e das senhas fora do PC.** Sem a mesma chave, um APK novo não instala por cima do antigo: seria preciso desinstalar (e perder a conta, o progresso e as cópias de leitura).

### APK na release do GitHub

O workflow **Release** (Actions → Release → Run workflow) gera o `Alexandria-<versão>-android.apk` junto com os instaladores e o anexa à release. Para isso a chave fica nos segredos do repositório (Settings → Secrets and variables → Actions → New repository secret):

| Segredo | Valor |
|---|---|
| `ALEXANDRIA_KEYSTORE_BASE64` | o arquivo `.jks` convertido em base64 (uma linha só) |
| `ALEXANDRIA_KEYSTORE_PASSWORD` | a senha do arquivo `.jks` |
| `ALEXANDRIA_KEY_ALIAS` | o apelido da chave dentro dele |
| `ALEXANDRIA_KEY_PASSWORD` | a senha da chave |

Sem os quatro, a release sai sem o APK e o job avisa. Pode ser a mesma chave de outro app seu.

## Testar sem conta do Telegram (modo demonstração)

O APK de teste aceita o mesmo canal de demonstração do computador:

```bash
adb push demo-data/channel /data/local/tmp/alx-demo/channel
adb shell "chmod -R a+rX /data/local/tmp/alx-demo; run-as io.github.luiscriativo.alexandria.teste sh -c 'mkdir -p files/demo-data && cp -r /data/local/tmp/alx-demo/channel files/demo-data/'; rm -rf /data/local/tmp/alx-demo"
adb shell am start -n io.github.luiscriativo.alexandria.teste/io.github.luiscriativo.alexandria.MainActivity --es demo /data/data/io.github.luiscriativo.alexandria.teste/files/demo-data
```

(O canal vai para a pasta interna do app: no Android atual, o app não lê o que o `adb` grava em `/sdcard/Android/data`.) No login de demonstração, o código do telefone é `12345`.

Logs: `adb logcat -s Alexandria AlexandriaNode AlexandriaWeb`.

## Limitações conhecidas

- **WebView antigo:** as telas usam CSS e JavaScript modernos (`color-mix`, `:has`, o PDF.js 6). Aparelhos com o WebView muito desatualizado podem mostrar as telas erradas ou não abrir PDFs: atualize o "Android System WebView" pela loja.
- **Entrar pelo QR code** exige um segundo aparelho com o Telegram para ler o código; no celular, o app abre direto em "Número de telefone".
