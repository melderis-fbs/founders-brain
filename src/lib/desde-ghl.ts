import type { PoolClient } from 'pg'
import { anotarCambios, anotarOrigen } from './campos-escritura'
import { enTransaccion, escribir, escribirDevolviendo, fila, filas } from './db'
import { clave as claveDeNombre, plegado, vacio } from './texto'
import type { LecturaDeSurvey } from './ghl-survey'

/**
 * Lo que llega solo desde GHL: el formulario de onboarding de cada cliente
 * nuevo y la consultora que se le asigna.
 *
 * Hasta acá Ops cargaba la ficha a mano y al final del proceso, y la consultora
 * llegaba a la primera sesión sin la información del cliente. Ahora un workflow
 * de GHL manda un webhook y la ficha nace sola, con el formulario adentro.
 *
 * Las mismas reglas que la planilla, porque un webhook es una importación de a
 * una fila:
 *  1 · vacío no es cero: una respuesta vacía no entra y no pisa nada,
 *  3 · el cliente se encuentra por id de GHL, por email o por nombre exacto;
 *      un nombre que sólo se parece queda para revisar y no crea nada,
 *  7 · el mismo aviso dos veces no duplica la ficha ni el documento,
 *  8 · toda escritura se verifica,
 * 10 · lo que no entra se informa: cada aviso queda en `entradas_ghl` con su
 *      resultado y su motivo, entre o no.
 */

export type Evento = 'onboarding' | 'asignacion'
const EVENTOS: readonly Evento[] = ['onboarding', 'asignacion']

export type Resultado = 'nuevo' | 'actualizado' | 'sin_cambios' | 'revisar' | 'error'

export type Aviso = {
  evento: string | null
  contactoId: string | null
  nombre: string | null
  email: string | null
  telefono: string | null
  pais: string | null
  consultora: string | null
  /** Pregunta y respuesta, en el orden en que llegaron. Sólo las que tienen algo. */
  respuestas: [string, string][]
  /**
   * Las que mandó el propio workflow en Custom Data (el programa, por ejemplo).
   * Se guardan aparte porque, cuando el formulario se lee de Survey, éstas se
   * suman: no están en Survey y alguien las configuró a propósito.
   */
  delWorkflow: [string, string][]
}

/**
 * Las claves que GHL agrega a todo webhook y que no son respuestas del cliente.
 *
 * Sin esta lista, el documento de onboarding se llenaría de «workflow: {id…}»
 * y de UTMs, y lo que contestó el cliente quedaría perdido en el medio.
 */
const CLAVES_TECNICAS = new Set([
  'id', 'contact_id', 'contactid', 'first_name', 'firstname', 'last_name', 'lastname', 'full_name', 'fullname',
  'name', 'email', 'phone', 'country', 'tags', 'location', 'location_id', 'locationid', 'workflow', 'workflow_id',
  'triggerdata', 'trigger_data', 'customdata', 'custom_data', 'contact', 'contact_type', 'contact_source', 'source',
  'type', 'date_created', 'datecreated', 'date_added', 'dateadded', 'date_updated', 'dateupdated', 'full_address',
  'address1', 'city', 'state', 'postal_code', 'postalcode', 'timezone', 'company_name', 'companyname', 'website',
  'attributionsource', 'attribution_source', 'lastattributionsource', 'last_attribution_source', 'user', 'message',
  'opportunity', 'assigned_to', 'assignedto', 'customfields', 'custom_fields', 'dnd', 'dndsettings', 'score',
  'followers', 'additionalemails', 'additionalphones', 'createdby', 'created_by', 'date_of_birth', 'fbclid', 'gclid',
  'fbp', 'fbc', 'ip', 'user_agent', 'useragent', 'referrer', 'page_url', 'pageurl', 'url',
])
const PREFIJOS_TECNICOS = ['utm_', 'fb_', 'gclid', 'ga_']

/** Las que manda el propio workflow para decirle algo a la aplicación, no al expediente. */
const CLAVES_DE_CONTROL = new Set(['evento', 'consultora'])

