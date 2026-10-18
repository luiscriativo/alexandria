// Formatação de números, tempos e plurais em pt-BR (usado no main e nos testes).
'use strict';

function plural(n, one, many) {
  return `${n.toLocaleString('pt-BR')} ${n === 1 ? one : many}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / 1024 ** i;
  return `${v.toLocaleString('pt-BR', { maximumFractionDigits: v < 10 && i > 0 ? 1 : 0 })} ${units[i]}`;
}

/** 5025 → "1:23:45"; 125 → "2:05" */
function formatClock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

/** 5025 → "1h 23min"; 1500 → "25 min" */
function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const totalMin = Math.round(sec / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (!h) return `${Math.max(1, m)} min`;
  return m ? `${h}h ${m}min` : `${h}h`;
}

/** Tempo restante amigável: "cerca de 3 minutos" */
function formatEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 45) return 'menos de 1 minuto';
  const min = Math.round(sec / 60);
  if (min < 60) return `cerca de ${plural(min, 'minuto', 'minutos')}`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `cerca de ${plural(h, 'hora', 'horas')}${m ? ` e ${plural(m, 'minuto', 'minutos')}` : ''}`;
}

module.exports = { plural, formatBytes, formatClock, formatDuration, formatEta };
