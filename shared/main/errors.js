// Tradução de erros técnicos para mensagens que qualquer pessoa entende.
'use strict';

const RULES = [
  // Rede
  [/ENOTFOUND|EAI_AGAIN|ENETUNREACH|getaddrinfo/i, 'Sem conexão com a internet. Confira o Wi-Fi ou o cabo.'],
  [/ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|Not connected|TIMEOUT|Connection closed/i, 'A conexão com o Telegram caiu. Tentando de novo pode resolver.'],
  // Credenciais e conta
  [/API_ID_INVALID|API_ID_PUBLISHED_FLOOD/i, 'O api_id ou o api_hash não são aceitos pelo Telegram. Confira os dois em Configurações.'],
  [/PHONE_NUMBER_INVALID/i, 'Número de telefone inválido. Use o formato +55 11 91234-5678.'],
  [/PHONE_NUMBER_BANNED/i, 'Este número foi bloqueado pelo Telegram.'],
  [/PHONE_CODE_INVALID/i, 'Código incorreto. Confira o código que chegou no Telegram.'],
  [/PHONE_CODE_EXPIRED/i, 'O código expirou. Peça um novo código.'],
  [/PASSWORD_HASH_INVALID/i, 'Senha da verificação em duas etapas incorreta.'],
  [/AUTH_KEY_UNREGISTERED|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/i, 'A sessão do Telegram foi encerrada (talvez em "Dispositivos" no celular). Entre de novo.'],
  [/AUTH_TOKEN_EXPIRED/i, 'O QR code expirou. Um novo foi gerado.'],
  // Canal
  [/CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_ID_INVALID/i, 'Esta conta não tem acesso ao canal. Confira se ela participa do canal.'],
  [/CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|MESSAGE_AUTHOR_REQUIRED/i, 'Esta conta não é administradora do canal, então não pode publicar nele.'],
  [/FILE_REFERENCE_EXPIRED|FILE_REFERENCE_INVALID/i, 'O link do arquivo expirou. Tente de novo.'],
  [/MESSAGE_ID_INVALID|MESSAGE_NOT_FOUND/i, 'A mensagem com este arquivo não existe mais no canal.'],
  [/FILE_PARTS_INVALID|FILE_PART_.*_MISSING|FILE_TOO_BIG|DOCUMENT_INVALID/i, 'O Telegram recusou o arquivo (o limite é 2 GB por arquivo, ou 4 GB com Premium).'],
  [/FLOOD_WAIT_(\d+)|A wait of (\d+) seconds/i, (m) => `O Telegram pediu uma pausa de ${formatWait(Number(m[1] || m[2]))}. Tudo continua sozinho depois.`],
  [/^FLOOD/i, 'O Telegram pediu uma pausa por excesso de envios. Tudo continua sozinho depois.'],
  [/USER_CANCELED|AbortError|canceled|cancelado/i, 'Cancelado.'],
  // Arquivos locais
  [/ENOSPC/i, 'Não há espaço livre no disco.'],
  [/EACCES|EPERM/i, 'Sem permissão para acessar o arquivo ou a pasta.'],
  [/EBUSY/i, 'O arquivo está em uso por outro programa.'],
  [/ENOENT/i, 'Arquivo não encontrado. Ele pode ter sido movido ou apagado.'],
];

function formatWait(sec) {
  if (!Number.isFinite(sec)) return 'alguns segundos';
  if (sec < 60) return `${sec} s`;
  const m = Math.ceil(sec / 60);
  return m === 1 ? '1 minuto' : `${m} minutos`;
}

function rawMessage(err) {
  if (!err) return '';
  return String(err.errorMessage || err.message || err.code || err);
}

function friendlyError(err) {
  if (err && err.friendly) return err.message;
  // A pausa do Telegram nem sempre vem escrita como FLOOD_WAIT_X: a biblioteca manda só "FLOOD" e os segundos à parte
  const wait = floodWaitSeconds(err);
  if (wait) return `O Telegram pediu uma pausa de ${formatWait(wait)}. Tudo continua sozinho depois.`;
  const raw = rawMessage(err);
  for (const [re, msg] of RULES) {
    const m = re.exec(raw) || (err?.code && re.exec(String(err.code)));
    if (m) return typeof msg === 'function' ? msg(m) : msg;
  }
  const first = raw.split('\n')[0].slice(0, 180);
  return first ? `Algo deu errado: ${first}` : 'Algo deu errado.';
}

/** Erro que já tem uma mensagem pronta para o usuário. */
function userError(message, code) {
  return Object.assign(new Error(message), { friendly: true, code });
}

/** Segundos de espera pedidos pelo Telegram (FLOOD_WAIT_X), ou 0. */
function floodWaitSeconds(err) {
  if (typeof err?.seconds === 'number') return err.seconds;
  const m = /FLOOD_WAIT_(\d+)|A wait of (\d+) seconds/i.exec(rawMessage(err));
  return m ? Number(m[1] || m[2]) : 0;
}

const isCancel = (err) => /USER_CANCELED|AbortError/i.test(rawMessage(err)) || err?.name === 'AbortError';

module.exports = { friendlyError, userError, floodWaitSeconds, isCancel, rawMessage, formatWait };