/**
 * Valores que delatan un dato técnico aunque la clave tenga nombre de pregunta:
 * la cookie de Facebook (fb.1.…) y el navegador (Mozilla/5.0 …) llegan como
 * campos personalizados del contacto.
 */
const VALOR_TECNICO = [/^fb\.\d+\.\d+/, /^Mozilla\/\d/]

function normalizarClave(clave: string): string {
  return clave.trim().toLowerCase().replace(/[\s-]+/g, '_')
}

function esTecnica(clave: string): boolean {
  const n = normalizarClave(clave)
  // GHL repite cada dato del contacto en minúsculas para buscar (emailLowerCase,
  // fullNameLowerCase…): son copias, no respuestas.
  return CLAVES_TECNICAS.has(n) || PREFIJOS_TECNICOS.some((p) => n.startsWith(p)) || n.endsWith('lowercase')
}

/**
 * Un valor de GHL hecho texto, o null si no dice nada.
 *
 * Regla 1: un 0 es una respuesta («¿cuántas personas trabajan con vos?» — 0),
 * así que entra. Lo vacío no entra. GHL manda listas para las casillas y
 * objetos para los campos de varias partes (las redes, por ejemplo).
 */
export function aTexto(valor: unknown): string | null {
  if (valor === null || valor === undefined) return null
  if (typeof valor === 'string') return vacio(valor) ? null : valor.trim()
  if (typeof valor === 'number') return Number.isFinite(valor) ? String(valor) : null
  if (typeof valor === 'boolean') return valor ? 'Sí' : 'No'
  if (Array.isArray(valor)) {
    const partes = valor.map(aTexto).filter((p): p is string => p !== null)
    return partes.length > 0 ? partes.join(', ') : null
  }
  if (typeof valor === 'object') {
    const partes = Object.values(valor as Record<string, unknown>).map(aTexto).filter((p): p is string => p !== null)
    return partes.length > 0 ? partes.join(' · ') : null
  }
  return null
}

function comoObjeto(valor: unknown): Record<string, unknown> {
  return valor && typeof valor === 'object' && !Array.isArray(valor) ? (valor as Record<string, unknown>) : {}
}

/** El primer valor con algo adentro, mirando varias claves en varios lugares. */
function primero(lugares: Record<string, unknown>[], claves: string[]): string | null {
  for (const lugar of lugares) {
    for (const k of claves) {
      const t = aTexto(lugar[k])
      if (t !== null) return t
    }
  }
  return null
}

/**
 * Lo que dice un aviso de GHL.
 *
 * GHL reparte los datos en tres lugares: la raíz trae el contacto y sus campos
 * personalizados con el nombre de la pregunta como clave; `customData` trae lo
 * que se configure en el webhook del workflow; `contact`, cuando viene, repite
 * el contacto. Se lee de los tres porque cada workflow se arma distinto y una
 * respuesta que se busca en un solo lugar es una respuesta que se pierde.
 */
