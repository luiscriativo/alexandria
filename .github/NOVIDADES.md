# ✨ Alexandria 0.13.0 — Converter e juntar obras, nada repetido entra sem você decidir, e as Fontes do Telegram mostram a qualidade antes de baixar

### 🔁 Converter e juntar (Admin e Gerenciar do Zima)
- **Converta o arquivo de uma obra** para CBZ, CB7, CBT ou PDF. No Acervo, marque a obra e use "Converter ou juntar" (ou "Converter", na ficha). Você escolhe o que fazer com o resultado: trocar o arquivo da obra, guardar como mais um formato da mesma obra ou salvar numa pasta.
- **Junte duas ou mais obras num arquivo só**, na ordem que você escolher. O resultado vira uma obra nova; as originais ficam como estão.
- **As imagens passam como estão**, sem perder qualidade. Só o PDF que não é uma imagem por página precisa ser desenhado de novo: demora mais e o arquivo pode crescer. A janela avisa quando isso acontece.
- Ao trocar o arquivo, o antigo só sai do canal depois que o novo chegou (no Zima, vai para a lixeira).
- Livro de texto (EPUB, MOBI) não é convertido, e não dá para gravar CBR: o formato RAR é fechado.
- A conversão é feita no Acervo, depois de importar. No Alexandria e no Android ela ainda não existe.

### 📦 Pacotes e compactados
- **Um compactado com várias HQs, PDFs ou livros dentro entra como uma obra para cada arquivo** (Admin e entrada do Zima). Se quiser uma obra só, junte depois no Acervo.
- **Arquivos .rar, .zip e .7z abrem como HQ** no Visualizar das Fontes do Telegram. Antes aparecia "File type not supported".
- **Compactado dentro de compactado abre em sequência**, como o volume de mangá que traz um compactado por capítulo. Vale no Admin, no Alexandria, no Ler do servidor e no Android.
- No nome do arquivo de mangá, "Cap. 12", "Capítulo 12" e "c012" viram o número da edição.

### 🧹 Nada repetido no acervo sem você decidir (Admin)
- **O que parece uma obra que você já tem pergunta antes de entrar.** Na Importar, o grupo "Parece repetida: é a mesma obra?" mostra as duas lado a lado e você escolhe: guardar como outro formato da mesma obra, usar como principal, dizer que é outra obra ou não importar. Antes, esse arquivo virava uma obra duplicada sem pergunta.
- **Repetida no mesmo formato: as duas versões são medidas** (Admin e Zima) e a sugestão de qual fica segue a medida. Na HQ, pelo detalhe das páginas e pela compressão, com o mesmo trecho das duas lado a lado. No livro, pela quantidade de texto, parágrafos quebrados e sumário. Sem medida, continua valendo o arquivo maior.
- **O selo "No acervo" das Fontes ficou mais rígido para HQ, mangá e revista**: só vale pelo nome igual (série e número) ou pelo mesmo arquivo. Ele marcava como "No acervo" edições que você não tem, por parecerem com o título de outra.
- O selo também reconhece o arquivo que você acabou de enviar, mesmo quando a ficha ganhou outro título.
- No Gerenciar do Zima, o "parece repetida" ainda não existe: a entrada de lá continua com as regras exatas.

### ✈️ Fontes do Telegram (Admin)
- **Qualidade antes de baixar.** Cópias iguais do mesmo arquivo aparecem juntas, e cada cartão mostra páginas, tamanho e compressão sem baixar o arquivo. "Comparar qualidade" e "Ver uma página" baixam só uma página para você julgar.
- **No que já está no acervo, o cartão diz se vale a troca**: "Melhor que o do acervo", "Igual ao do acervo", "Pior que o do acervo" ou "É o mesmo arquivo do acervo".
- **Visualizar sem importar**: abre o arquivo numa janela de leitura e apaga a cópia ao fechar.
- **Cada cartão diz o que está acontecendo com a capa**: buscando, em pausa a pedido do Telegram, sem capa ou "não veio agora".
- **Marcar "Já verifiquei" desiste da capa e da medida** que ainda esperavam na fila. Em Verificados, a lista vem do último marcado para trás.
- A capa certa aparece quando o canal posta um álbum de capas antes dos arquivos.
- Quando o Telegram pede uma pausa, as capas e as medidas param e a tela avisa até quando.

