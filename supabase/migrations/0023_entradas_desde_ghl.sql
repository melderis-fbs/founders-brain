-- Lo que llega solo desde GHL: el formulario de onboarding y la consultora.
--
-- Hasta acá la ficha la cargaba Ops a mano, al final del proceso, y la
-- consultora llegaba a la primera sesión sin saber nada del cliente. Ahora un
-- workflow de GHL avisa por webhook y la ficha nace sola con el formulario
-- adentro. Esta migración pone dónde guardar eso y dónde dejar constancia de
-- cada aviso, haya entrado o no.

-- ── La llave del contacto de GHL ───────────────────────────────────────────
-- Va aparte de ref_externa, que es el id de la planilla: la planilla puede
-- reescribir su id al reimportar, y si fuera la misma columna, una
-- reimportación le cortaría al cliente el hilo con GHL sin que nadie lo vea.
alter table clientes add column if not exists ghl_contacto_id text;
create unique index if not exists idx_clientes_ghl_contacto
  on clientes(ghl_contacto_id) where ghl_contacto_id is not null;

-- Para buscar por email sin importar mayúsculas: GHL y la planilla no
-- escriben el mismo email igual, y es la segunda forma de encontrar la ficha.
create index if not exists idx_clientes_email on clientes(lower(email));

-- ── 'ghl' como origen ──────────────────────────────────────────────────────
-- Un documento o un dato que vino de GHL no lo pegó nadie ni salió de la
-- planilla. Decir de dónde vino es lo que permite discutirlo.
alter table documentos drop constraint if exists documentos_origen_check;
alter table documentos add constraint documentos_origen_check
  check (origen in ('planilla', 'pegado', 'archivo', 'ghl'));

alter table campo_origen drop constraint if exists campo_origen_origen_check;
alter table campo_origen add constraint campo_origen_origen_check
  check (origen in ('planilla', 'persona', 'documento', 'ghl'));

-- ── Cada aviso que llegó, y qué pasó con él ────────────────────────────────
-- Es el reporte de importación de los webhooks (regla 10). Un aviso que no
-- entró —un nombre que sólo se parece a otro, una consultora que no existe—
-- no puede perderse en un log de Vercel: queda acá, con el motivo y con el
-- cuerpo tal cual llegó, para poder resolverlo y volver a mandarlo.
create table if not exists entradas_ghl (
  id           bigint generated always as identity primary key,
  evento       text,
  contacto_id  text,
  nombre       text,
  email        text,
  resultado    text not null check (resultado in ('nuevo', 'actualizado', 'sin_cambios', 'revisar', 'error')),
  motivo       text,
  cliente_id   bigint references clientes(id) on delete set null,
  cuerpo       jsonb,
  creado_en    timestamptz not null default now()
);
create index if not exists idx_entradas_ghl_fecha on entradas_ghl(creado_en desc);
create index if not exists idx_entradas_ghl_resultado on entradas_ghl(resultado);

alter table entradas_ghl enable row level security;

-- ── Los otros nombres de cada consultora ───────────────────────────────────
-- En GHL la coach se escribe como la escribe cada uno: «Kathe», «Romina
-- Prosperi», «Cata». La lista del equipo sigue cerrada: un alias no crea a
-- nadie, sólo dice que ese nombre es esa persona. Lo decide quien carga el
-- alias, no un LIKE (regla 3). Se guardan plegados, como nombre_pleg.
alter table consultoras add column if not exists alias text[] not null default '{}';

-- Se tocan sólo los que todavía no tienen alias: si alguien ya los editó, no
-- se le pisa. Las que no existen en esta base, simplemente no se tocan.
update consultoras set alias = array['romi', 'romina prosperi']        where nombre_pleg = 'romina'     and alias = '{}';
update consultoras set alias = array['kathe', 'kathering hung']        where nombre_pleg = 'kathering'  and alias = '{}';
update consultoras set alias = array['victoria alonso']                where nombre_pleg = 'victoria a' and alias = '{}';
update consultoras set alias = array['victoria picatto']               where nombre_pleg = 'victoria p' and alias = '{}';
update consultoras set alias = array['catalina garau', 'cata']         where nombre_pleg = 'catalina'   and alias = '{}';
update consultoras set alias = array['jay']                            where nombre_pleg = 'jhosanna'   and alias = '{}';
update consultoras set alias = array['johann rodriguez']               where nombre_pleg = 'johann'     and alias = '{}';
update consultoras set alias = array['meritxell', 'meritxell obiols', 'meri']
                                                                       where nombre_pleg in ('meri', 'meritxell') and alias = '{}';
update consultoras set alias = array['rodrigo sanchez']                where nombre_pleg = 'rodrigo'    and alias = '{}';
update consultoras set alias = array['silvina gabari']                 where nombre_pleg = 'silvina'    and alias = '{}';