export function leerAviso(cuerpo: unknown, eventoDeLaUrl: string | null): Aviso {
  const raiz = comoObjeto(cuerpo)
  const datos = comoObjeto(raiz.customData ?? raiz.custom_data)
  const contacto = comoObjeto(raiz.contact)
  const lugares = [raiz, datos, contacto]

  const nombreCompleto = primero(lugares, ['full_name', 'fullName', 'name'])
  const nombreArmado = [primero(lugares, ['first_name', 'firstName']), primero(lugares, ['last_name', 'lastName'])]
    .filter(Boolean).join(' ')
  const nombre = nombreCompleto ?? (nombreArmado || null)

  const email = primero(lugares, ['email'])

  const respuestas: [string, string][] = []
  const vistas = new Set<string>()
  const delWorkflow: [string, string][] = []
  const juntar = (lugar: Record<string, unknown>, descartar: (clave: string) => boolean, aparte?: [string, string][]) => {
    for (const [pregunta, valor] of Object.entries(lugar)) {
      if (descartar(pregunta)) continue
      const respuesta = aTexto(valor)
      if (respuesta === null || VALOR_TECNICO.some((r) => r.test(respuesta))) continue
      // La misma pregunta puede venir en la raíz y en customData: se queda la
      // primera, para no escribirla dos veces en el formulario.
      const p = plegado(pregunta)
      if (p === '' || vistas.has(p)) continue
      vistas.add(p)
      respuestas.push([pregunta.trim(), respuesta])
      aparte?.push([pregunta.trim(), respuesta])
    }
  }
  juntar(raiz, esTecnica)
  juntar(datos, (k) => esTecnica(k) || CLAVES_DE_CONTROL.has(normalizarClave(k)), delWorkflow)
  juntar(contacto, esTecnica)

  const evento = (eventoDeLaUrl && eventoDeLaUrl.trim() !== '' ? eventoDeLaUrl : primero([datos, raiz], ['evento']))
  return {
    evento: evento ? evento.trim().toLowerCase() : null,
    // `id` a secas sólo vale adentro de `contact`: en la raíz puede ser el id de
    // otra cosa, y atar la ficha a un id que no es el del contacto la rompe.
    contactoId: primero([raiz, datos], ['contact_id', 'contactId']) ?? primero([contacto], ['id', 'contact_id']),
    nombre: nombre ? claveDeNombre(nombre) : null,
    email: email ? email.toLowerCase() : null,
    telefono: primero(lugares, ['phone']),
    pais: primero(lugares, ['country']),
    consultora: primero([datos, raiz, contacto], ['consultora']),
    respuestas,
    delWorkflow,
  }
}

/** El formulario como documento: quién es arriba, y cada pregunta con su respuesta. */
export function textoDelFormulario(aviso: Aviso): string {
  const encabezado = [
    `Formulario de onboarding — ${aviso.nombre ?? 'sin nombre'}`,
    aviso.email ? `Email: ${aviso.email}` : null,
    aviso.telefono ? `Teléfono: ${aviso.telefono}` : null,
    aviso.pais ? `País: ${aviso.pais}` : null,
  ].filter(Boolean).join('\n')
  const bloques = aviso.respuestas.map(([pregunta, respuesta]) => `${pregunta}\n${respuesta}`)
  return [encabezado, ...bloques].join('\n\n')
}

/**
 * La fecha de hoy para el equipo, en aaaa-mm-dd.
 *
 * El servidor corre en UTC: un formulario que llega a las 23 de Córdoba ya es
 * mañana en UTC, y el documento quedaría fechado un día después.
 */
export function hoyEnArgentina(ahora: Date | string = new Date()): string {
  const fecha = typeof ahora === 'string' ? new Date(ahora) : ahora
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Cordoba' }).format(fecha)
}

// ── Encontrar la ficha ──────────────────────────────────────────────────────

type Ficha = {
  id: number
  nombre: string
  email: string | null
  telefono: string | null
  pais: string | null
  ghl_contacto_id: string | null
  consultora_id: number | null
}

type Encontrada =
  | { tipo: 'ficha'; ficha: Ficha }
  | { tipo: 'ninguna' }
  | { tipo: 'revisar'; motivo: string; clienteId: number | null }

const COLUMNAS_FICHA = 'id, nombre, email, telefono, pais, ghl_contacto_id, consultora_id'

/**
 * Qué ficha es la de este contacto, en el orden en que se puede confiar.
 *
 * El id de GHL no miente. El email casi nunca. El nombre exacto, a veces. El
 * nombre parecido nunca alcanza (regla 3): «Maria» y «María» pueden ser dos
 * personas, y fusionarlas en silencio es peor que no cargar a ninguna.
 */