### ⬇️ Downloads (Admin)
- **Os arquivos baixados das Fontes do Telegram aparecem na página Downloads**, junto com os outros, com a etapa de cada um: na fila, baixando, entrando na importação, enviando ao canal e no acervo. O que pede uma escolha sua fica em "Precisam de você", com o botão "Abrir Importar".
- Nas Fontes, a lista de downloads virou uma linha de resumo com o atalho "Ver em Downloads". Cancelar um download das Fontes agora é na página Downloads.
- **"Excluir" funciona quando o mesmo livro veio de dois sites.** Antes o Admin mandava resolver no Transmission. Agora sai só o torrent, e os arquivos saem do servidor quando você excluir o último que os usa.

### 🔧 Acertos (Admin)
- Clicar numa obra abre de novo a ficha lateral que estava oculta, e o botão da ficha não fica mais morto sem obra escolhida.

### 📚 Alexandria e Android
- Abrem os compactados que trazem outros compactados dentro. No resto, acompanham a versão dos outros apps.

### 🗂️ Servidor
- O Gerenciar recebe "Converter ou juntar", o pacote que entra separado e a medida das duas versões de uma obra repetida.

## Na 0.12.0 — Favoritar séries e pela capa, filtros em Séries, e o app reconecta sozinho

### ❤️ Favoritos (Alexandria, Android e Ler do servidor)
- **Favorite uma série inteira.** Na página da série, use "Favoritar série". Ela fica em Minha estante › Favoritos, junto das obras: as séries primeiro, as obras depois.
- **Favorite pela capa, sem abrir a obra.** No computador, passe o mouse sobre a capa: o coração aparece ao lado do botão de ler. No celular e no tablet, o coração fica sempre no canto da capa: é só tocar.
- As séries favoritas valem em todos os aparelhos da mesma conta, como as obras. Um aparelho que ainda está na 0.11.0 não mostra as séries favoritas, mas também não as apaga.
- Se uma série for renomeada no acervo, é preciso favoritá-la de novo com o nome novo.

### 🗂️ Séries (Alexandria, Android e Ler do servidor)
- **Filtros na página Séries**, iguais aos de HQs, Livros e Revistas: tipo, gênero, editora, década e situação (lendo, lidas, não começadas).
- **Escolha a ordem**: nome, mais recentes, mais edições ou ano de publicação. A escolha fica guardada.

### 📶 Conexão (Alexandria, Admin e Android)
- **Abriu o app sem internet? Ele conecta sozinho quando ela volta.** Antes, o app podia ficar em "Offline" por mais de um minuto depois de a internet voltar, e muita gente fechava e abria de novo. Agora ele tenta de novo em poucos segundos e reconecta na hora em que a internet volta ou em que você volta para a janela.
- A conexão também não fica mais esperando para sempre quando a rede cai logo depois de abrir.

### ✨ Pesquisar com o Claude (Alexandria, em Minhas obras)
- **O botão de pesquisar só aparece quando você marca alguma obra.** Quem já preencheu a ficha à mão não precisa do Claude para aquela obra. Sem nada marcado, fica só uma linha dizendo como pedir a pesquisa e o "Última pesquisa".
- Para pesquisar várias de uma vez, use o filtro "Não pesquisadas" e "Marcar as que estão à vista".

### 🔧 Acertos
- **O filtro de década não mostra mais dois "Anos 60"** (1860 e 1960): fora do século XX aparece o ano inteiro, como "Anos 1860" e "Anos 2010".
- O filtro escolhido em HQs, Livros e Revistas fica destacado na hora.

## Na 0.11.0 — Favoritos, iguais no celular e no computador

### ❤️ Favoritos (Alexandria, Android e Ler do servidor)
- **Guarde as obras de que você gosta, ou que quer ler depois.** Na página de qualquer obra, do acervo, sua ou de um amigo, use "Favoritar". Para tirar, é só tocar em "Nos favoritos".
- **Elas ficam em Minha estante › Favoritos**, com as mais recentes primeiro.
- **Favoritou no celular, aparece no computador, e o contrário.** Vale em todos os aparelhos em que você entrar com a mesma conta do Telegram, sem ligar nem configurar nada. Com os dois abertos, leva até uns dois minutos.
- **Só você vê os seus favoritos.** Eles ficam no canal privado "Alexandria · Leitura", o mesmo que guarda onde você parou. Se você ainda não tem esse canal, o primeiro favorito o cria. Quem recebe o convite da sua estante não vê os favoritos.
- Sem internet, o favorito fica no aparelho e segue quando a conexão voltar.
- Um aparelho que ainda está na 0.10.0 não mostra os favoritos, mas também não os apaga. Atualize todos para vê-los em todos.

