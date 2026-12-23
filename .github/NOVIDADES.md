# ✨ Alexandria 0.9.0 — Compartilhar a estante com um amigo, Fontes do Telegram sem travar

### 🤝 Compartilhar a estante (Alexandria e Android)
- **A sua estante para um amigo, por um link.** Em Minha estante › Minhas obras, o botão "Compartilhar" gera um link de convite. É só copiar e mandar para quem você quiser.
- **Quem recebe cola o link em Minha estante › De amigos** e passa a ver as suas obras como "Estante de Fulano", só para ler: não muda nem apaga nada. Elas também aparecem em HQs, Livros, Revistas e na busca.
- **O que você adicionar depois aparece sozinho** para quem entrou. E a estante vale em todo aparelho em que a pessoa entrar com a mesma conta, sem colar o link de novo.
- **Você decide quem vê**: a mesma janela mostra quem entrou, tem "Tirar o acesso" para cada pessoa e "Desativar o link", para ninguém mais entrar por ele.
- **Quem recebeu sai quando quiser.** No Android, dá para baixar as obras do amigo para ler offline.
- É a estante inteira: ainda não dá para compartilhar só algumas obras.
- Para o amigo saber de quem é a estante, o seu nome do Telegram fica na descrição do canal dela. Só vê quem tem o link ou já entrou.

### ✈️ Fontes do Telegram (Admin)
- **"Já verifiquei" responde na hora**, mesmo com "Ocultar os que já tenho" ligado. Com muitos arquivos nas fontes, cada clique deixava o Admin parado por vários segundos.
- **Ligar "Ocultar os que já tenho" não trava mais o Admin.** A primeira conferência com o acervo leva alguns segundos: a lista esmaece e a tela avisa que está conferindo. Depois disso, é na hora.
- **O cartão acompanha o download**: Na fila, Baixando, Entrando na importação e, no fim, "Baixado". Antes ele ficava parado em "Na fila".
- **"Já verifiquei" também no arquivo que está baixando ou já baixou**, para tirá-lo da lista sem esperar ele entrar no acervo.

### 📚 Alexandria e Android
- As estantes de amigos não aparecem em "Canal do acervo", como a sua já não aparecia.

### 🗂️ Servidor
- Sem mudanças; acompanha a versão dos outros apps.

## Na 0.8.0 — Pesquisar com o Claude numa janela só, capas guardadas até você decidir

### ✨ Pesquisar com o Claude (Alexandria, Admin e servidor)
- **Uma janela só, em três passos**: Conferir, Pesquisar e Rever. Acabou o abre e fecha de janelas, e no fim uma tela "Pronto" diz quantas fichas e quantas capas mudaram.
- **Rever com tudo junto**: cada obra é uma linha, com a capa (a atual, as achadas e uma do computador) ao lado do que mudou na ficha. Com muitas obras, um filtro com contagem mostra só as que têm capa para escolher.
- **Desfazer por ficha**: a ficha volta ao que era antes da pesquisa. O que você mudou à mão depois fica como está.
- **Continuar usando o app** enquanto o Claude pesquisa: a janela vira uma faixa com o andamento e o botão de parar, e o app avisa quando termina.
- **Um nome só**: "Pesquisar com o Claude" em todo lugar (saem "Buscar dados", "Revisar" e "Revisadas").

### 🖼️ Capas (Alexandria, Admin e servidor)
- **As capas achadas ficam guardadas até você decidir**, mesmo depois de fechar o app. "Última pesquisa" traz de volta todas as que esperam, e o × exclui a imagem que não servir.
- **Nenhuma capa muda sozinha**: na obra sem capa, a primeira achada vem marcada, mas só entra quando você conclui.
- **Trocar capa numa janela só**, com todas as origens lado a lado: a capa atual, a do arquivo, as que o Claude achou, uma imagem do computador (escolhida ou arrastada) e **Procurar com o Claude**, que acha só a capa. No Alexandria, ela também abre dentro de "Editar ficha".

### 🗂️ Admin e servidor
- **A pesquisa do Acervo ficou igual à do Alexandria**, inclusive para uma obra só: sai a tela de aceitar campo a campo, a ficha é gravada e pode ser desfeita.
- **A pesquisa em lote também procura a capa** de cada obra. Por isso cada lote demora um pouco mais e gasta mais do plano do Claude.
- **Trocar capa** também na importação, com as imagens de dentro do arquivo e a opção "Sem capa".
- Corrigido no Admin: pesquisar as obras marcadas dava erro e não pesquisava nada.

### 🖥️ Tela (Alexandria)
- A tela não pisca mais quando a pesquisa termina de gravar as fichas.

## Na 0.7.0 — Atualização sem instalador, capas em Minhas obras

### 🔄 Atualização (Alexandria e Admin)
- **O app pergunta antes de atualizar.** Ao abrir, ele procura uma versão nova e, se houver, pergunta se você quer atualizar agora.
- **Download com andamento na tela**: porcentagem, MB baixados, velocidade e tempo que falta. Dá para **cancelar** ou **continuar usando o app** enquanto baixa.
- **Sem instalador para acompanhar.** No fim você escolhe: **Reiniciar agora** (o app fecha, atualiza e abre de novo sozinho, em alguns segundos) ou **Mais tarde** (a versão nova entra quando você fechar o app).
- **Nada fica sobrando no computador.** O instalador baixado é apagado depois de usado, e um download cancelado é apagado na hora. A cópia do instalador que cada app guardava (mais de 100 MB) também sai.
- Só esta atualização, da 0.6.0 para a 0.7.0, ainda abre o instalador do jeito antigo. Da próxima em diante vale o jeito novo.

### 🖼️ Capas em Minhas obras (Alexandria, no computador)
- **O Claude também procura a capa.** Na mesma pesquisa dos dados, ele acha imagens da capa de cada obra. No fim, elas aparecem ao lado da capa atual e você escolhe qual fica. Nenhuma capa muda sozinha; só a obra que estava sem capa e teve uma única imagem achada já a recebe.
- **Trocar capa**: na página da obra, use uma imagem do seu computador.
- **Voltar à capa inicial**: a capa que veio do arquivo continua guardada e volta com um clique, em qualquer aparelho.
- "Buscar dados com o Claude" na página da obra funciona mesmo sem ter aberto Minhas obras antes.

### 📶 Conexão com o Telegram (Alexandria, Admin e Android)
- **Abrir o app sem internet não trava mais em "Conectando".** Antes era preciso fechar e abrir o app depois que a internet voltava. Agora ele tenta de novo sozinho.
- **No Android**, quando o Wi-Fi ou os dados voltam, o app reconecta na hora.

## Na 0.6.0 — Minhas obras e o Claude, mais simples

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