async function encontrarFicha(cli: PoolClient, aviso: Aviso): Promise<Encontrada> {
  const contactoId = aviso.contactoId!

  const porId = await fila<Ficha>(`select ${COLUMNAS_FICHA} from clientes where ghl_contacto_id = $1`, [contactoId], cli)
  if (porId) return { tipo: 'ficha', ficha: porId }

  // Si la ficha que coincide ya está atada a OTRO contacto de GHL, no es ésta:
  // son dos contactos que comparten email o nombre, y eso lo decide una persona.
  const atadaAOtro = (f: Ficha, por: string): Encontrada => ({
    tipo: 'revisar',
    clienteId: f.id,
    motivo: `La ficha «${f.nombre}» coincide por ${por}, pero ya está unida a otro contacto de GHL ` +
      `(${f.ghl_contacto_id}). Puede ser un contacto duplicado en GHL: unificalos allá y volvé a mandar el aviso.`,
  })

  if (aviso.email) {
    const porEmail = await filas<Ficha>(
      `select ${COLUMNAS_FICHA} from clientes where lower(email) = $1 order by id`, [aviso.email], cli,
    )
    if (porEmail.length > 1) {
      return {
        tipo: 'revisar',
        clienteId: null,
        motivo: `Hay ${porEmail.length} fichas con el email ${aviso.email} (${porEmail.map((f) => `«${f.nombre}»`).join(', ')}). ` +
          'No elijo una: corregí el email de las que no son y volvé a mandar el aviso.',
      }
    }
    const f = porEmail[0]
    if (f) return f.ghl_contacto_id && f.ghl_contacto_id !== contactoId ? atadaAOtro(f, 'email') : { tipo: 'ficha', ficha: f }
  }

  if (aviso.nombre) {
    const porNombre = await fila<Ficha>(
      `select ${COLUMNAS_FICHA} from clientes where nombre_clave = $1`, [claveDeNombre(aviso.nombre)], cli,
    )
    if (porNombre) {
      return porNombre.ghl_contacto_id && porNombre.ghl_contacto_id !== contactoId
        ? atadaAOtro(porNombre, 'nombre')
        : { tipo: 'ficha', ficha: porNombre }
    }

    const parecida = await fila<{ id: number; nombre: string }>(
      'select id, nombre from clientes where nombre_pleg = $1 order by id limit 1', [plegado(aviso.nombre)], cli,
    )
    if (parecida) {
      return {
        tipo: 'revisar',
        clienteId: parecida.id,
        motivo: `Ya existe «${parecida.nombre}», que se escribe igual que «${aviso.nombre}» salvo acentos o mayúsculas. ` +
          'No los doy por la misma persona. Si es la misma, cargá en esa ficha el email que tiene en GHL ' +
          `(${aviso.email ?? 'el aviso no trae email'}) y volvé a mandar el aviso; si es otra, corregí el nombre en GHL.`,
      }
    }
  }

  return { tipo: 'ninguna' }
}

// ── Escribir ────────────────────────────────────────────────────────────────

/** Crea la ficha con lo que trae el aviso. Nada más: el resto lo trabaja la consultora. */
async function crearFicha(cli: PoolClient, aviso: Aviso): Promise<Ficha> {
  const nombre = aviso.nombre!
  const creada = await escribirDevolviendo<Ficha>(
    `insert into clientes (nombre, nombre_clave, nombre_pleg, email, telefono, pais, ghl_contacto_id, estado)
     values ($1, $2, $3, $4, $5, $6, $7, 'activo')
     returning ${COLUMNAS_FICHA}`,
    [nombre, claveDeNombre(nombre), plegado(nombre), aviso.email, aviso.telefono, aviso.pais, aviso.contactoId],
    cli,
  )
  const puestos: [string, unknown][] = [
    ['nombre', nombre], ['email', aviso.email], ['telefono', aviso.telefono], ['pais', aviso.pais], ['estado', 'activo'],
  ].filter(([, v]) => v !== null) as [string, unknown][]
  await anotarOrigen(puestos.map(([c]) => c), { clienteId: creada.id, origen: 'ghl' }, cli)
  await anotarCambios(puestos.map(([campo, nuevo]) => ({ campo, anterior: null, nuevo })), { clienteId: creada.id, origen: 'ghl' }, cli)
  return creada
}

/**
 * Completa lo que a la ficha le falta, y nada más.
 *
 * Un dato que ya está lo cargó alguien —Ops, la planilla, la consultora— y GHL
 * no sabe más que esa persona. Por eso sólo se llena lo vacío; nunca se pisa.
 */
