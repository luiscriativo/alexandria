# ✨ Alexandria 0.4.0 — pedidos de obras

### 📨 Pedidos (Alexandria, Android e servidor)
- **Não achou o que queria ler? Peça.** O Início ganhou uma chamada para pedir um livro, uma HQ ou uma revista a quem cuida do acervo. Você procura numa busca com capas, escolhe e toca em "Pedir"; se não achar, pede pelo texto que digitou.
- **Acompanhe em Minha estante › Pedidos.** Cada pedido aparece como "Pedido" e vira "Chegou" quando a obra entra no acervo, com um aviso para abrir.
- **No Admin, a aba Pedidos** junta o que chega do leitor de desktop e do Android (por mensagem do Telegram) e dos usuários do visualizador do Zima. **Buscar nas fontes** abre a busca com o título já digitado; **Colocar arquivo** usa um arquivo do computador e pergunta se ele vai para o Desktop, para o Zima ou para os dois; **Excluir** avisa quem pediu.
- Os pedidos começam desligados: quem administra liga na aba Pedidos (a conta do Telegram precisa de um @usuário).

## Desde a 0.2.3 (saiu na 0.3.0, sem notas)

### 📱 Alexandria para Android
- **App de leitura para celular e tablet**, em pé ou deitado, com as mesmas telas do computador e a mesma ligação direta com o Telegram.
- **Ler offline**: "Baixar para ler offline" na obra e "Baixar a série"; a lista fica em Minha estante › No aparelho.
- **HQ em CBZ abre por streaming**: só as páginas pedidas são buscadas.
- **Gestos**: a página acompanha o dedo ao deslizar, dois dedos aproximam no ponto tocado e dois toques dão zoom.

### 📚 Alexandria (para ler)
- **Minhas obras**: quem lê pode guardar as próprias HQs e livros numa estante pessoal, no computador e no Android; no computador dá para arrastar vários arquivos e pesquisar os dados com o Claude.
- **Revistas** ganharam aba própria no menu.

### 🖥️ Alexandria no servidor (ZimaOS)
- **Visualizador para celular e tablet** no endereço do servidor com `/ler/` no fim.
- **Usuários do visualizador**: em Gerenciar › Configurações você cadastra pessoas com nome e senha; elas só leem e cada uma tem o próprio progresso.

### 🗂️ Alexandria Admin
- **Buscar livros, revistas e HQs** nas fontes (Prowlarr, CapybaraBR, Amigos Share) e **Downloads** pelo Transmission, com destino Desktop, Zima ou os dois.
- **Modelo do Claude** escolhido numa lista e pesquisa só nas obras marcadas.

## Também desde a 0.2.3 (saiu na 0.3.0, sem notas)

### ⚡ Acervos grandes (Admin)
- **Importar milhares de arquivos não trava mais o app.** Com um acervo de 8 mil obras, o Admin ficava com o processador preso a cada arquivo lido; a leitura de 1.500 arquivos caiu de mais de 3 minutos para cerca de 20 segundos, e a tela continua respondendo durante o envio.
- **O catálogo não disputa mais a conexão com os arquivos.** Durante um envio grande ele é publicado no canal no máximo a cada 5 minutos (na hora, quando a fila esvazia), em vez de ser baixado e reenviado inteiro a cada obra — o que também fazia o Telegram pedir pausas.
- **Listas leves**: o Acervo, a Importar e a Fila de envio trocam só o que mudou, em vez de redesenhar tudo; a ficha da obra não pisca mais enquanto os arquivos são lidos.
- A pasta escolhida é listada **sem congelar a janela**, com a contagem de obras achadas subindo.
- O mesmo intervalo de publicação do catálogo vale para o envio ao Telegram pelo servidor.

### 🔁 Obras repetidas (Admin e servidor)
- **As duas capas na lista**: cada repetida mostra a capa do que já está no acervo e a do arquivo novo, os tamanhos e a sugestão (fica o maior). Dá para **aceitar todas as sugestões de uma vez** e usar "Manter as duas" só nas que são obras diferentes.
- **Obra que ficou sem arquivo não fica mais sem saída** (Admin): importar de novo o mesmo arquivo completa a obra; o Diagnóstico confere se os originais ainda existem antes de oferecer "Reenviar" e, se não existem, oferece apagar essas obras do catálogo.

### ⏳ Pausas do Telegram
- Quando o Telegram pede uma pausa por excesso de envios, o app diz isso com todas as letras (em vez de "FLOOD"), mostra uma **contagem regressiva** na Importar, no catálogo e na fila, espera o tempo pedido e continua sozinho.
- Uma chamada ao Telegram sem resposta não prende mais o envio direto; se ele parar, a Importar diz o motivo.

## Desde a 0.2.2 (saiu na 0.2.3, sem notas)

### 📥 Importação direta (Admin e servidor)
- **O que não precisa de você vai sozinho.** Cada obra lida entra na hora, com os dados que foram encontrados: no Admin, vai para o catálogo e para a fila de envio do Telegram; no servidor, é guardada no acervo. Não é mais preciso esperar a leitura de tudo para depois enviar.
- **Na lista fica só o que espera uma decisão sua**: obra repetida com outro arquivo (qual fica?), arquivo que não pôde ser lido e, no Admin, arquivo acima do limite do Telegram. Escolhido o que fazer, a obra segue sem outro clique.
- **Repetidas são reconhecidas durante o envio.** Importar de novo um arquivo que já foi (ou que ainda está subindo) não cria outra obra; outro formato da mesma obra entra nela como formato extra. Dá para arrastar mais arquivos enquanto os anteriores ainda estão sendo lidos.
- **Dados fora do limite não travam mais a importação.** Sinopse longa demais que vem de dentro do arquivo é cortada na última palavra inteira; listas grandes são encurtadas; ano ou mês impossível fica vazio.
- No servidor, o envio ao Telegram continua sendo só quando você clica.

### ✨ Revisão com o Claude (Admin e servidor)
- **Tudo o que o Claude achar é gravado direto na ficha**, sem a janela para marcar campo a campo. Só o que você editou à mão fica como está.
- **Você escolhe quantas obras por vez** (de 1 a 50), no campo ao lado do botão.
- **Relatório de cada lote**: tempo, buscas e páginas lidas, tokens lidos e escritos, o preço de tabela da API para esse uso, o modelo, e o que mudou em cada obra. Durante a pesquisa aparecem as buscas feitas até ali.

### 🗂️ Alexandria Admin
- **Envio direto que não desiste**: se o Telegram pedir uma pausa ou a conexão cair, ele espera e continua sozinho, com o motivo na tela.
- Um aviso só de "envios concluídos" no fim da importação, em vez de um por obra.
- Capa que o Telegram recusa não segura as outras obras: a obra vai sem capa e aparece no filtro "Sem capa".
- Fechar a janela agora encerra o app de verdade (depois de uma importação ele ficava aberto sem janela e não abria de novo).

### 📚 Alexandria (para ler)
- Sem mudanças no jeito de ler; acompanha a versão dos outros apps.
