import { describe, expect, it } from 'vitest'
import { leerSurvey, respuestasDelEnvio, subcuentaDelAviso } from './ghl-survey'

/**
 * Un envío de Survey como los que devuelve GHL: las respuestas por id de campo,
 * el orden del formulario en `fieldsOriSequance` (con la errata de GHL), los
 * separadores de sección como «header» y la metadata de la página alrededor.
 * Los datos son inventados; la forma es la real.
 */
const ENVIO = {
  bloque1: { 'uuid-redes': '@lucia', 'uuid-web': '', 'uuid-tiktok': '@lu' },
  first_name: 'Lucía', last_name: 'Pérez', email: 'l@e.com', phone: '+54', country: 'AR',
  campoFrustra: 'No tengo tiempo',
  campoDedica: 'Entrenadora',
  campoEquipo: 0,
  campoBorrado: 'algo de un campo que ya no existe',
  formId: 'S1', location_id: 'L1', sessionId: 's', eventData: { fbp: 'fb.1.2.3' }, ip: '1.2.3.4',
  fieldsOriSequance: ['header', 'first_name', 'last_name', 'email', 'bloque1', 'campoDedica', 'header', 'campoFrustra', 'campoEquipo'],
}
const NOMBRES = new Map([
  ['bloque1', 'Sitios web y redes'], ['uuid-redes', 'Instagram'], ['uuid-web', 'Sitio web'], ['uuid-tiktok', 'TikTok'], ['campoDedica', '¿A qué te dedicás?'],
  ['campoFrustra', '¿Qué te frustra?'], ['campoEquipo', '¿Cuántas personas trabajan con vos?'],
])

describe('las respuestas de un envío de Survey', () => {
  it('en el orden del formulario, con el nombre de cada pregunta y sin la metadata', () => {
    expect(respuestasDelEnvio(ENVIO, NOMBRES)).toEqual([
      ['Sitios web y redes', 'Instagram: @lucia\nTikTok: @lu'],
      ['¿A qué te dedicás?', 'Entrenadora'],
      ['¿Qué te frustra?', 'No tengo tiempo'],
      ['¿Cuántas personas trabajan con vos?', '0'],
    ])
  })
})

describe('leer Survey de GHL', () => {
  const contesta = (rutas: Record<string, { status?: number; body: unknown }>) => {
    const pedidos: string[] = []
    const buscar = (async (url: string | URL | Request) => {
      const u = String(url)
      pedidos.push(u)
      const ruta = Object.keys(rutas).find((r) => u.includes(r))
      const r = ruta ? rutas[ruta]! : { status: 404, body: {} }
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 })
    }) as typeof fetch
    return { buscar, pedidos }
  }

  it('toma el último envío de ESTE contacto, aunque la búsqueda traiga otros', async () => {
    const { buscar } = contesta({
      '/surveys/submissions': { body: { submissions: [
        { id: 'a', contactId: 'otro', createdAt: '2026-12-22', others: { campoDedica: 'De otra persona' } },
        { id: 'b', contactId: 'c1', createdAt: '2026-12-01', others: { campoDedica: 'Viejo' } },
        { id: 'c', contactId: 'c1', createdAt: '2026-12-21', others: { campoDedica: 'Nuevo' } },
      ] } },
      '/customFields': { body: { customFields: [{ id: 'campoDedica', name: '¿A qué te dedicás?' }] } },
    })
    const r = await leerSurvey({ clave: 'k', locationId: 'L1', contactoId: 'c1', buscar })
    expect(r).toEqual({ ok: true, respuestas: [['¿A qué te dedicás?', 'Nuevo']], enviadoEn: '2026-12-21' })
  })

  it('las casillas de una lista toman su nombre de las opciones del campo', async () => {
    const { buscar } = contesta({
      '/surveys/submissions': { body: { submissions: [
        { id: 'a', contactId: 'c1', createdAt: '2026-12-21', others: { redes: { 'op-ig': '@lucia', 'op-web': '' } } },
      ] } },
      '/customFields': { body: { customFields: [{
        id: 'redes', name: 'Sitios web y redes',
        picklistOptions: [{ id: 'op-ig', label: 'Instagram' }, { id: 'op-web', label: 'Sitio web' }],
      }] } },
    })
    const r = await leerSurvey({ clave: 'k', locationId: 'L1', contactoId: 'c1', buscar })
    expect(r.ok && r.respuestas).toEqual([['Sitios web y redes', 'Instagram: @lucia']])
  })

  it('una clave rechazada se dice, sin repetir lo que contestó GHL', async () => {
    const { buscar } = contesta({ '/surveys/submissions': { status: 401, body: { message: 'token xyz inválido' } } })
    const r = await leerSurvey({ clave: 'k', locationId: 'L1', contactoId: 'c1', buscar })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.motivo).toContain('GHL rechazó la clave (401)')
      expect(r.motivo).not.toContain('xyz')
    }
  })

  it('sin envíos de este contacto, lo dice', async () => {
    const { buscar } = contesta({ '/surveys/submissions': { body: { submissions: [] } } })
    const r = await leerSurvey({ clave: 'k', locationId: 'L1', contactoId: 'c1', buscar })
    expect(r).toEqual({ ok: false, motivo: 'en Survey no hay ningún formulario enviado por este contacto' })
  })

  it('con GHL_SURVEY_ID, sólo cuenta ese formulario', async () => {
    const { buscar, pedidos } = contesta({
      '/surveys/submissions': { body: { submissions: [
        { id: 'a', contactId: 'c1', surveyId: 'OTRO', createdAt: '2026-12-22', others: { campoDedica: 'Otro formulario' } },
        { id: 'b', contactId: 'c1', surveyId: 'ONB', createdAt: '2026-12-21', others: { campoDedica: 'Onboarding' } },
      ] } },
      '/customFields': { body: { customFields: [{ id: 'campoDedica', name: 'Dedica' }] } },
    })
    const r = await leerSurvey({ clave: 'k', locationId: 'L1', contactoId: 'c1', surveyId: 'ONB', buscar })
    expect(r.ok && r.respuestas).toEqual([['Dedica', 'Onboarding']])
    expect(pedidos[0]).toContain('surveyId=ONB')
  })
})

describe('de qué subcuenta viene el aviso', () => {
  it('de location.id, o de location_id si viene suelto', () => {
    expect(subcuentaDelAviso({ location: { id: 'L1', name: 'Founders' } })).toBe('L1')
    expect(subcuentaDelAviso({ location_id: 'L2' })).toBe('L2')
    expect(subcuentaDelAviso({})).toBeNull()
  })
})
