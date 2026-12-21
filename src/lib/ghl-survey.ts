import { aTexto, type Aviso } from './desde-ghl'

/**
 * Las respuestas del formulario de onboarding, leídas de Survey en GHL.
 *
 * El webhook de GHL manda TODOS los campos del contacto: respuestas de otros
 * formularios, datos de iClosed, cookies de Facebook, el navegador. Con eso el
 * documento de onboarding era ilegible. La respuesta de Survey, en cambio, trae
 * sólo las preguntas de ese formulario y en su orden: es lo mismo que el PDF
 * que se descarga de GHL, pero como texto que el Brain puede leer.
 *
 * Si falta la clave o GHL no contesta, el aviso sigue con lo que trajo el
 * webhook: un formulario con ruido es mejor que ningún formulario.
 */

const API = 'https://services.leadconnectorhq.com'
const VERSION = '2021-07-28'

/** Los datos del contacto que van en el encabezado del documento, no como pregunta. */
const DEL_ENCABEZADO = new Set(['first_name', 'last_name', 'full_name', 'name', 'email', 'phone', 'country'])

/** Lo que no es una pregunta: separadores, metadatos de la página y de la sesión. */
const NO_SON_PREGUNTAS = new Set([
  'header', 'formid', 'location_id', 'locationid', 'sessionid', 'eventdata', 'sessionfingerprint',
  'funneeventdata', 'funneleventdata', 'timezone', 'fieldsorisequance', 'fieldsorisequence',
  'submissioncurrency', 'submissionid', 'signaturehash', 'ip', 'contactid', 'surveyid',
])

export type LecturaDeSurvey =
  | { ok: true; respuestas: [string, string][]; enviadoEn: string }
  | { ok: false; motivo: string }

type Envio = {
  id: string
  contactId?: string
  surveyId?: string
  createdAt?: string
  others?: Record<string, unknown>
}

type CampoDeGhl = { id: string; name?: string; picklistOptions?: { id?: string; label?: string }[] }