### 🔄 Atualização (Alexandria, Admin e Android)
- **O aviso de versão nova não some mais sozinho.** A procura automática, feita de tempos em tempos, tirava o aviso da tela e o trazia de volta, e às vezes repetia o aviso do sistema.

### 🗂️ Servidor
- **Favoritos em Ler**, guardados no servidor: cada pessoa tem os seus, em qualquer navegador. Eles não se misturam com os do Telegram.

## Na 0.10.0 — Continue no computador o que começou no celular, e o Android se atualiza sozinho

### 🔄 Parou num aparelho, continua no outro (Alexandria e Android)
- **O que você leu no celular aparece no computador, e o contrário.** Onde você parou em cada obra e o que já terminou passam a valer em todos os aparelhos em que você entrar com a mesma conta do Telegram.
- **Não precisa ligar nem configurar nada.** O app guarda o progresso num canal privado só seu, "Alexandria · Leitura", que ele mesmo cria. Ninguém mais vê esse canal.
- **Quem já vinha lendo não perde nada**: ao abrir esta versão, o que estava em cada aparelho sobe sozinho. Se você leu a mesma obra nos dois, vale a leitura mais recente.
- **"Marcar como não lida" também vale nos outros aparelhos.**
- Sem internet, o progresso fica no aparelho e segue quando a conexão voltar. Em Configurações › Armazenamento, "Progresso de leitura" diz como está.

### 📲 O Android se atualiza por ele mesmo
- **Chega de procurar a APK nova.** O app avisa quando sai versão, baixa mostrando o andamento (dá para cancelar ou continuar lendo) e abre a tela de instalação do Android: é só tocar em "Atualizar". A conta, o que você leu e as obras baixadas continuam.
- **Na primeira vez** o Android pede que você permita ao Alexandria instalar as atualizações dele. A janela explica em três passos e continua sozinha depois.
- **"Mais tarde"** guarda a versão já baixada: ela não é baixada de novo.
- O Android pode mostrar uma tela do Google Play Protect antes de instalar ("Verificação do app recomendada"). É a mesma de quem instala a APK à mão.
- **Só desta vez ainda é à mão:** instale esta APK por cima da que você tem. Da próxima versão em diante, o aviso aparece dentro do app.

### 📖 Ler no celular e no tablet (Android e Ler do servidor)
- **O menu volta ao tocar na tela na rolagem contínua.** As barras sumiam e não havia como trazê-las de volta.
- **A página em que você parou abre logo.** Ao continuar uma HQ na rolagem contínua, o app buscava todas as páginas anteriores antes e a tela ficava preta. Enquanto uma página não chega, aparece "Carregando a página…".
- **Todos os botões do leitor cabem na tela do celular**: o zoom e as miniaturas ficavam escondidos à direita.
- **Dois toques para aproximar** não fazem mais as barras aparecerem e sumirem.
- Em HQs, Livros e Revistas, os filtros mostram que há mais para o lado ("Autor", "Década", "Situação").
- No livro, o painel de texto e fundo não começa mais atrás da barra de cima, e "Largura" só aparece onde faz diferença.

### 🧘 Nada piscando (todos os apps)
- **Os avisos e as telas não piscam mais quando algo atualiza, baixa ou é enviado.** O aviso de download troca só os números, e o menu lateral do Admin só muda quando há o que mudar.

### 🗂️ Acervo (Admin e Gerenciar do Zima)
- **Filtro "Repetidas"**: junta em grupos as obras que parecem a mesma (mesmo arquivo, ISBN, série e número, ou título e autor). Em cada grupo você fica com uma ou diz que são obras diferentes.
- **O tamanho do arquivo aparece nos cartões**, ao lado do formato.

### ✈️ Fontes do Telegram (Admin)
- **Gibi e revista em PDF aparecem como "No acervo"**, e um arquivo de nome estranho é reconhecido pelo tamanho idêntico ao de uma obra que você já tem.
- **O Admin não fecha mais sozinho** ao limpar a pasta dos arquivos baixados das Fontes.

### 🗂️ Servidor
- Recebe o filtro "Repetidas", o tamanho nos cartões e as melhorias do leitor em **Ler**. O progresso de leitura do servidor continua como era: fica nele e vale em qualquer navegador.

## Na 0.9.0 — Compartilhar a estante com um amigo, Fontes do Telegram sem travar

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