async function completarFicha(cli: PoolClient, ficha: Ficha, aviso: Aviso): Promise<boolean> {
  const completar: [keyof Ficha & string, string][] = []
  if (!ficha.email && aviso.email) completar.push(['email', aviso.email])
  if (!ficha.telefono && aviso.telefono) completar.push(['telefono', aviso.telefono])
  if (!ficha.pais && aviso.pais) completar.push(['pais', aviso.pais])
  const atar = !ficha.ghl_contacto_id && aviso.contactoId

  if (completar.length === 0 && !atar) return false

  const asignaciones = completar.map(([columna], i) => `${columna} = $${i + 2}`)
  const parametros: unknown[] = [ficha.id, ...completar.map(([, v]) => v)]
  if (atar) {
    parametros.push(aviso.contactoId)
    asignaciones.push(`ghl_contacto_id = $${parametros.length}`)
  }
  await escribir(
    `update clientes set ${asignaciones.join(', ')}, actualizado_en = now() where id = $1`,
    parametros, { esperadas: 1, cliente: cli },
  )
  if (completar.length > 0) {
    await anotarOrigen(completar.map(([c]) => c), { clienteId: ficha.id, origen: 'ghl' }, cli)
    await anotarCambios(completar.map(([campo, nuevo]) => ({ campo, anterior: null, nuevo })), { clienteId: ficha.id, origen: 'ghl' }, cli)
  }
  return true
}

/**
 * Guarda el formulario como documento de onboarding.
 *
 * El mismo formulario dos veces —GHL reintenta, o alguien vuelve a correr el
 * workflow— no deja dos documentos (regla 7). Si el texto cambió, sí entra
 * como uno nuevo: el cliente lo volvió a llenar, y la versión vieja se queda.
 */
/** Devuelve el id del documento nuevo, o null si ya estaba igual. */
async function guardarFormulario(cli: PoolClient, clienteId: number, aviso: Aviso): Promise<number | null> {
  const texto = textoDelFormulario(aviso)
  const archivo = `ghl-onboarding-${aviso.contactoId}`
  const igual = await fila<{ id: number }>(
    'select id from documentos where cliente_id = $1 and archivo_nombre = $2 and texto = $3 limit 1',
    [clienteId, archivo, texto], cli,
  )
  if (igual) return null
  const nuevo = await escribirDevolviendo<{ id: number }>(
    `insert into documentos (cliente_id, tipo, titulo, fecha, texto, caracteres, archivo_nombre, origen)
     values ($1, 'onboarding', 'Formulario de onboarding (GHL)', $2, $3, $4, $5, 'ghl') returning id`,
    [clienteId, hoyEnArgentina(), texto, texto.length, archivo], cli,
  )
  return nuevo.id
}

type Consultora = { id: number; nombre: string }

/**
 * Qué consultora es la que dice GHL.
 *
 * Por su nombre o por uno de sus alias, nunca por parecido (regla 3): «Victoria»
 * no es «Victoria A» ni «Victoria P». Y nunca se crea una: la lista del equipo
 * es cerrada, y un error de tipeo en GHL partiría la cartera en dos.
 */
async function buscarConsultora(cli: PoolClient, escrita: string): Promise<{ ok: true; consultora: Consultora } | { ok: false; motivo: string }> {
  const pleg = plegado(escrita)
  const candidatas = await filas<Consultora & { exacta: boolean; del_equipo: boolean }>(
    `select id, nombre, nombre_pleg = $1 as exacta, del_equipo
       from consultoras where nombre_pleg = $1 or $1 = any(alias)
      order by (nombre_pleg = $1) desc, del_equipo desc, id`,
    [pleg], cli,
  )
  const mejor = candidatas[0]
  if (!mejor) {
    return {
      ok: false,
      motivo: `«${escrita}» no es ninguna consultora del Brain. Si es alguien nuevo, dala de alta en «El equipo»; ` +
        'si es otro nombre de una que ya está, sumá ese alias a la consultora. Después volvé a mandar el aviso.',
    }
  }
  // Dos que empatan en todo es un alias puesto a dos personas: no se elige.
  const empatadas = candidatas.filter((c) => c.exacta === mejor.exacta && c.del_equipo === mejor.del_equipo)
  if (empatadas.length > 1) {
    return {
      ok: false,
      motivo: `«${escrita}» puede ser ${empatadas.map((c) => c.nombre).join(' o ')}. Dejá ese alias en una sola y volvé a mandar el aviso.`,
    }
  }
  return { ok: true, consultora: { id: mejor.id, nombre: mejor.nombre } }
}

