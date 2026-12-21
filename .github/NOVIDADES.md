# ✨ Alexandria 0.6.0 — Minhas obras e o Claude, mais simples

### 📚 Minhas obras (Alexandria)
- **Busca só nas suas obras**, por título, série, editora e autores. No Android também.
- **Filtro na própria grade**: Todas, Não revisadas e Revisadas, com a contagem de cada uma.
- **Marque as obras na capa** para escolher o que o Claude pesquisa. As que ele já pesquisou ganham um selo.

### ✨ Claude (Alexandria)
- **Um botão só.** Sem nada marcado, ele pesquisa as próximas fichas; com obras marcadas, vira "Pesquisar os itens selecionados com o Claude".
- **Confirmação antes de pesquisar**: explica o que o Claude faz (pesquisa na internet e preenche autores, editora, ano, gênero e sinopse), mostra o modelo pelo nome (Sonnet, Opus, Haiku) e, sem seleção, pergunta quantas fichas.
- **No fim, a janela "O que o Claude mudou"** mostra cada ficha com o campo, como estava e como ficou. É só para ver: já está gravado. O gasto fica recolhido embaixo.
- Saíram a janela de escolher obras numa lista e a de aceitar campo a campo.

### 🗂️ Admin e servidor
- O relatório da revisão com o Claude também passa a mostrar o antes e o depois de cada campo.

## Na 0.5.2 — pesquisa com o Claude no Windows

### ✨ Claude (Alexandria, Admin e servidor)
- **"Buscar dados" funciona com o Claude Code instalado pelo npm no Windows.** Nessa instalação o app tentava abrir um arquivo que o Windows não reconhece e mostrava "spawn … ENOENT". Agora ele usa o arquivo certo, sem precisar reinstalar nada.
- **Quando o Claude Code não está no computador, o aviso diz o que fazer**: instalar por claude.com/claude-code, abrir um terminal, rodar "claude", entrar na conta e reabrir o Alexandria.

## Na 0.5.1 — correção na escolha do canal

### 📚 Alexandria e Android
- **O acervo aparece na lista de canais mesmo para quem já tem "Minhas obras".** Quem tinha adicionado uma obra própria e instalava o app em outro aparelho via só os canais que criou e não achava o acervo para o qual foi convidado. Agora a lista mostra os canais criados e os canais privados de que a pessoa participa.
- **O canal da estante pessoal não aparece mais** em "Canal do acervo": o app cuida dele sozinho.

## Na 0.5.0 — Fontes do Telegram no Admin

### ✈️ Fontes do Telegram (Admin)
- **Uma pasta do seu Telegram vira fonte de arquivos.** Escolha uma pasta de canais e grupos e o Admin lê o que há neles (HQs, livros e revistas), em um menu próprio, separado da busca nos sites.
- **Busca com capas, em grade ou em lista**, com filtro por formato e por fonte, e uma ficha para ver a capa grande e a legenda antes de baixar.
- **Baixar para o Alexandria** com todo o reconhecimento do arquivo, para o Desktop, para o Zima ou para os dois; **Identificar** deixa você corrigir título, autores, série, número, ano e tipo antes.
- **A leitura é guardada** neste computador: o Admin só busca o que chegou de novo, mostra uma barra de progresso por fonte e de todas as fontes, e continua de onde parou depois de fechar.
- **Fonte que saiu do ar some da busca** sem deixar sujeira; se ela não voltar em 7 dias, o que foi lido dela é apagado.

### 👁️ Já verifiquei (Admin)
- Nas **Fontes do Telegram** e na tela **Buscar**, marque o que você já olhou e decidiu não baixar: some da grade e só volta pelo filtro "Verificados" ou "Todos". Dá para marcar um, os marcados ou a busca (ou a página) inteira, e desfazer.

### 📨 Pedidos (Admin)
- Além de "Buscar nos sites", cada pedido ganhou **Buscar no Telegram**, que abre as Fontes do Telegram com o título já digitado.

### 🧹 Acabamento (Admin)
- As faixas de andamento (leitura, downloads, envio) **não piscam mais** a cada atualização.

### 📚 Alexandria, Android e servidor
- Sem mudanças no jeito de ler; acompanham a versão do Admin.
