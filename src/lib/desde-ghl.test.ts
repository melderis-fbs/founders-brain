import { beforeEach, describe, expect, it } from 'vitest'
import { fila, filas, pool } from './db'
import { enlaceAGhl, hoyEnArgentina, leerAviso, procesarAviso, textoDelFormulario } from './desde-ghl'
import type { LecturaDeSurvey } from './ghl-survey'

/**
 * Un aviso como los que manda el webhook de un workflow de GHL: el contacto en
 * la raíz, sus campos personalizados con la pregunta como clave, y lo técnico
 * de GHL alrededor. Los datos son inventados; la forma es la real.
 */
const AVISO_REAL = {
  contact_id: 'aB3dE5fG7hJ9kL1mN2pQ',
  first_name: 'Lucía',
  last_name: 'Pérez',
  full_name: 'Lucía Pérez',
  email: 'Lucia.Perez@Ejemplo.com',
  phone: '+5493511234567',
  tags: 'clientenuevo,encuesta-en-curso',
  country: 'AR',
  date_created: '2026-12-10T17:41:14.801Z',
  full_address: '',
  contact_type: 'customer',
  contact_source: 'Solicitud de sesión estratégica Founders',
  location: { name: 'Founders', id: 'x7nYndpXUc1dmpunATsZ' },
  workflow: { id: '994d9a41-3f9f-4f24-90e5-20c10f2f3538', name: 'Onboarding → Brain' },
  triggerData: {},
  attributionSource: { sessionSource: 'CRM Workflows', medium: 'Manual' },
  utm_source: 'facebook',
  'Nombre del negocio': 'Estudio Pérez',
  '¿A qué te dedicás hoy?': 'Soy entrenadora. Tengo un estudio para mujeres.',
  '¿Cuántas personas trabajan con vos?': 0,
  '¿Qué intentaste antes?': ['Reels', 'Talleres presenciales'],
  'Redes': { ig: 'lucia.perez', web: 'https://estudioperez.com' },
  '¿Qué te frena?': '   ',
  customData: { evento: 'onboarding', consultora: 'Kathe', programa: 'M1' },
}

describe('leer el aviso', () => {
  it('lee un aviso real de GHL: el contacto, y como respuestas sólo lo que contestó', () => {
    const aviso = leerAviso(AVISO_REAL, null)
    expect(aviso).toMatchObject({
      evento: 'onboarding',
      contactoId: 'aB3dE5fG7hJ9kL1mN2pQ',
      nombre: 'Lucía Pérez',
      email: 'lucia.perez@ejemplo.com',
      telefono: '+5493511234567',
      pais: 'AR',
      consultora: 'Kathe',
    })
    expect(aviso.respuestas).toEqual([
      ['Nombre del negocio', 'Estudio Pérez'],
      ['¿A qué te dedicás hoy?', 'Soy entrenadora. Tengo un estudio para mujeres.'],
      ['¿Cuántas personas trabajan con vos?', '0'],
      ['¿Qué intentaste antes?', 'Reels, Talleres presenciales'],
      ['Redes', 'lucia.perez · https://estudioperez.com'],
      ['programa', 'M1'],
    ])
  })

  it('un 0 entra y un vacío no', () => {
    const aviso = leerAviso({ contact_id: 'x', 'Facturación de hoy': '0', 'Meta': '', 'Equipo': 0, 'Algo': null }, 'onboarding')
    expect(aviso.respuestas).toEqual([['Facturación de hoy', '0'], ['Equipo', '0']])
  })

  it('el evento y la consultora pueden llegar en customData', () => {
    const aviso = leerAviso({ contact_id: 'x', customData: { evento: 'Asignacion', consultora: 'Romina' } }, null)
    expect(aviso.evento).toBe('asignacion')
    expect(aviso.consultora).toBe('Romina')
    expect(aviso.respuestas).toEqual([])
  })

  it('el evento de la URL manda sobre el de customData', () => {
    expect(leerAviso({ customData: { evento: 'onboarding' } }, 'asignacion').evento).toBe('asignacion')
  })

  it('sin nombre completo, lo arma con nombre y apellido', () => {
    expect(leerAviso({ first_name: 'Ana  ', last_name: 'Lucía Fonseca' }, null).nombre).toBe('Ana Lucía Fonseca')
  })

  it('el id del contacto puede venir dentro de contact, pero no se toma el id suelto de la raíz', () => {
    expect(leerAviso({ id: 'otra-cosa', contact: { id: 'c-1' } }, null).contactoId).toBe('c-1')
  })
})