/** Pone la consultora. Si pasa de una a otra, queda en el historial de cambios de coach. */
async function asignarConsultora(
  cli: PoolClient, ficha: Ficha, escrita: string,
): Promise<{ ok: true; cambio: boolean } | { ok: false; motivo: string }> {
  const buscada = await buscarConsultora(cli, escrita)
  if (!buscada.ok) return buscada
  const { consultora } = buscada
  if (ficha.consultora_id === consultora.id) return { ok: true, cambio: false }

  const anterior = ficha.consultora_id === null
    ? null
    : await fila<{ nombre: string }>('select nombre from consultoras where id = $1', [ficha.consultora_id], cli)

  await escribir(
    'update clientes set consultora_id = $2, actualizado_en = now() where id = $1',
    [ficha.id, consultora.id], { esperadas: 1, cliente: cli },
  )
  if (ficha.consultora_id !== null) {
    await escribir(
      `insert into cambios_de_consultora (cliente_id, de_consultora, a_consultora, motivo, usuario_id)
       values ($1, $2, $3, 'Reasignada en GHL', null)`,
      [ficha.id, ficha.consultora_id, consultora.id], { esperadas: 1, cliente: cli },
    )
  }
  await anotarOrigen(['consultora'], { clienteId: ficha.id, origen: 'ghl' }, cli)
  await anotarCambios([{ campo: 'consultora', anterior: anterior?.nombre ?? null, nuevo: consultora.nombre }],
                      { clienteId: ficha.id, origen: 'ghl' }, cli)
  ficha.consultora_id = consultora.id
  return { ok: true, cambio: true }
}

// ── El aviso entero ─────────────────────────────────────────────────────────

export type Procesado = {
  resultado: Resultado
  motivo: string | null
  clienteId: number | null
  nombre: string | null
  entradaId: number
  /** El formulario que se guardó en este aviso, para leerlo después y proponer la ficha. */
  documentoId: number | null
}

type Desenlace = { resultado: Resultado; motivo: string | null; clienteId: number | null; documentoId?: number | null }

export type OpcionesDelAviso = {
  /**
   * De dónde sacar el formulario completo, si no es del webhook. En servicio es
   * Survey de GHL (`formularioDesdeSurvey`); en las pruebas, lo que haga falta.
   */
  formulario?: (aviso: Aviso, cuerpo: unknown) => Promise<LecturaDeSurvey | null>
}

