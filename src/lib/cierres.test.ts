import { beforeEach, describe, expect, it } from 'vitest'
import { fila, pool } from './db'
import { avisarCierres, cierresPendientes, hoyEnArgentina, mensajeDeCierres, type ClienteConPlazo } from './cierres'

const base: ClienteConPlazo = {
  id: 1, nombre: 'Norma Márquez', consultora: 'Romina', estado: 'activo',
  fecha_inicio: null, programa_meses: null, fecha_fin_prevista: null,
}

describe('qué día es hoy', () => {
  it('se cuenta en Buenos Aires, no en UTC', () => {
    // 01:00 UTC del 11 son las 22 del 10 en Buenos Aires.
    expect(hoyEnArgentina(new Date('2026-12-11T01:00:00Z'))).toBe('2026-12-10')
    expect(hoyEnArgentina(new Date('2026-12-10T12:00:00Z'))).toBe('2026-12-10')
  })
})

describe('qué clientes cierran', () => {
  it('manda el fin previsto que escribió una persona', () => {
    const c = { ...base, fecha_inicio: '2026-08-10', programa_meses: 4, fecha_fin_prevista: '2026-12-10' }
    expect(cierresPendientes([c], '2026-12-10')).toEqual([
      { clienteId: 1, nombre: 'Norma Márquez', consultora: 'Romina', fecha: '2026-12-10', calculada: false },
    ])
  })

  it('sin fin previsto, lo calcula con el inicio y los meses, y dice que es calculado', () => {
    const c = { ...base, fecha_inicio: '2026-08-10', programa_meses: 4 }
    expect(cierresPendientes([c], '2026-12-10')[0]).toMatchObject({ fecha: '2026-12-10', calculada: true })
  })

  it('no avisa antes de tiempo', () => {
    const c = { ...base, fecha_fin_prevista: '2026-12-11' }
    expect(cierresPendientes([c], '2026-12-10')).toEqual([])
  })

  it('recupera un cierre de hace unos días, pero no uno viejo', () => {
    const reciente = { ...base, id: 1, fecha_fin_prevista: '2026-12-05' }
    const viejo = { ...base, id: 2, fecha_fin_prevista: '2026-11-01' }
    expect(cierresPendientes([reciente, viejo], '2026-12-10').map((c) => c.clienteId)).toEqual([1])
  })

  it('sin fechas no inventa un cierre', () => {
    expect(cierresPendientes([base], '2026-12-10')).toEqual([])
  })

  it('a los de baja y los finalizados no los avisa', () => {
    const baja = { ...base, estado: 'baja', fecha_fin_prevista: '2026-12-10' }
    const fin = { ...base, estado: 'finalizado', fecha_fin_prevista: '2026-12-10' }
    expect(cierresPendientes([baja, fin], '2026-12-10')).toEqual([])
  })
})

describe('el mensaje', () => {
  it('sin cierres no hay mensaje', () => {
    expect(mensajeDeCierres([], '2026-12-10', null)).toBeNull()
  })

  it('nombra al cliente con su ficha y su consultora, y avisa lo atrasado', () => {
    const texto = mensajeDeCierres([
      { clienteId: 7, nombre: 'Ana <Lu>', consultora: null, fecha: '2026-12-08', calculada: true },
      { clienteId: 8, nombre: 'Flor', consultora: 'Catalina', fecha: '2026-12-10', calculada: false },
    ], '2026-12-10', 'https://brain.example.com')!
    expect(texto).toContain('2 clientes cierran su programa')
    expect(texto).toContain('<https://brain.example.com/clientes/7|Ana &lt;Lu&gt;>')
    expect(texto).toContain('sin consultora asignada')
    expect(texto).toContain('terminó el 08/12/2026')
    expect(texto).toContain('fecha calculada')
    expect(texto).toContain('Catalina · termina hoy')
  })
})

const prueba = process.env.DATABASE_URL ? describe : describe.skip

prueba('el aviso contra la base', () => {
  const ahora = new Date('2026-12-10T12:00:00Z')

  beforeEach(async () => {
    await pool().query('truncate clientes, consultoras, avisos_enviados restart identity cascade')
    await pool().query(
      `insert into clientes (nombre, nombre_clave, nombre_pleg, estado, fecha_fin_prevista)
       values ('Norma Márquez', 'Norma Márquez', 'norma marquez', 'activo', '2026-12-10')`,
    )
  })

  it('avisa una vez y no repite en el reintento', async () => {
    const enviados: string[] = []
    const enviar = async (_url: string, texto: string) => { enviados.push(texto) }

    const primera = await avisarCierres({ webhook: 'x', urlBase: null, ahora, enviar })
    const segunda = await avisarCierres({ webhook: 'x', urlBase: null, ahora, enviar })

    expect(primera.ok && primera.avisados.length).toBe(1)
    expect(segunda.ok && segunda.avisados.length).toBe(0)
    expect(enviados).toHaveLength(1)
  })

  it('si Slack falla no anota nada, así el próximo intento vuelve a avisar', async () => {
    const r = await avisarCierres({
      webhook: 'x', urlBase: null, ahora,
      enviar: async () => { throw new Error('Slack contestó 500') },
    })
    expect(r.ok).toBe(false)
    expect((await fila<{ n: number }>('select count(*)::int as n from avisos_enviados'))!.n).toBe(0)
  })
})