describe('el ruido de GHL', () => {
  it('la cookie de Facebook y el navegador no entran aunque vengan como campo con nombre', () => {
    const aviso = leerAviso({
      contact_id: 'x', 'Cookie FB': 'fb.1.1771251461019.64532232248525903',
      'Navegador': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', '¿Qué vendés?': 'Clases',
    }, 'onboarding')
    expect(aviso.respuestas).toEqual([['¿Qué vendés?', 'Clases']])
  })

  it('lo que manda el workflow en Custom Data queda aparte, para sumarlo al formulario de Survey', () => {
    expect(leerAviso(AVISO_REAL, null).delWorkflow).toEqual([['programa', 'M1']])
  })
})

describe('el formulario como documento', () => {
  it('arriba quién es, y cada pregunta con su respuesta en un bloque', () => {
    const texto = textoDelFormulario({
      evento: 'onboarding', contactoId: 'x', nombre: 'Lucía Pérez', email: 'l@e.com', telefono: null, pais: 'AR',
      consultora: null, respuestas: [['¿Qué vendés?', 'Clases'], ['Equipo', '0']], delWorkflow: [],
    })
    expect(texto).toBe(
      'Formulario de onboarding — Lucía Pérez\nEmail: l@e.com\nPaís: AR\n\n¿Qué vendés?\nClases\n\nEquipo\n0',
    )
  })
})

describe('qué día es hoy', () => {
  it('se cuenta en Argentina, no en UTC', () => {
    expect(hoyEnArgentina('2026-12-22T02:00Z')).toBe('2026-12-21')
    expect(hoyEnArgentina('2026-12-22T12:00Z')).toBe('2026-12-22')
  })
})

const prueba = process.env.DATABASE_URL ? describe : describe.skip