async function aplicar(cli: PoolClient, aviso: Aviso, evento: Evento): Promise<Desenlace> {
  if (!aviso.contactoId) {
    return {
      resultado: 'revisar', clienteId: null,
      motivo: 'El aviso no trae contact_id. El webhook tiene que salir de un workflow de contacto de GHL.',
    }
  }
  if (evento === 'onboarding' && aviso.respuestas.length === 0) {
    return {
      resultado: 'revisar', clienteId: null,
      motivo: 'El aviso de onboarding no trae ninguna respuesta. Revisá que el formulario esté en campos del contacto ' +
        'o en el Custom Data del webhook.',
    }
  }
  if (evento === 'asignacion' && !aviso.consultora) {
    return {
      resultado: 'revisar', clienteId: null,
      motivo: 'El aviso de asignación no trae la consultora. En el webhook de GHL, agregá en Custom Data «consultora» con el Business Coach.',
    }
  }

  const encontrada = await encontrarFicha(cli, aviso)
  if (encontrada.tipo === 'revisar') return { resultado: 'revisar', motivo: encontrada.motivo, clienteId: encontrada.clienteId }

  let ficha: Ficha
  let nueva = false
  let cambio = false
  let documentoId: number | null = null
  if (encontrada.tipo === 'ninguna') {
    if (!aviso.nombre) {
      return {
        resultado: 'revisar', clienteId: null,
        motivo: 'No hay ninguna ficha con este contacto ni con este email, y el aviso no trae el nombre para crearla.',
      }
    }
    ficha = await crearFicha(cli, aviso)
    nueva = true
  } else {
    ficha = encontrada.ficha
    cambio = await completarFicha(cli, ficha, aviso)
  }

  if (evento === 'onboarding') {
    documentoId = await guardarFormulario(cli, ficha.id, aviso)
    if (documentoId !== null) cambio = true
  }

  // La consultora va en los dos eventos: en la asignación es lo único, y en el
  // onboarding, si el workflow ya la sabe, mejor que llegue con el formulario.
  if (aviso.consultora) {
    const asignada = await asignarConsultora(cli, ficha, aviso.consultora)
    if (!asignada.ok) {
      // Lo demás ya quedó guardado: la ficha y el formulario sirven aunque
      // falte la consultora. Pero el aviso no entró entero, y eso se dice.
      const loQueSiEntro = evento === 'onboarding' ? 'La ficha y el formulario se guardaron; falta la consultora. ' : ''
      return { resultado: 'revisar', motivo: loQueSiEntro + asignada.motivo, clienteId: ficha.id, documentoId }
    }
    if (asignada.cambio) cambio = true
  }

  return { resultado: nueva ? 'nuevo' : cambio ? 'actualizado' : 'sin_cambios', motivo: null, clienteId: ficha.id, documentoId }
}

function esChoqueDeUnico(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505'
}

/**
 * Procesa un aviso y deja constancia de él, entre o no.
 *
 * Todo el aviso va en una transacción: o entra entero, o no entra nada. Si
 * GHL manda dos avisos del mismo contacto a la vez, el segundo choca contra el
 * índice único al crear la ficha; se reintenta una vez, y en el reintento ya
 * la encuentra en vez de crearla.
 *
 * Si falla el registro en `entradas_ghl`, la excepción sube: eso es la base
 * caída, y ahí sí conviene que GHL reintente.
 */
