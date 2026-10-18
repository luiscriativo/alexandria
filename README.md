<div align="center">
<img src="docs/icon-256.png" width="96" alt="Pergamus" />

# Pergamus
**Seus cursos pessoais, organizados e prontos para estudar.**
*Guarde aulas, apostilas e materiais num canal privado do Telegram — o Admin organiza qualquer pasta (com ajuda do Claude) e o Pergamus mostra tudo em ordem, com progresso salvo.*

[![Release](https://img.shields.io/github/v/release/luiscriativo/pergamus?style=flat-square&color=black)](https://github.com/luiscriativo/pergamus/releases/latest)
[![Licença](https://img.shields.io/badge/licen%C3%A7a-MIT-black?style=flat-square)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-44-black?style=flat-square&logo=electron)](https://www.electronjs.org/)
[![Telegram](https://img.shields.io/badge/Telegram-MTProto-black?style=flat-square&logo=telegram)](https://core.telegram.org/mtproto)
[![Plataformas](https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-black?style=flat-square)](#-instalação)

[**⬇ Baixar**](https://github.com/luiscriativo/pergamus/releases/latest) · [Todas as versões](https://github.com/luiscriativo/pergamus/releases)

![Aula no Pergamus: vídeo, materiais e a lista de aulas do curso](docs/screenshots/player-aula.png)
</div>

---

## O que é o Pergamus?

São dois apps que trabalham juntos. O **Pergamus Admin** recebe a pasta de um curso — do jeito que ela veio: vídeos soltos ou em subpastas, apostilas em PDF, descrições em HTML, áudios, legendas, pastas de código — e monta os módulos e as aulas. O **Claude Code** pesquisa o curso na internet e sugere título, autor, descrição, capa e correções na estrutura. Você revisa, arrasta o que quiser e envia: tudo vai para um **canal privado do Telegram**, sem mexer na pasta original.

O **Pergamus** é o app para estudar: mostra os cursos com capa, abre cada aula com o vídeo, o PDF, o áudio ou o texto, lembra onde você parou e marca o que já foi visto. Os vídeos tocam direto do Telegram, sem baixar o arquivo inteiro.

É a mesma ideia do [Telinha](https://github.com/luiscriativo/telinha) (filmes e novelas), feita para cursos.

## ✨ Recursos

**🗂️ Importar qualquer pasta (Admin)**
- Reconhece módulos e aulas em qualquer profundidade: `Módulo/Aula/arquivos`, arquivos soltos agrupados pelo nome (`Aula 1.mp4` + `Aula 1.pdf` + `Aula 1.srt`), pastas de anexos (`Materiais`, `Arquivos`, `Apostilas`).
- Limpa os nomes: numeração (`1. `, `01 - `), TUDO EM MAIÚSCULAS, `_`, `%20`, sufixos repetidos de quem distribuiu.
- Descrições (`Descrição.html`), páginas salvas (`.mhtml`), Markdown e `.txt` viram texto da aula — sem executar HTML.
- Pastas de código e cofres do Obsidian vão como um `.zip`; `.DS_Store`, `desktop.ini` e imagens de páginas salvas ficam de fora (e aparecem na lista "Fora do curso").
- Aproveita o `files_manifest.json` que alguns downloads de plataforma trazem.

**✨ Sugestões com o Claude Code**
- Título oficial, autor, descrição, categoria e tags (reaproveitando as que você já usa, com a mesma grafia) e imagens de capa.
- Correções na estrutura: renomear, ocultar aulas que são só avisos (cupons, grupo de WhatsApp), mover e juntar módulos.
- Quando há dúvida, pergunta — cada resposta já aplica a mudança. Dá para **desfazer** as sugestões.
- Só a lista de nomes, tamanhos e durações vai para o Claude, nenhum arquivo do curso.

| Revisão antes de enviar | Fila de envio |
|---|---|
| ![Revisão da importação](docs/screenshots/admin-importar.png) | ![Fila de envio](docs/screenshots/admin-fila.png) |

**🧰 Ferramentas da revisão (sem precisar do Windows Explorer)**
- **Compactar em .zip** os arquivos que você escolher de uma aula (código, planilhas, presets…).
- **Páginas HTML → PDF**: páginas e páginas salvas (`.mhtml`, com as imagens da pasta `_arquivos`) viram PDF, uma a uma ou todas do curso de uma vez. Sem internet e sem rodar scripts das páginas.
- **Juntar imagens num PDF** (uma por página) e **descrição da aula → PDF**.
- **Adicionar arquivos** do computador a uma aula; **incluir** algo que ficou "Fora do curso".
- **Virar aula própria** (um item sai da aula e vira uma aula logo abaixo) e **juntar com a aula de cima**.
- **Localizar e substituir** nos nomes de módulos, aulas e itens (ex.: tirar "- OInimigo.wtf" de tudo).
- Na página de um curso já enviado: adicionar arquivos (vão para a fila), separar e juntar aulas, localizar e substituir.

![Ferramentas numa aula da revisão](docs/screenshots/admin-ferramentas.png)

**📤 Envio (Admin)**
- Vídeos convertidos para MP4 (H.264/AAC) só quando precisa — `.ts`, `.mkv`, `.avi`, HEVC… —, com legendas separadas e redução automática para caber no limite do Telegram (2 GB, ou 4 GB com Premium).
- Áudios que não tocam no app (`.wma`, `.aiff`, `.amr`, `.ac3`…) viram `.m4a`; imagens `.tif`, `.heic`… viram `.jpg`. O original continua igual.
- PDFs, áudios, imagens, planilhas e documentos vão como estão; um arquivo por vez, com progresso, velocidade e tempo restante.
- Fechou no meio? Os envios voltam como "interrompidos" e são retomados. "Reenviar pendentes" refaz o que ficou faltando a partir da pasta original.
- Cursos já enviados continuam editáveis: dados, capa, estrutura, descrição das aulas; apagar uma aula ou um curso também limpa o canal.

**📚 Estudar (Pergamus)**
- **Continuar estudando**: volta para a aula e o minuto em que você parou.
- Reprodutor com velocidade (0,75× a 2×), legenda, ±10 s, tela cheia e atalhos; áudio com capa.
- **Abre quase tudo dentro do app** (tabela abaixo) — e o que não abre tem "Abrir no computador", "Salvar como…" e "Mostrar na pasta".
- Progresso por aula, "Concluir e seguir", próxima aula automática, **anotações** por aula.
- **Início por categoria**: depois de "Continuar estudando" e "Adicionados recentemente", uma fileira para cada categoria com dois cursos ou mais (as menores ficam em "Outras categorias").
- **Categorias e tags como filtros**: na lista de cursos, escolha a categoria e combine tags (`#python` + `#iniciante`); na página do curso, clicar na categoria ou numa tag abre a lista filtrada.

| Início por categoria | Filtro por categoria e tags |
|---|---|
| ![Fileiras por categoria no Início](docs/screenshots/player-inicio-categorias.png) | ![Cursos filtrados por categoria e tag](docs/screenshots/player-cursos-tags.png) |

| Tipo | Como aparece no Pergamus |
|---|---|
| Vídeo (`.mp4`; `.ts`, `.mkv`, `.avi`… são convertidos no envio) | Reprodutor da aula, com legendas |
| Áudio (`.mp3`, `.m4a`, `.ogg`, `.wav`, `.flac`…) | Reprodutor de áudio com a capa |
| PDF | Leitor de PDF dentro do app |
| Imagens (`.jpg`, `.png`, `.webp`, `.gif`…) | Imagem com zoom |
| Textos e páginas (`.html`, `.mhtml`, `.md`, `.txt`) | Texto formatado (sem rodar scripts) |
| **`.zip`** | Navegador de arquivos: abre o que tem dentro (código, imagens, PDFs, planilhas…) e "Extrair tudo" |
| **Word (`.docx`)** | Texto com títulos, listas e tabelas |
| **Excel (`.xlsx`)** | Tabela com as abas |
| **PowerPoint (`.pptx`)** | Os slides, com título e tópicos |
| **`.csv`, `.json`, código** (`.py`, `.js`, `.css`, `.sql`, `.xml`, `.lrtemplate`…) | Tabela ou código com números de linha e "Copiar" |
| `.rar`, `.doc`/`.xls`/`.ppt` antigos, fotos RAW (`.cr2`), `.atn`… | Abrem no programa do computador |

| Página do curso | PDF dentro do app |
|---|---|
| ![Página do curso](docs/screenshots/player-curso.png) | ![PDF](docs/screenshots/player-pdf.png) |

| Dentro de um .zip | Planilha do Excel |
|---|---|
| ![Zip](docs/screenshots/player-zip.png) | ![Planilha](docs/screenshots/player-planilha.png) |

| Documento do Word | Slides do PowerPoint |
|---|---|
| ![Word](docs/screenshots/player-word.png) | ![Slides](docs/screenshots/player-slides.png) |

![Início no tema claro](docs/screenshots/player-inicio-claro.png)

## ⚙️ Como funciona

```mermaid
flowchart LR
  P[Pasta do curso] -->|lê, sem alterar| A[Pergamus Admin]
  C[Claude Code] -.->|título, capa, correções| A
  A -->|vídeos, PDFs, arquivos| T[(Canal privado<br/>do Telegram)]
  A -->|catálogo .json.gz fixado| T
  T -->|catálogo + streaming por pedaços| PL[Pergamus]
```

1. No Admin, arraste a pasta do curso (ou **Importar curso**).
2. As regras montam a proposta em segundos; o Claude Code pesquisa e sugere (30 s a 2 min).
3. Revise: arraste aulas, renomeie clicando, oculte, responda às perguntas, escolha a capa.
4. **Enviar para o canal**: o curso aparece no catálogo na hora, e os arquivos chegam pela fila.
5. No Pergamus, o curso aparece sozinho (ele confere o catálogo a cada 5 minutos).

## 📦 Instalação

| Sistema | Pergamus (estudar) | Pergamus Admin (cadastrar) |
|---|---|---|
| **Windows** | `Pergamus-<versão>-win-x64-setup.exe` (ou `-portable.exe`) | `PergamusAdmin-<versão>-win-x64-setup.exe` |
| **Windows on ARM** | `Pergamus-<versão>-win-arm64-setup.exe` | — (use o x64) |
| **macOS** Apple Silicon / Intel | `Pergamus-<versão>-mac-arm64.dmg` / `-mac-x64.dmg` | `PergamusAdmin-<versão>-mac-arm64.dmg` / `-mac-x64.dmg` |
| **Linux** | `.AppImage`, `.deb` ou `.rpm` (x64 e ARM) | `.AppImage`, `.deb` ou `.rpm` (x64 e ARM) |

**Requisitos**
- Uma conta do Telegram e um **canal privado** (no Admin, a conta precisa ser administradora do canal).
- `api_id` e `api_hash`, criados uma vez em [my.telegram.org/apps](https://my.telegram.org/apps).
- Para as sugestões: o [Claude Code](https://docs.claude.com/en/docs/claude-code/setup) instalado e logado no computador do Admin (opcional — sem ele dá para cadastrar tudo à mão).

**Primeira execução**
- **Windows:** o SmartScreen pode pedir confirmação → **Mais informações → Executar assim mesmo**.
- **macOS:** os apps não são notarizados → clique com o botão direito → **Abrir**.
- No Admin: credenciais → login (QR code pelo celular) → canal → Claude. Em **Configurações › Configurar o Pergamus**, gere o arquivo `.pergamus`; no Pergamus, use **Usar arquivo de configuração** e escaneie o QR code.

## 🔄 Atualizações

| Instalação | Como atualiza |
|---|---|
| Windows (instalador) e Linux AppImage | O app baixa e instala sozinho; avisa quando está pronta (instala ao reiniciar). |
| macOS, Windows portátil, `.deb` e `.rpm` | O app avisa da versão nova e abre a página da release. |

Os dois apps saem na mesma release, cada um com o seu arquivo de atualização (`latest*.yml` e `admin*.yml`).

## 🔒 Seus dados

- **Arquivos e catálogo:** no seu canal privado do Telegram. O catálogo é um `pergamus-catalogo.json.gz` fixado no canal — não apague essa mensagem.
- **Credenciais e sessão do Telegram:** criptografadas pelo sistema (`safeStorage`) na pasta do app.
- **Progresso, anotações e arquivos abertos no PC:** só no computador de quem estuda.
- **Claude Code:** recebe a lista de nomes, tamanhos e durações dos arquivos e o nome da pasta. Nenhum arquivo do curso sai do computador para o Claude.
- A pasta original do curso **nunca é alterada**.

## ⌨️ Atalhos

| Onde | Atalho |
|---|---|
| Vídeo/áudio | `Espaço` tocar/pausar · `←` `→` 10 s · `F` tela cheia · `M` sem som · `C` legenda |
| Pergamus | `Ctrl/⌘ F` buscar cursos · `Backspace` voltar |
| Admin | `Ctrl/⌘ O` importar curso · `Ctrl/⌘ F` buscar · Enter/Esc ao renomear |

## 🛠 Desenvolvimento

```bash
git clone https://github.com/luiscriativo/pergamus.git
cd pergamus
npm run setup        # instala a raiz, o player e o admin
npm run admin        # ou: npm run player
```

| Script | O que faz |
|---|---|
| `npm run setup` | Instala as dependências dos três pacotes |
| `npm run admin` / `npm run player` | Abre o app (copia `shared/` antes) |
| `npm test` | Testes de `shared/`, do Player e do Admin (`node --test`) |
| `npm run check` | Sintaxe de todo o JavaScript e JSON |
| `npm run demo:data` | Gera `demo-data/`: 2 pastas de curso para importar e um canal falso com 6 cursos |
| `npm run demo:admin` / `npm run demo:player` | Abre o app com o canal falso (sem Telegram) |
| `npm run icons` | Gera os ícones dos dois apps |

```
pergamus/
├── shared/               código comum (copiado para cada app por scripts/sync-shared.js)
│   ├── main/             Telegram (GramJS), streaming local, catálogo, formato (zod), atualização
│   └── renderer/         visual (base.css + fontes), login, diagnóstico, texto das aulas
├── admin/src/main/       importador, sugestões do Claude, capas, operações, fila, conversão (ffmpeg), zip, ferramentas (PDF)
├── admin/src/renderer/   cursos, importação/revisão, editor de estrutura, fila, configurações
├── player/src/main/      catálogo com cópia local, progresso, anotações, downloads, prévias (zip, Office, CSV, código)
├── player/src/renderer/  início, cursos, aula, reprodutor de vídeo/áudio
├── scripts/              ícones, prévia do link, dados de demonstração, checagem, release
└── .github/workflows/    CI e Release
```

Os ganchos de desenvolvimento (`--user-data=<pasta>`, `--demo=<pasta>`, `dev:capture`, `dev:exec`) só existem fora do app instalado.

## 🚀 Publicando uma versão

**Actions → Release → Run workflow** e escolha:

| Tipo | Exemplo | Quando |
|---|---|---|
| `patch` | 1.0.0 → 1.0.1 | só correções |
| `minor` | 1.0.0 → 1.1.0 | novidades |
| `major` | 0.0.0 → 1.0.0 | mudança grande (use para a primeira versão) |
| `teste` | — | só confere que tudo compila e empacota |

O workflow roda os testes, gera os instaladores dos dois apps em Windows, macOS e Linux e **envia direto para a release** (nada passa pela cota de artefatos do Actions). Só se tudo der certo ele grava a versão nos `package.json`, cria a tag e publica. Escreva as novidades em `.github/NOVIDADES.md` (a primeira linha precisa citar a versão). Depois, faça Pull para trazer o commit da versão.

Arquivos: `Pergamus-<versão>-<sistema>-<arquitetura>` e `PergamusAdmin-<versão>-<sistema>-<arquitetura>`.

## ❓ Solução de problemas

| Problema | Solução |
|---|---|
| "Não encontrei o Claude Code" | Instale o Claude Code, rode `claude` uma vez no terminal para entrar, ou indique o executável em **Configurações › Claude**. |
| As sugestões demoram ou falham | Elas usam o limite da sua conta do Claude. Dá para enviar sem elas e pedir de novo depois. |
| "Esta conta não é administradora do canal" | No Admin, use a conta dona do canal ou peça para ser administrador(a). |
| Um vídeo passa de 2 GB | Ele é reduzido na conversão para caber (Configurações › Conversão). PDFs/arquivos acima do limite ficam de fora e o app avisa. |
| "O catálogo foi alterado em outro computador" | Escolha **Usar o do canal** ou **Manter o meu** no aviso do topo. |
| Arquivos "pendentes" num curso | Abra o curso no Admin e use **Reenviar pendentes** (a pasta original precisa estar acessível). |
| O vídeo não toca | Abra **Diagnóstico** (Pergamus) e confira a conexão com o Telegram. |

## Licença

[MIT](LICENSE) © luiscriativo
