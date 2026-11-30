-- Migración 06 · avisos "el camión llega a tu calle"
-- Pégala en Supabase > SQL Editor > New query > Run. Se puede ejecutar más de una vez sin problema.
--
-- El vecino elige su calle al activar los avisos (vecinos.html). Cuando el camión está a 4 tramos
-- o menos de llegar a esa calle, la función avisar-retrasos le manda una notificación.

-- Calle elegida por cada navegador suscrito (null = no eligió calle).
alter table suscripciones_push add column if not exists calle_id text references calles(id) on delete set null;

-- Avisos de calle ya enviados: uno por navegador, ruta, día y "pasada" (cada vez que el camión
-- pasa por esa calle). Evita repetir el mismo aviso cada minuto.
create table if not exists avisos_vecino (
  endpoint  text not null references suscripciones_push(endpoint) on delete cascade,
  ruta_id   text not null references rutas(id) on delete cascade,
  fecha     date not null,                 -- día en hora de Lima
  pasada    int  not null,                 -- orden del primer tramo de la calle en esa pasada
  enviado   timestamptz not null default now(),
  primary key (endpoint, ruta_id, fecha, pasada)
);
alter table avisos_vecino enable row level security;   -- sin políticas: solo la función del servidor la usa

-- Guardar (o actualizar) la suscripción. p_calle: null = no cambiar la calle, '' = quitarla, otro = esa calle.
drop function if exists guardar_suscripcion(text, text, text, text);
create or replace function guardar_suscripcion(p_endpoint text, p_p256dh text, p_auth text, p_ruta text default null, p_calle text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_endpoint is null or p_endpoint !~ '^https://' or length(p_endpoint) > 1000 then
    raise exception 'Suscripción no válida: endpoint';
  end if;
  if length(coalesce(p_p256dh, '')) not between 40 and 200 or length(coalesce(p_auth, '')) not between 10 and 100 then
    raise exception 'Suscripción no válida: claves';
  end if;
  if coalesce(p_calle, '') <> '' and not exists (select 1 from calles where id = p_calle) then
    raise exception 'Calle no válida';
  end if;
  insert into suscripciones_push (endpoint, p256dh, auth, ruta_id, calle_id)
  values (p_endpoint, p_p256dh, p_auth, p_ruta, nullif(p_calle, ''))
  on conflict (endpoint) do update
    set p256dh = excluded.p256dh, auth = excluded.auth, ruta_id = excluded.ruta_id,
        calle_id = case when p_calle is null then suscripciones_push.calle_id else nullif(p_calle, '') end;
end;
$$;

revoke all on function guardar_suscripcion(text, text, text, text, text) from public;
grant execute on function guardar_suscripcion(text, text, text, text, text) to anon, authenticated;