prueba('el aviso contra la base', () => {
  beforeEach(async () => {
    await pool().query('truncate clientes, consultoras, entradas_ghl restart identity cascade')
    await pool().query(
      `insert into consultoras (nombre, nombre_pleg, del_equipo, alias)
       values ('Kathering', 'kathering', true, array['kathe', 'kathering hung']),
              ('Romina', 'romina', true, array['romi'])`,
    )
  })

  const cuantos = async (tabla: string) => (await fila<{ n: number }>(`select count(*)::int as n from ${tabla}`))!.n

  it('el formulario crea la ficha y el documento, con la consultora', async () => {
    const r = await procesarAviso(AVISO_REAL, 'onboarding')
    expect(r.resultado).toBe('nuevo')

    const cliente = await fila<{ nombre: string; email: string; ghl_contacto_id: string; estado: string; consultora: string }>(
      `select c.nombre, c.email, c.ghl_contacto_id, c.estado, co.nombre as consultora
         from clientes c left join consultoras co on co.id = c.consultora_id where c.id = $1`, [r.clienteId],
    )
    expect(cliente).toEqual({
      nombre: 'Lucía Pérez', email: 'lucia.perez@ejemplo.com', ghl_contacto_id: 'aB3dE5fG7hJ9kL1mN2pQ',
      estado: 'activo', consultora: 'Kathering',
    })

    const doc = await fila<{ tipo: string; origen: string; titulo: string; archivo_nombre: string; texto: string }>(
      'select tipo, origen, titulo, archivo_nombre, texto from documentos where cliente_id = $1', [r.clienteId],
    )
    expect(doc).toMatchObject({
      tipo: 'onboarding', origen: 'ghl', titulo: 'Formulario de onboarding (GHL)',
      archivo_nombre: 'ghl-onboarding-aB3dE5fG7hJ9kL1mN2pQ',
    })
    expect(doc!.texto).toContain('¿Cuántas personas trabajan con vos?\n0')

    const origen = await fila<{ origen: string }>(`select origen from campo_origen where cliente_id = $1 and campo = 'email'`, [r.clienteId])
    expect(origen!.origen).toBe('ghl')
    expect(await cuantos('entradas_ghl')).toBe(1)
  })

  it('el mismo aviso dos veces no duplica la ficha ni el documento', async () => {
    await procesarAviso(AVISO_REAL, 'onboarding')
    const segunda = await procesarAviso(AVISO_REAL, 'onboarding')

    expect(segunda.resultado).toBe('sin_cambios')
    expect(await cuantos('clientes')).toBe(1)
    expect(await cuantos('documentos')).toBe(1)
    // Pero los dos avisos quedan anotados: el reporte dice todo lo que llegó.
    expect(await cuantos('entradas_ghl')).toBe(2)
  })

  it('encuentra la ficha cargada a mano por el nombre exacto y no le pisa el teléfono', async () => {
    const { id } = (await fila<{ id: number }>(
      `insert into clientes (nombre, nombre_clave, nombre_pleg, telefono)
       values ('Lucía Pérez', 'Lucía Pérez', 'lucia perez', '+54 11 5555-0000') returning id`,
    ))!

    const r = await procesarAviso(AVISO_REAL, 'onboarding')
    expect(r.resultado).toBe('actualizado')
    expect(r.clienteId).toBe(id)

    const cliente = await fila<{ telefono: string; email: string; ghl_contacto_id: string }>(
      'select telefono, email, ghl_contacto_id from clientes where id = $1', [id],
    )
    // El teléfono lo cargó alguien: se queda. El email faltaba: se completa.
    expect(cliente).toEqual({ telefono: '+54 11 5555-0000', email: 'lucia.perez@ejemplo.com', ghl_contacto_id: 'aB3dE5fG7hJ9kL1mN2pQ' })
    expect(await cuantos('clientes')).toBe(1)
  })

  it('un nombre que sólo se parece queda para revisar y no crea nada', async () => {
    await pool().query(
      `insert into clientes (nombre, nombre_clave, nombre_pleg) values ('Lucia Perez', 'Lucia Perez', 'lucia perez')`,
    )
    const r = await procesarAviso({ ...AVISO_REAL, email: 'otra@ejemplo.com' }, 'onboarding')

    expect(r.resultado).toBe('revisar')
    expect(r.motivo).toContain('«Lucia Perez»')
    expect(await cuantos('clientes')).toBe(1)
    expect(await cuantos('documentos')).toBe(0)
    const entrada = await fila<{ resultado: string; motivo: string }>('select resultado, motivo from entradas_ghl')
    expect(entrada!.resultado).toBe('revisar')
  })

  it('la asignación pone la consultora, también por un alias', async () => {
    const aviso = { contact_id: 'c-9', full_name: 'Marta Gil', email: 'marta@ejemplo.com' }
    const r = await procesarAviso({ ...aviso, customData: { consultora: 'Kathe' } }, 'asignacion')
    expect(r.resultado).toBe('nuevo')
    expect((await fila<{ nombre: string }>(
      'select co.nombre from clientes c join consultoras co on co.id = c.consultora_id where c.id = $1', [r.clienteId],
    ))!.nombre).toBe('Kathering')

    // Reasignada en GHL: cambia y queda en el historial de cambios de coach.
    const otra = await procesarAviso({ ...aviso, customData: { consultora: 'Romina' } }, 'asignacion')
    expect(otra.resultado).toBe('actualizado')
    const cambios = await filas<{ motivo: string }>('select motivo from cambios_de_consultora where cliente_id = $1', [r.clienteId])
    expect(cambios).toEqual([{ motivo: 'Reasignada en GHL' }])

    // La misma otra vez: nada que cambiar.
    expect((await procesarAviso({ ...aviso, customData: { consultora: 'romina' } }, 'asignacion')).resultado).toBe('sin_cambios')
  })

  it('una consultora que no existe queda para revisar y no se crea', async () => {
    const r = await procesarAviso({ contact_id: 'c-10', full_name: 'Pablo Ruiz', customData: { consultora: 'Victoria' } }, 'asignacion')
    expect(r.resultado).toBe('revisar')
    expect(r.motivo).toContain('«Victoria» no es ninguna consultora')
    expect(await cuantos('consultoras')).toBe(2)
  })

  it('un evento que no existe queda como error, y anotado', async () => {
    const r = await procesarAviso({ contact_id: 'c-11', full_name: 'Sin Evento' }, 'cualquiera')
    expect(r.resultado).toBe('error')
    expect(await cuantos('clientes')).toBe(0)
    expect(await cuantos('entradas_ghl')).toBe(1)
  })
})

