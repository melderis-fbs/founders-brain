import { enTransaccion, filas } from './db'
import { cuandoTermina } from './programa'

/**
 * El aviso de cierre: qué clientes terminan el programa hoy, dicho en Slack.
 *
 * La fecha es la misma que muestra la ficha —el fin previsto si alguien lo
 * escribió, y si no, inicio más los meses— y sale de `cuandoTermina`, no de
 * una cuenta propia. Dos cuentas distintas del mismo fin terminan diciendo dos
 * fechas distintas, y no se sabe cuál creerle.
 */

/** Cuántos días para atrás se recupera un aviso que no salió. */
export const DIAS_DE_GRACIA = 7

const ZONA = 'America/Argentina/Buenos_Aires'

/**
 * Qué día es hoy para el equipo.
 *
 * La tarea corre en un servidor en UTC: a las 22 de Buenos Aires ya es mañana
 * en UTC. Contar el día en UTC es avisar un cierre un día antes de tiempo.
 */
export function hoyEnArgentina(ahora: Date = new Date()): string {
  // en-CA formatea aaaa-mm-dd, que es como se guardan las fechas en la base.
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONA }).format(ahora)
}

export type ClienteConPlazo = {
  id: number
  nombre: string
  consultora: string | null
  estado: string | null
  fecha_inicio: string | null
  programa_meses: number | null
  fecha_fin_prevista: string | null
}

export type Cierre = {
  clienteId: number
  nombre: string
  consultora: string | null
  fecha: string
  calculada: boolean
}

function restarDias(fecha: string, dias: number): string {
  const d = new Date(`${fecha}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - dias)
  return d.toISOString().slice(0, 10)
}

/**
 * Los clientes cuyo programa termina hoy, o terminó hace poco y no se avisó.
 *
 * Los días de gracia están porque una tarea diaria se puede caer un día. Sin
 * ellos, un cierre de ese día no se avisaría nunca y nadie se enteraría de que
 * faltó. Lo que ya avisó lo descarta la tabla `avisos_enviados`, no esto.
 *
 * Quedan afuera los de baja y los finalizados: ya no hay programa que cierre.
 */
export function cierresPendientes(clientes: readonly ClienteConPlazo[], hoy: string): Cierre[] {
  const desde = restarDias(hoy, DIAS_DE_GRACIA)
  const cierres: Cierre[] = []
  for (const c of clientes) {
    if (c.estado === 'baja' || c.estado === 'finalizado') continue
    const fin = cuandoTermina(c.fecha_inicio, c.programa_meses, c.fecha_fin_prevista)
    if (!fin) continue
    if (fin.fecha > hoy || fin.fecha < desde) continue
    cierres.push({ clienteId: c.id, nombre: c.nombre, consultora: c.consultora, fecha: fin.fecha, calculada: fin.calculada })
  }
  return cierres.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.nombre.localeCompare(b.nombre))
}

/** Slack interpreta <, > y & como marcado: un nombre con eso rompería el enlace. */
function escapar(texto: string): string {
  return texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function fechaLatina(fecha: string): string {
  const [a, m, d] = fecha.split('-')
  return `${d}/${m}/${a}`
}

/** El texto del mensaje. Sin cierres no hay mensaje: un «hoy no cierra nadie» diario es ruido. */
export function mensajeDeCierres(cierres: readonly Cierre[], hoy: string, urlBase: string | null): string | null {
  if (cierres.length === 0) return null

  const lineas = cierres.map((c) => {
    const nombre = urlBase ? `<${urlBase}/clientes/${c.clienteId}|${escapar(c.nombre)}>` : `*${escapar(c.nombre)}*`
    const quien = c.consultora ? escapar(c.consultora) : 'sin consultora asignada'
    const cuando = c.fecha === hoy ? 'termina hoy' : `terminó el ${fechaLatina(c.fecha)} (ese día no salió el aviso)`
    // Si la fecha es calculada se dice: un dato que dice de dónde salió se
    // puede corregir; uno que se hace pasar por cargado, no.
    const origen = c.calculada ? ' — fecha calculada con el inicio y los meses; si no es, cargá el fin previsto' : ''
    return `• ${nombre} · ${quien} · ${cuando}${origen}`
  })

  const titulo = cierres.length === 1 ? 'Un cliente cierra su programa' : `${cierres.length} clientes cierran su programa`
  return `:calendar: *${titulo}*\n${lineas.join('\n')}`
}

export type ResultadoDelAviso =
  | { ok: true; avisados: Cierre[] }
  | { ok: false; error: string }

/**
 * Busca los cierres, los manda a Slack y anota que salieron.
 *
 * Anotar y mandar van en la misma transacción, y en ese orden: si Slack no
 * contesta, la anotación se deshace y mañana se vuelve a intentar. Al revés
 * —mandar y después anotar— un error al anotar repetiría el aviso.
 */
export async function avisarCierres(opciones: {
  webhook: string
  urlBase: string | null
  ahora?: Date
  enviar?: (url: string, texto: string) => Promise<void>
}): Promise<ResultadoDelAviso> {
  const hoy = hoyEnArgentina(opciones.ahora)
  const enviar = opciones.enviar ?? enviarASlack

  const clientes = await filas<ClienteConPlazo>(
    `select c.id, c.nombre, co.nombre as consultora, c.estado,
            c.fecha_inicio::text as fecha_inicio, c.programa_meses,
            c.fecha_fin_prevista::text as fecha_fin_prevista
       from clientes c
       left join consultoras co on co.id = c.consultora_id`,
  )
  const candidatos = cierresPendientes(clientes, hoy)
  if (candidatos.length === 0) return { ok: true, avisados: [] }

  try {
    const avisados = await enTransaccion(async (cli) => {
      // Sólo vuelven los que no estaban anotados: lo que ya avisó, no se repite.
      const nuevos = await filas<{ cliente_id: number; fecha: string }>(
        `insert into avisos_enviados (cliente_id, tipo, fecha)
         select x.cliente_id, 'cierre', x.fecha
           from jsonb_to_recordset($1::jsonb) as x(cliente_id bigint, fecha date)
         on conflict (cliente_id, tipo, fecha) do nothing
         returning cliente_id, fecha::text as fecha`,
        [JSON.stringify(candidatos.map((c) => ({ cliente_id: c.clienteId, fecha: c.fecha })))],
        cli,
      )
      const anotados = new Set(nuevos.map((n) => `${n.cliente_id}:${n.fecha}`))
      const aAvisar = candidatos.filter((c) => anotados.has(`${c.clienteId}:${c.fecha}`))

      const texto = mensajeDeCierres(aAvisar, hoy, opciones.urlBase)
      if (texto) await enviar(opciones.webhook, texto)
      return aAvisar
    })
    return { ok: true, avisados }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function enviarASlack(url: string, texto: string): Promise<void> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: texto }),
  })
  if (!r.ok) {
    const cuerpo = await r.text().catch(() => '')
    throw new Error(`Slack contestó ${r.status}${cuerpo ? `: ${cuerpo.slice(0, 200)}` : ''}`)
  }
}