export async function procesarAviso(
  cuerpo: unknown, eventoDeLaUrl: string | null, opciones: OpcionesDelAviso = {},
): Promise<Procesado> {
  const aviso = leerAviso(cuerpo, eventoDeLaUrl)

  // El formulario se busca en Survey ANTES de abrir la transacción: es una
  // llamada a GHL que puede tardar, y no se tiene la base tomada esperándola.
  let nota: string | null = null
  if (aviso.evento === 'onboarding' && opciones.formulario) {
    const lectura = await opciones.formulario(aviso, cuerpo)
    if (lectura?.ok) {
      const deSurvey = new Set(lectura.respuestas.map(([p]) => plegado(p)))
      aviso.respuestas = [...lectura.respuestas, ...aviso.delWorkflow.filter(([p]) => !deSurvey.has(plegado(p)))]
    } else if (lectura) {
      nota = `No se pudo leer el formulario de Survey (${lectura.motivo}); se guardó lo que trajo el webhook.`
    }
  }

  let desenlace: Desenlace
  if (!aviso.evento || !EVENTOS.includes(aviso.evento as Evento)) {
    desenlace = {
      resultado: 'error', clienteId: null,
      motivo: `${aviso.evento ? `«${aviso.evento}» no es un aviso que se entienda` : 'El aviso no dice qué evento es'}. ` +
        'La URL del webhook tiene que terminar en ?evento=onboarding o ?evento=asignacion.',
    }
  } else {
    const evento = aviso.evento as Evento
    try {
      try {
        desenlace = await enTransaccion((cli) => aplicar(cli, aviso, evento))
      } catch (error) {
        if (!esChoqueDeUnico(error)) throw error
        desenlace = await enTransaccion((cli) => aplicar(cli, aviso, evento))
      }
    } catch (error) {
      desenlace = { resultado: 'error', clienteId: null, motivo: `No se aplicó nada: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  // Lo de Survey se dice aunque el aviso haya entrado: si no, nadie se entera
  // de que el documento tiene ruido porque la clave de GHL venció.
  if (nota) desenlace = { ...desenlace, motivo: desenlace.motivo ? `${desenlace.motivo} ${nota}` : nota }

  const entrada = await escribirDevolviendo<{ id: number }>(
    `insert into entradas_ghl (evento, contacto_id, nombre, email, resultado, motivo, cliente_id, cuerpo)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [aviso.evento, aviso.contactoId, aviso.nombre, aviso.email, desenlace.resultado, desenlace.motivo,
     desenlace.clienteId, JSON.stringify(cuerpo ?? null)],
  )
  return {
    resultado: desenlace.resultado, motivo: desenlace.motivo, clienteId: desenlace.clienteId,
    nombre: aviso.nombre, entradaId: entrada.id, documentoId: desenlace.documentoId ?? null,
  }
}

/**
 * Avisa en Slack lo que no entró.
 *
 * Un aviso que queda para revisar en una tabla que nadie mira es un cliente
 * que la consultora va a recibir sin ficha. Si no hay canal configurado, o
 * Slack no contesta, no pasa nada más: el aviso ya quedó en `entradas_ghl`.
 */
export async function avisarSiNoEntro(procesado: Procesado, origenUrl: string | null): Promise<void> {
  const url = process.env.BRAIN_AVISOS_SLACK_URL
  if (!url || (procesado.resultado !== 'revisar' && procesado.resultado !== 'error')) return

  const quien = procesado.nombre ?? 'Un contacto sin nombre'
  const ficha = procesado.clienteId && origenUrl ? `\n<${origenUrl}/clientes/${procesado.clienteId}|Abrir la ficha>` : ''
  const texto = `:warning: *${quien}* llegó de GHL y no entró entero (${procesado.resultado}).\n${procesado.motivo ?? ''}${ficha}`
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: texto }),
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    // A propósito: el aviso a Slack es un extra. Lo que no entró ya está anotado.
  }
}

export type EntradaGhl = {
  id: number
  evento: string | null
  nombre: string | null
  email: string | null
  resultado: Resultado
  motivo: string | null
  cliente_id: number | null
  creado_en: string
}

/** Lo último que llegó de GHL, para la pantalla. Sin el cuerpo: no viaja por gusto. */
export async function ultimasEntradas(limite = 30): Promise<EntradaGhl[]> {
  return filas<EntradaGhl>(
    `select id, evento, nombre, email, resultado, motivo, cliente_id, creado_en::text as creado_en
       from entradas_ghl order by creado_en desc, id desc limit $1`,
    [limite],
  )
}

/**
 * El link al contacto en GHL, para la ficha. Desde ahí se descarga el PDF del
 * formulario: GHL lo arma en el momento y sólo para quien tiene sesión, así que
 * no hay un link al PDF que se pueda guardar.
 *
 * La subcuenta sale del último aviso de ese contacto (GHL la manda en cada
 * uno), así no hace falta guardarla aparte. Si algo falla, no hay link y listo:
 * es un atajo, no un dato.
 */
export async function enlaceAGhl(clienteId: number): Promise<string | null> {
  try {
    const dato = await fila<{ contacto: string; subcuenta: string | null }>(
      `select c.ghl_contacto_id as contacto,
              (select coalesce(e.cuerpo->'location'->>'id', e.cuerpo->>'location_id', e.cuerpo->>'locationId')
                 from entradas_ghl e
                where e.contacto_id = c.ghl_contacto_id
                order by e.id desc limit 1) as subcuenta
         from clientes c where c.id = $1 and c.ghl_contacto_id is not null`,
      [clienteId],
    )
    if (!dato?.subcuenta) return null
    const app = (process.env.GHL_APP_URL || 'https://app.gohighlevel.com').replace(/\/+$/, '')
    return `${app}/v2/location/${encodeURIComponent(dato.subcuenta)}/contacts/detail/${encodeURIComponent(dato.contacto)}`
  } catch {
    return null
  }
}
