-- Qué avisos ya salieron, para que no salgan dos veces.
--
-- El aviso de cierre lo dispara una tarea diaria de Vercel, y una tarea así se
-- puede reintentar o correr dos veces el mismo día. Sin esta tabla, cada
-- reintento volvería a mandar a Slack los mismos clientes, y un canal que
-- repite avisos es un canal que se deja de leer.
--
-- La fecha va en la llave: si a un cliente se le corre el fin (una renovación,
-- una pausa), el nuevo fin vuelve a avisar. El viejo ya avisó y queda anotado.

create table if not exists avisos_enviados (
  id          bigint generated always as identity primary key,
  cliente_id  bigint not null references clientes(id) on delete cascade,
  tipo        text not null check (tipo in ('cierre')),
  fecha       date not null,             -- la fecha de la que se avisó, no cuándo salió
  enviado_en  timestamptz not null default now(),
  unique (cliente_id, tipo, fecha)
);

alter table avisos_enviados enable row level security;