prueba('el formulario desde Survey', () => {
  beforeEach(async () => {
    await pool().query('truncate clientes, consultoras, entradas_ghl restart identity cascade')
    await pool().query(
      `insert into consultoras (nombre, nombre_pleg, del_equipo, alias) values ('Kathering', 'kathering', true, array['kathe'])`,
    )
  })

  const deSurvey = async (): Promise<LecturaDeSurvey> => ({
    ok: true, enviadoEn: '2026-12-21T20:15:35Z',
    respuestas: [['¿A qué te dedicás hoy?', 'Soy entrenadora.'], ['¿Cuántas personas trabajan con vos?', '0']],
  })

  it('el documento lleva sólo lo de Survey, más lo que mandó el workflow, y no el ruido del contacto', async () => {
    const r = await procesarAviso(
      { ...AVISO_REAL, 'Respuesta de iClosed': 'Agenda llamada' }, 'onboarding', { formulario: deSurvey },
    )
    expect(r.resultado).toBe('nuevo')
    expect(r.documentoId).not.toBeNull()
    const doc = await fila<{ texto: string }>('select texto from documentos where id = $1', [r.documentoId])
    expect(doc!.texto).toContain('¿A qué te dedicás hoy?\nSoy entrenadora.')
    expect(doc!.texto).toContain('programa\nM1')
    expect(doc!.texto).not.toContain('iClosed')
    expect(doc!.texto).not.toContain('Estudio Pérez')
  })

  it('si Survey no contesta, se guarda lo del webhook y se dice por qué', async () => {
    const r = await procesarAviso(AVISO_REAL, 'onboarding', {
      formulario: async () => ({ ok: false, motivo: 'GHL contestó 500' }),
    })
    expect(r.resultado).toBe('nuevo')
    expect(r.motivo).toContain('No se pudo leer el formulario de Survey (GHL contestó 500)')
    const doc = await fila<{ texto: string }>('select texto from documentos where id = $1', [r.documentoId])
    expect(doc!.texto).toContain('Estudio Pérez')
  })

  it('la asignación no va a buscar a Survey', async () => {
    let llamadas = 0
    await procesarAviso({ contact_id: 'c-1', full_name: 'Ana Gil', customData: { consultora: 'Kathe' } }, 'asignacion', {
      formulario: async () => { llamadas++; return null },
    })
    expect(llamadas).toBe(0)
  })

  it('el mismo formulario otra vez no devuelve documento nuevo: no se vuelve a leer con el modelo', async () => {
    await procesarAviso(AVISO_REAL, 'onboarding', { formulario: deSurvey })
    const otra = await procesarAviso(AVISO_REAL, 'onboarding', { formulario: deSurvey })
    expect(otra.documentoId).toBeNull()
  })

  it('la ficha tiene el link al contacto en GHL, con la subcuenta del aviso', async () => {
    const r = await procesarAviso(AVISO_REAL, 'onboarding', { formulario: deSurvey })
    expect(await enlaceAGhl(r.clienteId!)).toBe(
      'https://app.gohighlevel.com/v2/location/x7nYndpXUc1dmpunATsZ/contacts/detail/aB3dE5fG7hJ9kL1mN2pQ',
    )
  })
})
