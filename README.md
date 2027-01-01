<div align="center">
<img src="docs/icon-256.png" width="96" alt="Alexandria" />

# Alexandria
**Sua biblioteca de HQs antigas e livros, num canal privado do Telegram.**
*Gibis, álbuns, mangás, revistas e livros em CBZ, CBR, PDF, EPUB e mais — o Admin cataloga cada obra (série, número, autores, capa) e o Alexandria mostra o acervo arrumado, lê tudo ali dentro e lembra onde você parou.*

[![Release](https://img.shields.io/github/v/release/luiscriativo/alexandria?style=flat-square&color=black)](https://github.com/luiscriativo/alexandria/releases/latest)
[![Licença](https://img.shields.io/badge/licen%C3%A7a-MIT-black?style=flat-square)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-44-black?style=flat-square&logo=electron)](https://www.electronjs.org/)
[![Telegram](https://img.shields.io/badge/Telegram-MTProto-black?style=flat-square&logo=telegram)](https://core.telegram.org/mtproto)
[![Plataformas](https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-black?style=flat-square)](#-instalação)

[**⬇ Baixar**](https://github.com/luiscriativo/alexandria/releases/latest) · [Todas as versões](https://github.com/luiscriativo/alexandria/releases)

![Início do Alexandria: continuar lendo com a ficha de registro, leituras em andamento e próximas da série](docs/screenshots/leitor-painel.png)
</div>

---

## O que é o Alexandria?

São dois apps que trabalham juntos. O **Alexandria Admin** recebe os arquivos do jeito que eles vieram — `Tex 012 (1975).cbr`, `cavaleiro_de_prata_09.pdf`, uma pasta só com as páginas escaneadas, `alencar - o guarani.epub` — e monta a ficha de cada obra: tipo, série e número, autores e artistas, editora, ano, sinopse e capa. Os dados vêm do nome do arquivo e de dentro dele (ComicInfo.xml, EPUB, PDF); o que faltar dá para completar com o **Google Books**, a **Open Library** ou o **Claude Code**, que pesquisa cada edição na internet. Você confere e envia: o arquivo e a capa vão para um **canal privado do Telegram**, sem mexer nos originais.

O **Alexandria** é o app para ler: mostra o acervo com capas, séries em ordem e filtros por editora, autor, década e gênero; abre as HQs página a página (ou duas, como a revista aberta), os PDFs por trechos direto do Telegram e os livros com texto ajustável; lembra onde você parou e sugere a próxima edição da série.

É a mesma ideia do [Pergamus](https://github.com/luiscriativo/pergamus) (cursos) e do [Telinha](https://github.com/luiscriativo/telinha) (filmes e novelas), feita para quadrinhos e livros.

## ✨ Recursos

**📚 Ler (Alexandria)**
- **Início** com a leitura mais recente em destaque (com a ficha de registro: código, série, edição, formato), o que mais está em andamento, as **próximas da série**, os adicionados recentemente e as séries.
- **HQs**, **Livros** e **Revistas** (cada tipo com a sua aba no menu) em capas ou lista, com busca por título, série, autor, editora, ano ou ISBN (sem ligar para acentos) e filtros por gênero, editora, autor/artista, década, idioma, situação e tags.
- **Séries** com as edições em ordem natural (nº 2 antes do nº 10), quantas você já leu e "Ler o nº X" para seguir de onde parou. "Baixar a série" leva todas de uma vez. A página Séries tem os mesmos **filtros** da biblioteca (tipo, gênero, editora, década e situação) e a ordem (nome, mais recentes, mais edições, ano).
- **Página da obra** com capa grande, sinopse, autores e editora clicáveis (viram filtro) e o progresso.
- **Minha estante**: lendo agora, **favoritos**, lidas e próximas da série.
- **Favoritos**: "Favoritar", na página de qualquer obra (do acervo, sua ou de um amigo) ou de uma **série**, guarda-a em **Minha estante › Favoritos**. Também dá para favoritar pelo **coração sobre a capa** (no computador ele aparece ao passar o mouse, ao lado do botão de ler; no celular fica sempre à vista). Favoritar no celular vale no computador, e o contrário.
- **Minhas obras** (dentro de Minha estante): quem lê também pode guardar as **próprias HQs e livros**. "Criar minha estante" cria um canal privado só da pessoa no Telegram; "Adicionar obra" lê o arquivo, monta a ficha e a capa para conferir e envia. As obras aparecem junto do acervo (HQs, Livros, Revistas) e em todo aparelho em que a pessoa entrar com a mesma conta, no computador e no Android. O acervo não muda e ninguém mais vê, a não ser quem a pessoa convidar. A ficha pode ser corrigida depois ("Editar ficha") e a obra, removida.
- **Compartilhar a estante** (computador e Android): em Minhas obras, "Compartilhar" gera um link de convite da estante inteira. A pessoa manda o link para um amigo; ele cola em **Minha estante › De amigos** no Alexandria dele e passa a ver as obras como "Estante de Fulano", só para ler, junto do acervo (e, no Android, pode baixá-las para ler offline). O que for adicionado depois aparece sozinho, e a estante vale em todo aparelho em que o amigo entrar com a mesma conta. Quem compartilha vê quem entrou, tira o acesso de uma pessoa ou desativa o link; quem recebeu sai quando quiser.
- **Pedidos** (chamada no Início e dentro de Minha estante): não achou uma obra? Procure o livro, a HQ ou a revista numa busca com capas (Google Books e Open Library) e peça a quem cuida do acervo, ou peça pelo texto que você digitou. O pedido aparece como "Pedido" e vira "Chegou" quando a obra entra no acervo, com um aviso. No desktop e no Android ele vai por mensagem do Telegram; no visualizador do Zima, pela biblioteca. Só aparece quando quem administra ligou os pedidos.
  - **No computador**, dá para **arrastar vários arquivos ou pastas** para essa tela (uma pasta só com imagens vira uma HQ): eles entram numa lista para conferir e são enviados de uma vez.
  - **No computador**, **Pesquisar com o Claude** abre uma janela só, em três passos: **Conferir** (as obras que você marcou nas capas, e o **modelo**: padrão, Opus, Sonnet ou Haiku; o botão de pesquisar só aparece com alguma obra marcada, porque quem já preencheu a ficha à mão não precisa do Claude), **Pesquisar** (dá para parar, ou continuar usando o app enquanto ele trabalha) e **Rever**. No Rever, cada obra é uma linha com a capa (a atual, as que o Claude achou e uma imagem do computador) ao lado do que mudou na ficha. As fichas já estão gravadas e cada uma pode ser **desfeita**; o que foi editado à mão nunca é trocado; nenhuma capa muda sem você escolher. As capas achadas ficam **guardadas até você decidir** ("Última pesquisa" traz todas de volta), e o × exclui a que não servir.
  - **No computador**, **Trocar capa** (na página de uma obra sua e em "Editar ficha") mostra todas as origens lado a lado: a capa atual, a que veio do arquivo (ela continua guardada no seu canal), as que o Claude achou, uma imagem do computador (escolhida ou arrastada) e **Procurar com o Claude**, que acha só a capa.
- **Baixar** para o computador com nomes legíveis: `Tex nº 012 - O Vale da Morte (1975).cbr`. A tela **Downloads** mostra o que está baixando (com a capa), o que já foi baixado e as cópias guardadas para leitura, com o espaço usado.
- **Enviar ao Kindle**: EPUBs e livros em PDF vão por email para o seu endereço `@kindle.com`, uma obra ou a série inteira (as que ainda não foram), e a obra fica marcada com a data do envio. Configure uma vez em **Configurações › Kindle** (no Gmail, com uma senha de app; o email precisa estar aprovado na Amazon).
- **Configurações** numa página só: tema **papel, tinta (escuro) ou automático** escolhido pela amostra, um cartão por tipo de obra (HQs, PDFs e livros) com o jeito de ler, conta e canal, espaço em disco.
- **Diagnóstico** com o caminho que a obra faz (internet → Telegram → acervo → este computador) e um botão para corrigir cada problema.

| HQs em capas | Página de uma série |
|---|---|
| ![HQs](docs/screenshots/leitor-acervo.png) | ![Série](docs/screenshots/leitor-serie.png) |

| Tema escuro | Primeiro acesso |
|---|---|
| ![Tema escuro](docs/screenshots/leitor-escuro.png) | ![Boas-vindas](docs/screenshots/leitor-boasvindas.png) |

| Configurações | Downloads |
|---|---|
| ![Configurações](docs/screenshots/leitor-configuracoes.png) | ![Downloads](docs/screenshots/leitor-downloads.png) |

**📖 O leitor**

| Formato | Como abre |
|---|---|
| **HQs** (`.cbz`, `.cbr`, `.cb7`, `.cbt`) | Página a página, página dupla ou rolagem contínua (bom para tiras e webtoons); ajuste pela altura, largura ou página inteira; zoom; miniaturas; mangá da direita para a esquerda. As primeiras páginas aparecem enquanto o resto é extraído. |
| **PDF** | Abre **direto do Telegram, por trechos** (só baixa as páginas que você vê); rolagem ou páginas, com zoom. |
| **Livros** (`.epub`, `.mobi`, `.azw3`, `.fb2`) | Texto que se ajusta à tela, com sumário, fonte, tamanho, espaçamento, largura e fundo (papel, branco, sépia, noite); páginas ou rolagem. |

| HQ em página dupla | Livro (EPUB) |
|---|---|
| ![HQ](docs/screenshots/leitor-hq.png) | ![Livro](docs/screenshots/leitor-livro.png) |

**🗂️ Catalogar (Alexandria Admin)**
- **Solte arquivos ou pastas**: o Admin acha as obras em qualquer profundidade; uma pasta só com imagens vira uma HQ (CBZ) no envio.
- **Formato real pelo conteúdo**: o `.cbr` que na verdade é ZIP vai como `.cbz`; o EPUB salvo como `.zip` é reconhecido.
- **Dados de dentro do arquivo**: ComicInfo.xml (padrão do ComicRack), metadados do EPUB (inclusive série do Calibre), FB2, MOBI/AZW3 e as informações do PDF. PDF com pouco texto por página é tratado como HQ escaneada.
- **Nome do arquivo** limpo: `Cavaleiro.de.Prata.n10.[CRG].cbr` vira série *Cavaleiro de Prata*, nº 10 — e entra na série *O Cavaleiro de Prata* se ela já existir no acervo, com a editora das outras edições.
- **Google Books e Open Library**: "Buscar dados na internet" mostra os resultados com capa; um clique usa os dados (e a capa, se quiser).
- **Claude Code** pesquisa várias obras de uma vez (Guia dos Quadrinhos, Comic Vine, editoras, catálogos) e preenche o que falta — sem trocar o que você editou à mão, e só completando o que estiver vazio quando não tem certeza. No Acervo, **Pesquisar com o Claude** funciona como no leitor: uma janela só (**Conferir**, **Pesquisar**, **Rever**) para **uma obra**, as **obras marcadas** ou as **próximas N** ainda não pesquisadas, com o **modelo** (padrão, Opus, Sonnet ou Haiku) escolhido ali. Na mesma pesquisa ele procura a capa. No Rever, cada obra é uma linha com a capa ao lado do que mudou na ficha; cada ficha pode ser **desfeita**, as capas achadas ficam **guardadas até você decidir** e nenhuma capa muda sozinha.
- **Obras repetidas** (no acervo ou na mesma importação, pelo arquivo, pelo nome, pela série e número ou pelo ISBN): o mesmo arquivo fica de fora; o mesmo formato com outro arquivo abre uma **comparação lado a lado** para você escolher qual deixar, e o Admin **mede as duas versões** e diz qual é a melhor. Numa HQ, a página com mais detalhe de verdade e menos compressão (uma página enorme que foi ampliada a partir de uma pequena perde para a menor e nítida), com o mesmo trecho de uma página das duas lado a lado; num livro de texto (EPUB, MOBI, AZW3, FB2), o texto mais completo, com os parágrafos inteiros (um livro convertido de PDF fica com cada linha num parágrafo) e com sumário. O arquivo novo é medido no disco; o que já estava, no original, se ainda está no computador, ou no canal, lendo só um trecho (CBR que só está no canal não deixa: a tela oferece baixar, medir e apagar). Sem medida, a sugestão continua sendo o arquivo maior; e um arquivo com bem menos páginas nunca é sugerido para ficar no lugar do outro. **Outro formato** (a HQ já está em CBR e chega um PDF) entra na obra como mais uma **opção de download** no Alexandria, sem criar outra obra.
- **Edição em lote** (série, editora, gênero, autores, numeração em sequência) e **Trocar capa** numa janela só, no Acervo e na importação: a capa atual, as imagens de dentro do arquivo, as que o Claude achou, uma imagem do computador (escolhida ou arrastada), "Procurar com o Claude" e "Sem capa".
- **Telegram Premium reconhecido**: o limite por arquivo é de 2 GB, ou **4 GB com Premium**. O Admin lê isso da sua conta (e percebe sozinho se você assinar depois), mostra o limite no rodapé da importação e em Configurações › Telegram, e marca como "grande demais" o que passar dele antes do envio.
- **Fila de envio** com progresso, velocidade e tempo restante; fechou no meio, retoma depois. No acervo: trocar capa, **trocar o arquivo** por um scan melhor, reenviar, apagar (também do canal) e escrever a descrição das séries.
- **Fontes do Telegram**: os canais e grupos de uma pasta do seu Telegram viram fonte de HQs, livros e revistas. O Admin guarda um índice só dos arquivos (a conversa dos grupos nunca entra) e a busca é feita nele, por palavras do nome e da legenda, com filtro de formato e de fonte. Vê-se em **grade de capas ou lista**; a capa é a miniatura que o Telegram gera para o arquivo ou a foto postada antes dele (num álbum de capas seguido dos arquivos, a da mesma posição); quando a fonte não tem nenhuma, sai de dentro do próprio arquivo, sem baixá-lo, se ela for certa: a primeira página do CBZ e do PDF, a capa declarada do EPUB e do MOBI. A **ficha** mostra capa grande, legenda e se o arquivo ainda está na fonte, antes de baixar. **Baixar** leva para a importação de sempre (Desktop, Zima ou os dois) e **Identificar…** deixa corrigir título, autor, série, número e tipo antes. Fonte que sai do ar (ou da pasta) some da busca na hora e o índice dela é apagado depois de 7 dias; fonte com conteúdo protegido não é lida. O Admin só lê: não posta nem marca nada como lido.
  - **Visualizar sem importar.** Na ficha de um arquivo (e na lista), **Visualizar** abre a obra na tela de leitura, numa janela à parte: o arquivo é baixado para uma pasta temporária, não entra nos downloads nem na importação, e é apagado do computador quando a janela fecha.
  - **Qualidade antes de baixar.** Numa busca, as cópias iguais (mesmo formato e mesmo tamanho exato, repostadas em vários canais) viram um resultado só, e cada arquivo que aparece na tela é lido por dentro na própria fonte, sem baixar: quantas páginas tem, o tamanho delas em pixels e com quanta compressão foram salvas. Funciona em CBZ, EPUB e MOBI de HQ e na maioria dos PDFs (os que obrigam a ler muito do arquivo aparecem como "PDF pesado de ler"); CBR quase nunca deixa medir sem baixar (as páginas vêm compactadas) e aparece como "só baixando". O Admin faz sozinho só isso, que é barato e não depende do costume de cada fonte. O tamanho em MB e o tamanho da página enganam (uma página esticada é enorme e não tem detalhe), então a conferência pelos pixels fica para quando você pede: **Comparar qualidade** busca uma página de cada versão marcada, mede se ela foi ampliada ("Ampliada ou borrada") ou salva com compressão forte e regravada em qualidade alta ("Regravada"), dá o selo "Melhor imagem" e põe o mesmo trecho lado a lado (avisando quando a página de uma versão é outra); **Ver uma página** mostra a página inteira. As medidas e as páginas ficam guardadas (com limite de espaço). Quando o Telegram pede uma pausa, as capas e as medidas param até ela passar e a tela avisa; os downloads continuam. Os limites foram calibrados com páginas de teste e conferidos em poucos arquivos reais: scans muito borrados e ampliações feitas por inteligência artificial podem enganar a medida, por isso o trecho lado a lado.
- **Pedidos de quem lê** (aba Pedidos): junta os pedidos que chegam por mensagem do Telegram (leitor de desktop e Android) e os dos usuários do visualizador do Zima, mostra quem pediu e o que falta (no canal, no Zima ou nos dois). **Buscar nos sites** abre a tela Buscar com o título já digitado (Prowlarr, CapybaraBR, Amigos Share); **Buscar no Telegram** faz o mesmo nas Fontes do Telegram; **Colocar arquivo** usa um arquivo do computador e pergunta para onde ele vai (Desktop, Zima ou os dois); **Excluir** tira o pedido e avisa quem pediu. Ligar os pedidos deixa uma nota no canal com o @usuário da conta (ela precisa ter um) e avisa o Zima.

O Admin é sempre escuro (tinta), para não confundir com o Alexandria, que é de papel. Na primeira vez, um passo a passo de 4 etapas: credenciais, conta, canal e as fontes de metadados (Google Books e Claude), com "Pular por agora". Com o acervo vazio, a tela Importar mostra os **primeiros passos** (inclusive gerar o arquivo para o Alexandria).

| Importar: lista, ficha da obra e envio | Acervo no Admin |
|---|---|
| ![Importar](docs/screenshots/admin-importar.png) | ![Acervo no Admin](docs/screenshots/admin-acervo.png) |

![Primeiro acesso do Admin: fontes de metadados](docs/screenshots/admin-boasvindas.png)

## ⚙️ Como funciona

```mermaid
flowchart LR
  F[HQs e livros<br/>no computador] -->|lê, sem alterar| A[Alexandria Admin]
  B[Google Books<br/>Open Library] -.->|dados e capas| A
  C[Claude Code] -.->|pesquisa das edições| A
  A -->|arquivo + capa de cada obra| T[(Canal privado<br/>do Telegram)]
  A -->|catálogo .json.gz fixado| T
  T -->|catálogo, capas, PDF por trechos| L[Alexandria]
```

1. No Admin, arraste os arquivos ou a pasta (ou **Importar**).
2. Cada obra é analisada em segundos: formato, páginas, capa e dados.
3. Confira na ficha à direita; use a busca online ou o Claude para o que faltar.
4. **Enviar**: as capas vão na hora, as obras aparecem no catálogo e os arquivos chegam pela fila.
5. No Alexandria, as obras aparecem sozinhas (ele confere o catálogo a cada 5 minutos, ou no botão de atualizar).

## 📦 Instalação

| Sistema | Alexandria (ler) | Alexandria Admin (catalogar) |
|---|---|---|
| **Windows** | `Alexandria-<versão>-win-x64-setup.exe` (ou `-portable.exe`) | `AlexandriaAdmin-<versão>-win-x64-setup.exe` |
| **Windows on ARM** | `Alexandria-<versão>-win-arm64-setup.exe` | `AlexandriaAdmin-<versão>-win-arm64-setup.exe` |
| **macOS** Apple Silicon / Intel | `Alexandria-<versão>-mac-arm64.dmg` / `-mac-x64.dmg` | `AlexandriaAdmin-<versão>-mac-arm64.dmg` / `-mac-x64.dmg` |
| **Linux** | `.AppImage`, `.deb` ou `.rpm` (x64 e ARM) | `.AppImage`, `.deb` ou `.rpm` (x64 e ARM) |

**Requisitos**
- Uma conta do Telegram e um **canal privado** (no Admin, a conta precisa ser administradora do canal).
- `api_id` e `api_hash`, criados uma vez em [my.telegram.org/apps](https://my.telegram.org/apps) — o mesmo par serve para os dois apps.
- Para a pesquisa com o Claude: o [Claude Code](https://docs.claude.com/en/docs/claude-code/setup) instalado e logado no computador do Admin (opcional — sem ele dá para catalogar tudo, com os dados dos arquivos e a busca online).

**Primeira execução**
- **Windows:** o SmartScreen pode pedir confirmação → **Mais informações → Executar assim mesmo**.
- **macOS:** os apps não são notarizados → clique com o botão direito → **Abrir**.
- No Admin: credenciais → login (QR code pelo celular) → canal. Em **Configurações › Telegram**, gere o arquivo `configuracao.alexandria`; no Alexandria, use **Usar arquivo de configuração** e entre com uma conta que participa do canal.

## 🖥️ Alexandria no servidor (ZimaOS)

Uma terceira forma de usar: o Alexandria rodando num servidor caseiro (ZimaOS, ou qualquer Docker), com a biblioteca guardada num **HD externo** e tudo feito pelo navegador do computador — cadastrar e ler no mesmo lugar. O Telegram vira opcional: a obra só vai para o canal quando você pedir.

**O que ele faz:** guarda da biblioteca no HD, senha da interface, **cadastro completo**, **biblioteca com o leitor**, **pesquisa com o Claude**, **Telegram opcional** e um diagnóstico de cada peça.

- **Trazer os arquivos:** arraste arquivos ou pastas para a tela **Importar** (são enviados para a pasta `entrada/` da biblioteca) ou, se já estão no HD do servidor, mova-os para `entrada/` — instantâneo e sem gastar espaço.
- **Conferir:** o servidor monta a ficha e a capa de cada obra (o mesmo importador do Admin). Dá para editar campo a campo ou várias de uma vez, buscar no Google Books e na Open Library e trocar a capa por uma imagem sua.
- **Obras repetidas:** o mesmo arquivo não entra de novo; outra versão no mesmo formato pede a sua escolha (manter, trocar ou guardar as duas), com a **medida das duas versões** dizendo qual é a melhor, como no Admin (os dois arquivos estão no HD, então a medida é sempre do arquivo inteiro); outro formato entra na mesma obra, como mais um arquivo.
- **Guardar no acervo:** o arquivo é movido para a pasta da obra. No Acervo você edita as fichas, descreve as séries, troca o arquivo principal entre os formatos e manda obras para a lixeira.
- **Arrumar pastas:** se a série ou o título mudar depois, as pastas não se movem sozinhas; o botão mostra o que mudaria de lugar e só move quando você confirma.

**Ler no navegador.** No topo, o seletor **Ler | Gerenciar** troca entre o cadastro e a leitura: **Ler** abre as mesmas telas do leitor de desktop (início, HQs, livros, séries, estante e o leitor de páginas, PDF e e-books), lendo direto do HD — sem baixar nada antes. O progresso de leitura fica guardado no servidor: você continua de onde parou em qualquer navegador. **Baixar** entrega o arquivo com um nome legível; tema, tamanho das letras e o jeito de ler valem para cada navegador.

**No celular e no tablet.** O endereço é o mesmo do servidor na rede, com `/ler/` no fim (por exemplo `http://IP-DO-ZIMA:8484/ler/`). As telas se arrumam sozinhas: celular em pé (uma coluna, menu embaixo), celular deitado e tablet em pé (menu embaixo, peças lado a lado) e tablet deitado (o desenho do computador). No leitor, a página acompanha o dedo ao deslizar para o lado, dois dedos aproximam e afastam no ponto tocado, dois toques seguidos no meio dão zoom e tocar nas bordas vira a página. O **Gerenciar** continua feito para o navegador do computador.

**Usuários do visualizador.** Em **Gerenciar › Configurações › Usuários do visualizador** o administrador (quem tem a senha da interface) cadastra pessoas com nome e senha, troca a senha delas e as remove. Quem é cadastrado entra pelo mesmo endereço, preenchendo "Usuário" e "Senha", e só lê: não vê o Gerenciar, não envia arquivos e não vê o que está só no canal do Telegram. Cada pessoa tem o próprio progresso de leitura e os próprios favoritos. O administrador entra deixando "Usuário" em branco.

**Pedidos no visualizador.** Com os pedidos ligados no Admin de desktop, quem entra no visualizador vê **Minha estante › Pedidos** e pode pedir uma obra. Aqui não há Telegram: o pedido fica em `pedidos/pedidos.json`, dentro da biblioteca, e o Admin o lê pela mesma pasta de rede por onde entrega arquivos (o que ele exclui volta por `pedidos/admin.json`). O pedido vira "Chegou" quando a obra entra no acervo do HD.

**Pesquisar com o Claude.** A imagem já traz o Claude Code. Ele pesquisa as obras na internet e preenche série, número, autores, editora, ano, gênero e sinopse — nas obras da importação e no Acervo, do mesmo jeito do leitor e do Admin: uma janela só (**Conferir**, **Pesquisar**, **Rever**) para uma obra, as marcadas ou as próximas 10 ainda não pesquisadas, com a capa procurada na mesma pesquisa, cada ficha podendo ser **desfeita** e as capas achadas **guardadas até você decidir**. **Trocar capa** também é uma janela só, com todas as origens lado a lado. Só os nomes dos arquivos e os dados já encontrados vão para ele. O login é o da **sua conta do Claude** (planos Pro, Max, Team ou Enterprise), sem chave de API:

1. No seu computador (não no Zima), rode `claude setup-token` num terminal e autorize no navegador.
2. Copie o código que aparece e cole em **Configurações › Claude**, no Alexandria do servidor.
3. **Guardar e testar** faz um pedido de verdade, com uma busca na internet, e diz se está tudo certo.

O código vale por um ano, fica criptografado em `/config` e só é entregue ao Claude Code na hora de cada pesquisa. A tela traz o passo a passo completo; o Diagnóstico mostra a situação do login.

**Telegram (opcional).** O acervo fica no HD e funciona sem o Telegram. Ligando a sua conta em **Configurações › Telegram** (com o arquivo `configuracao.alexandria` do Admin, ou com o `api_id`/`api_hash`, e depois o QR code), o servidor passa a enxergar o seu canal:

- **Nada vai para o canal sozinho.** No Acervo, **Enviar ao Telegram** manda a capa, a ficha e o arquivo das obras que você marcar; o andamento aparece na tela e dá para cancelar.
- **Cada obra mostra a situação:** só no HD, enviando, no Telegram, *mudou aqui* (botão **Atualizar no Telegram**) ou *mudou no canal* por outro app (botão **Usar os dados do canal**).
- **O que só está no canal** (enviado pelo Admin, por exemplo) aparece em **Só no Telegram**, no Acervo (em Gerenciar) e em Ler, e pode ser **trazido para o HD** — arquivo, capa e ficha.
- **Na importação**, se a obra já está no canal, **É a mesma obra** guarda o arquivo no HD ligado a ela, sem duplicar nem reenviar.
- O **Admin de desktop continua valendo** no mesmo canal: os dois juntam as mudanças do catálogo obra por obra, e só perguntam quando o mesmo campo da mesma obra mudou dos dois lados. Uma obra do HD e uma do canal são a mesma quando têm o mesmo código.

**Como o acervo fica no HD.** Cada obra ganha uma pasta legível, navegável sem o app:

```
acervo/HQs/Tex/Tex nº 012 - O Vale da Morte (1975)/
    Tex nº 012 - O Vale da Morte (1975).cbr     o arquivo (movido da entrada, sem gastar espaço a mais)
    capa.jpg · capa-p.jpg                       a capa e a miniatura
    obra.json                                   a ficha da obra
```

O catálogo de trabalho fica em `/config`; no HD ficam a ficha de cada obra e uma cópia do catálogo (`catalogo.json`, com cópias diárias). Um lado refaz o outro: **Conferir com o HD**, no Acervo, remonta o catálogo pelas fichas, reencontra pastas movidas à mão e marca obras cujo arquivo sumiu. Tirar uma obra do acervo move a pasta para `lixeira/`, onde fica 30 dias.

**Como a biblioteca fica protegida.** Se o HD estiver desligado, a pasta que o Docker liga ao app continua existindo — vazia, no disco do sistema. Para nunca gravar nela por engano, a biblioteca tem uma **marca** (o arquivo `.alexandria-volume`, com um código que também fica nas configurações): o app só grava quando encontra a marca certa. Sem ela, espera e avisa.

| Pasta no container | O que guarda | Onde ligar no Zima |
|---|---|---|
| `/config` | senha, logins (Claude, Telegram), configurações, progresso de leitura, a cópia de trabalho do catálogo do canal, a fila de envio e as páginas das últimas HQs abertas (pequena) | `/DATA/AppData/alexandria/config` |
| `/biblioteca` | obras, capas e fichas: `acervo/`, `entrada/`, `lixeira/` | uma pasta do **HD externo** |

**Instalar no ZimaOS**
1. No ZimaOS, instale um app personalizado importando [`server/zimaos/docker-compose.yml`](server/zimaos/docker-compose.yml) e troque a pasta de `/biblioteca` pela pasta do seu HD. Ele usa a imagem `ghcr.io/luiscriativo/alexandria-server:latest`, publicada a cada versão junto com os apps de desktop.
2. Abra o app (porta `8484`), crie a senha e, no **Painel**, confira se o disco e o tamanho mostrados são os do HD antes de clicar em **Preparar esta pasta**.
3. O Painel mostra os **primeiros passos**: cadastrar, ler e, se quiser, ligar o Claude e o Telegram. Em **Diagnóstico**, tudo deve estar verde.

Para **atualizar**, use "Atualizar" nas configurações do app no ZimaOS: a pasta `/config` e o HD não mudam. Fora do ZimaOS, o mesmo arquivo serve para o `docker compose` (troque `$AppID` e `$TZ` pelos seus valores).

O servidor é aberto pela rede de casa em `http://`; não o exponha direto à internet.

| Situação | O que fazer |
|---|---|
| Esqueci a senha | Nas configurações do app no ZimaOS, adicione a variável `ALEXANDRIA_REDEFINIR_SENHA` = `1`, salve, crie a senha nova pelo navegador e apague a variável. |
| "O HD da biblioteca não foi encontrado" | O HD está desligado ou desmontado. Ao religar, o app percebe sozinho; se não perceber em um minuto, reinicie o app no ZimaOS. |
| "O HD não aceita gravação" | Disco montado só para leitura, ou o usuário do app sem permissão na pasta: ajuste `PUID`/`PGID` nas variáveis do app (sem elas, roda como root). |
| "Nenhuma pasta do Zima está ligada" | O app foi instalado sem ligar `/config` ou `/biblioteca` a uma pasta: corrija nas configurações do app. |
| "O login não foi aceito" (Claude) | O código do `claude setup-token` venceu, foi revogado ou veio cortado. Gere outro no seu computador e troque em **Configurações › Claude**. |
| Datas e horas erradas (lixeira, cópias do catálogo) | O servidor adota o fuso do seu navegador na primeira vez que você entra. Para fixar outro, adicione a variável `TZ` (por exemplo `America/Sao_Paulo`) nas configurações do app. |

## 📱 Alexandria no Android

O app de ler também roda em **celular e tablet** (Android 8 ou mais novo), em pé ou deitado: as mesmas telas do computador, com o menu embaixo nas telas estreitas, e a mesma ligação direta com o Telegram (sem servidor no meio). No leitor, deslizar vira a página, dois dedos aproximam e o botão voltar fecha a obra. Baixar para uma pasta, enviar ao Kindle e a atualização automática ficam só no computador.

```bash
npm run android:apk      # gera android/app/build/outputs/apk/debug/Alexandria-<versão>-android-teste.apk
```

Como funciona por dentro, como testar sem conta do Telegram e como gerar o APK assinado: [android/README.md](android/README.md).

## 🔄 Atualizações

| Instalação | Como atualiza |
|---|---|
| Windows (instalador) e Linux AppImage | Ao abrir, o app procura uma versão nova e **pergunta** se você quer atualizar. O download aparece numa janela com o andamento (dá para cancelar ou continuar usando o app). No fim você escolhe: **Reiniciar agora** (o app fecha, atualiza e abre de novo sozinho, sem instalador para acompanhar) ou **Mais tarde** (a versão nova entra quando o app for fechado). |
| macOS, Windows portátil, `.deb` e `.rpm` | O app avisa da versão nova e abre a página da release. |
| Servidor (ZimaOS / Docker) | "Atualizar" nas configurações do app no ZimaOS (imagem `latest`), ou `docker compose pull && docker compose up -d`. |

Os dois apps saem na mesma release, cada um com o seu arquivo de atualização (`latest*.yml` e `admin*.yml`), e a imagem do servidor é publicada logo depois, com a mesma versão.

A atualização não deixa nada sobrando no computador: o instalador baixado é apagado depois de usado, o pedaço de um download cancelado sai na hora, e o app não guarda cópia de instalador para a vez seguinte (por isso, no Windows, cada atualização baixa o instalador inteiro).

## 🔒 Seus dados

- **Obras e catálogo:** no seu canal privado do Telegram. Cada obra é uma mensagem com o arquivo e outra com a capa; o catálogo é um `alexandria-catalogo.json.gz` fixado no canal — não apague essa mensagem.
- **Credenciais e sessão do Telegram:** criptografadas pelo sistema (`safeStorage`) na pasta do app.
- **Obras da estante pessoal:** num segundo canal privado, criado pelo app na conta de quem lê ("Alexandria · Minha estante"), com um catálogo próprio no mesmo formato. Remover uma obra apaga o arquivo e a capa desse canal; o arquivo original no aparelho nunca é tocado.
- **Estante compartilhada:** o convite é um link de convite do próprio canal da estante. Quem entra por ele vira participante do canal (lê, não publica) e o app dele reconhece a estante pelo nome do canal; o nome de quem compartilha fica na descrição do canal. Tirar o acesso remove a pessoa do canal.
- **Progresso de leitura:** no aparelho de quem lê e num terceiro canal privado, criado pelo app na conta dela ("Alexandria · Leitura"), num arquivo só. É por ele que a pessoa para no celular e continua no computador (e o contrário): cada aparelho junta o que tem com o que está lá e, obra por obra, vale a leitura mais recente. Ninguém além da própria conta vê esse canal.
- **Favoritos:** no aparelho de quem lê e no mesmo canal "Alexandria · Leitura", num arquivo só deles. Se a conta ainda não tem o canal, o primeiro favorito o cria. Não ficam no canal da estante pessoal porque ele pode ser compartilhado. No servidor do ZimaOS ficam em `/config`, separados por pessoa.
- **Cópias para ler:** só no aparelho de quem lê (HQs e e-books abertos ficam numa pasta do app, com limite de tamanho; PDFs abrem por trechos, sem cópia).
- **Google Books e Open Library:** recebem só o título, o autor ou o ISBN da obra que você buscar.
- **Claude Code:** recebe os nomes dos arquivos e os dados já encontrados. Nenhum arquivo sai do computador para o Claude.
- Os arquivos originais **nunca são alterados**.

## ⌨️ Atalhos

| Onde | Atalho |
|---|---|
| Leitor de HQ e PDF | `←` `→` ou `Espaço` virar a página · `Home` `End` início e fim · `1` `2` `3` uma página, dupla, rolagem · `W` `H` `P` ajuste · `+` `−` zoom · `T` miniaturas · `F` tela cheia · `Esc` fechar |
| Leitor de livro | `←` `→` ou `Espaço` virar a página · `F` tela cheia · `Esc` fechar |
| Alexandria | `Ctrl/⌘ F` buscar · `Backspace` voltar |
| Admin | `Ctrl/⌘ O` importar arquivos · `Ctrl/⌘ F` buscar no acervo |

## 🛠 Desenvolvimento

```bash
git clone https://github.com/luiscriativo/alexandria.git
cd alexandria
npm run setup        # instala a raiz, o leitor e o admin
npm run admin        # ou: npm run reader
```

| Script | O que faz |
|---|---|
| `npm run setup` | Instala as dependências de todos os pacotes |
| `npm run admin` / `npm run reader` | Abre o app (copia `shared/` antes) |
| `npm run server` | Liga o servidor em `http://localhost:8484`, com as pastas de teste em `demo-data/server/` (com `ALEXANDRIA_TELEGRAM_FALSO=<pasta>`, usa um canal do Telegram de mentira) |
| `npm test` | Testes de `shared/`, do leitor, do Admin e do servidor (`node --test`) |
| `npm run check` | Sintaxe de todo o JavaScript e JSON |
| `npm run demo:data` | Gera `demo-data/`: um canal falso com ~40 obras (HQs, mangás, revistas e livros inventados ou em domínio público, com capas desenhadas) e 5 itens para testar a importação |
| `npm run demo:admin` / `npm run demo:reader` | Abre o app com o canal falso (sem Telegram) |
| `npm run icons` | Gera os ícones dos dois apps |

```
alexandria/
├── shared/               código comum (copiado para cada app por scripts/sync-shared.js)
│   ├── main/             Telegram (GramJS), streaming local, catálogo e formato (zod), junção de catálogos, formatos e arquivos compactados (CBZ/CBR/CB7/CBT), importador, metadados (ComicInfo, OPF, FB2, MOBI, PDF, Google Books, Open Library), capas, obras repetidas, pesquisa com o Claude Code e revisão em lotes, cópia de trabalho do catálogo com publicação conferida, fila de envio, atualização
│   └── renderer/         visual de arquivo (base.css, archive.css, catalog.css, fontes), marcas dos apps, login, diagnóstico, ficha de metadados, peças (capa, código de barras), foliate-js
├── admin/src/main/       sessão de importação, imagens/PDF (janela escondida), limpeza do canal
├── admin/src/renderer/   acervo, importação, ficha de metadados, fila, séries, configurações
├── reader/src/main/      catálogo com cópia local, progresso, cache de leitura, downloads, abertura das obras (a estante pessoal e as estantes de amigos, comuns ao Android, estão em shared/main/shelf.js e friend-shelves.js)
├── reader/src/renderer/  início, HQs e livros, séries, página da obra, estante, leitor (páginas, PDF e e-books)
├── server/src/main/      servidor para ZimaOS/Docker: senha e sessões, guarda do HD (marca), acervo em pastas, importação pela pasta entrada, capas e PDFs sem navegador, leitura (páginas, PDF por trechos, progresso, baixar), Claude (login por código, pesquisa e revisão em lotes), Telegram (conta e canal, envio pelo botão, situação de cada obra, trazer do canal), diagnóstico
├── server/src/web/       interface no navegador (primeiro acesso, acervo, importar, pesquisa com o Claude, Telegram, painel do HD, diagnóstico, configurações)
├── server/src/web/ler/   biblioteca e leitor no navegador: a ponte com o servidor; as telas são as de reader/src/renderer, copiadas pelo sync
├── android/              app de Android: node-src/ (o núcleo sem Electron, no Node embutido no APK), web/ (a ponte e os ajustes de celular e tablet; as telas são as de reader/src/renderer) e app/ (o projeto Android)
├── scripts/              ícones, prévia do link, dados de demonstração, checagem, release, build do Android
└── .github/workflows/    CI, Release (apps + imagem do servidor) e imagem de teste do servidor
```

Os ganchos de desenvolvimento (`--user-data=<pasta>`, `--demo=<pasta>`, `dev:capture`, `dev:exec`) só existem fora do app instalado.

## 🚀 Publicando uma versão

**Actions → Release → Run workflow** e escolha:

| Tipo | Exemplo | Quando |
|---|---|---|
| `patch` | 0.1.0 → 0.1.1 | só correções |
| `minor` | 0.1.0 → 0.2.0 | novidades |
| `major` | 0.1.0 → 1.0.0 | mudança grande |
| `teste` | — | só confere que tudo compila e empacota |

O workflow roda os testes, gera os instaladores dos dois apps em Windows, macOS e Linux e **envia direto para a release** (nada passa pela cota de artefatos do Actions). Só se tudo der certo ele grava a versão nos `package.json` (e na ficha do app no ZimaOS), cria a tag e publica; em seguida constrói a imagem do servidor (`:<versão>` e `:latest`). Para experimentar o que está na `main` sem lançar versão, **Actions → Imagem do servidor** publica uma imagem com etiqueta de teste. Escreva as novidades em `.github/NOVIDADES.md` (a primeira linha precisa citar a versão). Depois, faça Pull para trazer o commit da versão.

Arquivos: `Alexandria-<versão>-<sistema>-<arquitetura>` e `AlexandriaAdmin-<versão>-<sistema>-<arquitetura>`.

## ❓ Solução de problemas

| Problema | Solução |
|---|---|
| "Esta conta não é administradora do canal" | No Admin, use a conta dona do canal ou peça para ser administrador(a). |
| Uma obra passa de 2 GB | O Telegram aceita até 2 GB por arquivo, ou 4 GB se a conta que envia for Premium (o Admin reconhece sozinho; confira em Configurações › Telegram). Acima disso, divida o arquivo: o Admin marca a obra como "grande demais" e a deixa de fora do envio. |
| Obras "sem arquivo" no acervo | Envio que falhou ou foi interrompido: use **Reenviar** na ficha (o arquivo original precisa estar no mesmo lugar) ou **Trocar arquivo**. |
| "Uma obra foi editada aqui e em outro lugar" | Dois apps publicam no mesmo canal e o Admin junta sozinho o que cada um mudou. Só pergunta quando o mesmo dado da mesma obra mudou nos dois: escolha **A do canal** ou **A deste computador** no aviso do topo. |
| "O catálogo do canal está sem N obras deste computador" | Outro app publicou um catálogo sem elas. Se você apagou por lá, **Aceitar**; se não, **Manter as obras** devolve tudo ao catálogo do canal. Nada é apagado antes da sua escolha. |
| A busca online não acha nada | Ajuste o título ou use o ISBN; HQs antigas costumam não estar nessas bases — aí o Claude ajuda mais. |
| "Não encontrei o Claude Code" | Instale o Claude Code, rode `claude` uma vez no terminal para entrar, ou indique o executável em **Configurações › Metadados**. |
| "Este arquivo está protegido por senha" / "corrompido" | O arquivo compactado não abre (senha ou download incompleto). Teste no computador e importe de novo. |
| A HQ ou o livro não abre no Alexandria | Abra **Diagnóstico** e confira a conexão com o Telegram; "Limpar" as cópias de leitura obriga a baixar de novo. |

## Licença

[MIT](LICENSE) © luiscriativo · Leitura de e-books com [foliate-js](https://github.com/johnfactotum/foliate-js) (MIT) e de PDFs com [PDF.js](https://mozilla.github.io/pdf.js/) (Apache 2.0).
