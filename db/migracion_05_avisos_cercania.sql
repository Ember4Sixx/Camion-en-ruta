-- Migración 05 · avisos por cercanía a la zona
-- Pégala en Supabase > SQL Editor > New query > Run. Se puede ejecutar más de una vez.
-- Ahora avisos_retraso guarda también el TIPO de aviso (retraso, adelanto o cerca):
-- se manda un aviso de cada tipo por ruta, día y turno.
alter table avisos_retraso add column if not exists tipo text not null default 'retraso';
alter table avisos_retraso drop constraint if exists avisos_retraso_pkey;
alter table avisos_retraso add primary key (ruta_id, fecha, hora_inicio, tipo);