async function pedir<T>(ruta: string, clave: string, buscar: typeof fetch): Promise<T> {
  const respuesta = await buscar(`${API}${ruta}`, {
    headers: { authorization: `Bearer ${clave}`, version: VERSION, accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  })
  if (!respuesta.ok) {
    // Se dice el código y nada más: el cuerpo de un 401 de GHL puede repetir el token.
    throw new Error(respuesta.status === 401 || respuesta.status === 403
      ? `GHL rechazó la clave (${respuesta.status}): revisá GHL_API_TOKEN y que tenga permiso para ver Surveys y Custom Fields`
      : `GHL contestó ${respuesta.status}`)
  }
  return (await respuesta.json()) as T
}

/**
 * Las preguntas y respuestas de un envío, en el orden del formulario.
 *
 * Es pura: recibe el envío y los nombres de los campos, y no habla con nadie.
 * `fieldsOriSequance` (así, con la errata de GHL) es el orden en que el
 * formulario muestra las preguntas; si no viene, vale el orden de `others`.
 */
export function respuestasDelEnvio(others: Record<string, unknown>, nombres: Map<string, string>): [string, string][] {
  const orden = Array.isArray(others.fieldsOriSequance) ? (others.fieldsOriSequance as unknown[]).map(String)
    : Array.isArray(others.fieldsOriSequence) ? (others.fieldsOriSequence as unknown[]).map(String)
    : Object.keys(others)

  const respuestas: [string, string][] = []
  const vistas = new Set<string>()
  const anotar = (clave: string, valor: unknown) => {
    const k = clave.trim()
    if (vistas.has(k)) return
    const normal = k.toLowerCase()
    if (DEL_ENCABEZADO.has(normal) || NO_SON_PREGUNTAS.has(normal)) return

    const pregunta = nombres.get(k)
    // Una lista de casillas («Sitios web y redes») viene como objeto: cada
    // casilla por su id, con el nombre en las opciones del campo. Queda una
    // sola pregunta con un renglón por casilla: «Instagram: @…».
    if (valor && typeof valor === 'object' && !Array.isArray(valor)) {
      vistas.add(k)
      if (!pregunta) return
      const renglones = Object.entries(valor as Record<string, unknown>)
        .map(([sub, v]) => [nombres.get(sub) ?? null, aTexto(v)] as const)
        .filter(([, v]) => v !== null)
        .map(([etiqueta, v]) => (etiqueta ? `${etiqueta}: ${v}` : v))
      if (renglones.length > 0) respuestas.push([pregunta, renglones.join('\n')])
      return
    }
    // Una clave sin nombre es un campo que GHL no reconoce como pregunta del
    // formulario (o ya lo borraron): se deja afuera antes que escribir un id.
    if (!pregunta) return
    const respuesta = aTexto(valor)
    vistas.add(k)
    if (respuesta === null) return
    respuestas.push([pregunta, respuesta])
  }

  for (const clave of orden) if (clave in others) anotar(clave, others[clave])
  // Lo que no figura en el orden igual entra, al final: si GHL cambia cómo
  // arma la secuencia, mejor una pregunta fuera de lugar que una perdida.
  for (const [clave, valor] of Object.entries(others)) anotar(clave, valor)
  return respuestas
}

/**
 * Busca el último envío de Survey de un contacto y lo devuelve como preguntas
 * y respuestas.
 *
 * Si hay `GHL_SURVEY_ID`, sólo cuenta ese formulario; si no, el último envío
 * del contacto, que en el momento del onboarding es el de onboarding.
 */
export async function leerSurvey(datos: {
  clave: string
  locationId: string
  contactoId: string
  surveyId?: string | null
  buscar?: typeof fetch
}): Promise<LecturaDeSurvey> {
  const buscar = datos.buscar ?? fetch
  try {
    const q = new URLSearchParams({ locationId: datos.locationId, q: datos.contactoId, limit: '50' })
    if (datos.surveyId) q.set('surveyId', datos.surveyId)
    const { submissions = [] } = await pedir<{ submissions?: Envio[] }>(`/surveys/submissions?${q}`, datos.clave, buscar)

    // La búsqueda de GHL es por texto: puede traer envíos de otros contactos
    // que lo mencionan. Sólo vale el de este contacto.
    const suyos = submissions
      .filter((s) => s.contactId === datos.contactoId && (!datos.surveyId || s.surveyId === datos.surveyId))
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    const envio = suyos[0]
    if (!envio || !envio.others) return { ok: false, motivo: 'en Survey no hay ningún formulario enviado por este contacto' }

    const { customFields = [] } = await pedir<{ customFields?: CampoDeGhl[] }>(
      `/locations/${encodeURIComponent(datos.locationId)}/customFields`, datos.clave, buscar,
    )
    const nombres = new Map<string, string>()
    for (const c of customFields) {
      if (c.id && c.name) nombres.set(c.id, c.name.trim())
      // Las casillas de una lista tienen su propio id y su nombre acá adentro.
      for (const o of c.picklistOptions ?? []) if (o.id && o.label) nombres.set(o.id, o.label.trim())
    }

    const respuestas = respuestasDelEnvio(envio.others, nombres)
    if (respuestas.length === 0) return { ok: false, motivo: 'el formulario de Survey llegó sin ninguna respuesta' }
    return { ok: true, respuestas, enviadoEn: String(envio.createdAt ?? '') }
  } catch (error) {
    return { ok: false, motivo: error instanceof Error ? error.message : String(error) }
  }
}

/** La subcuenta de GHL de donde vino el aviso. GHL la manda en `location.id`. */
export function subcuentaDelAviso(cuerpo: unknown): string | null {
  if (!cuerpo || typeof cuerpo !== 'object') return null
  const raiz = cuerpo as Record<string, unknown>
  const lugar = raiz.location && typeof raiz.location === 'object' ? (raiz.location as Record<string, unknown>) : {}
  const datos = raiz.customData && typeof raiz.customData === 'object' ? (raiz.customData as Record<string, unknown>) : {}
  for (const v of [lugar.id, raiz.location_id, raiz.locationId, datos.location_id, datos.locationId]) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return null
}

/**
 * Lo que `procesarAviso` usa para cambiar las respuestas del webhook por las de
 * Survey. Sin `GHL_API_TOKEN` no hace nada: el aviso sigue como antes.
 */
export async function formularioDesdeSurvey(aviso: Aviso, cuerpo: unknown): Promise<LecturaDeSurvey | null> {
  const clave = process.env.GHL_API_TOKEN
  if (!clave) return null
  const locationId = subcuentaDelAviso(cuerpo)
  if (!locationId) return { ok: false, motivo: 'el aviso no dice de qué subcuenta de GHL viene (location.id)' }
  if (!aviso.contactoId) return { ok: false, motivo: 'el aviso no trae el id del contacto' }
  return leerSurvey({ clave, locationId, contactoId: aviso.contactoId, surveyId: process.env.GHL_SURVEY_ID || null })
}
