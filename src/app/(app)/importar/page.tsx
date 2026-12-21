import Link from 'next/link'
import { filas } from '@/lib/db'
import { ultimasEntradas, type EntradaGhl } from '@/lib/desde-ghl'
import { columnasQueSeEntienden } from '@/lib/importar/plantilla'
import { quienMira } from '@/lib/quien-mira'

export const dynamic = 'force-dynamic'

export default async function Importar({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams
  const anteriores = await filas<{
    id: number; archivo: string; creado_en: string; filas_leidas: number
    clientes_nuevos: number; clientes_actualizados: number; filas_omitidas: number; error_general: string | null
  }>(
    `select id, archivo, creado_en, filas_leidas, clientes_nuevos, clientes_actualizados, filas_omitidas, error_general
       from importaciones order by creado_en desc limit 20`,
  )

  const columnas = columnasQueSeEntienden()

  // Lo que llegó de GHL nombra clientes de todas las consultoras: lo ve quien
  // administra, igual que el resto de esta pantalla en el menú.
  const quien = await quienMira()
  const desdeGhl = quien?.usuario.rol === 'admin' ? await entradasDeGhl() : null

  return (
    <>
      <header className="encabezado">
        <h1>Importar la planilla madre</h1>
        <p className="bajada">Las columnas salen de los campos de la aplicación.</p>
      </header>

      {error ? <div className="aviso">{decodeURIComponent(error)}</div> : null}

      <div className="bloques">
        <section className="tarjeta">
          <h2>Subir el CSV</h2>
          {/* El archivo va por un endpoint del servidor, no por una acción de
              servidor: una acción tiene tope de 1 MB y la planilla entera no entra. */}
          <form action="/api/importar" method="post" encType="multipart/form-data">
            <div className="campo" style={{ marginBottom: 14 }}>
              <label htmlFor="archivo">Archivo</label>
              <input id="archivo" name="archivo" type="file" accept=".csv,text/csv,text/plain" required />
            </div>
            <button className="boton" type="submit">Importar</button>
          </form>

          <h2 style={{ marginTop: 24 }}>Bajar la planilla</h2>
          <p>
            <a className="boton suave" href="/api/plantilla">Vacía, con un ejemplo</a>{' '}
            <a className="boton suave" href="/api/cartera">Con la cartera de hoy</a>
          </p>
          <p className="mini" style={{ marginBottom: 0 }}>
            Las columnas de la planilla salen de los campos de la aplicación. Bajala, corregila
            en la planilla y volvé a subirla: como la fila se identifica por el id del cliente,
            corrige en vez de duplicar.
          </p>
        </section>

        <section className="tarjeta">
          <h2>Las columnas</h2>
          <dl>
            {columnas.map((c) => (
              <div className="dato" key={c.clave}>
                <dt><code className="columna">{c.clave}</code></dt>
                <dd>
                  {c.etiqueta}
                  {c.sinonimos.length > 0 ? (
                    <div className="mini">también entra como {c.sinonimos.slice(0, 4).join(' · ')}</div>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      </div>

      {desdeGhl ? <LoQueLlegoDeGhl entradas={desdeGhl} /> : null}

      <h2 style={{ marginTop: 28 }}>Importaciones anteriores</h2>
      {anteriores.length === 0 ? (
        <div className="tarjeta"><p className="apagado" style={{ margin: 0 }}>Todavía no se importó nada.</p></div>
      ) : (
        <div className="tabla-marco">
          <table>
            <thead>
              <tr>
                <th>Cuándo</th>
                <th>Archivo</th>
                <th className="num">Leídas</th>
                <th className="num">Nuevos</th>
                <th className="num">Actualizados</th>
                <th className="num">No entraron</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {anteriores.map((i) => (
                <tr key={i.id}>
                  <td>{new Date(i.creado_en).toLocaleString('es-AR')}</td>
                  <td>{i.archivo}</td>
                  <td className="num">{i.error_general ? '—' : i.filas_leidas}</td>
                  <td className="num">{i.error_general ? '—' : i.clientes_nuevos}</td>
                  <td className="num">{i.error_general ? '—' : i.clientes_actualizados}</td>
                  <td className="num">
                    {i.error_general
                      ? <span className="falta">no se aplicó nada</span>
                      : i.filas_omitidas > 0 ? <span className="falta">{i.filas_omitidas}</span> : 0}
                  </td>
                  <td><Link href={`/importar/${i.id}`}>ver el reporte</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

/**
 * Las entradas de GHL, o por qué no se pueden mostrar.
 *
 * Si la migración todavía no corrió, la tabla no existe: la pantalla tiene que
 * seguir sirviendo para importar la planilla y decir qué falta, no romperse.
 */
async function entradasDeGhl(): Promise<EntradaGhl[] | { falta: string }> {
  try {
    return await ultimasEntradas(30)
  } catch (error) {
    const codigo = (error as { code?: string }).code
    if (codigo === '42P01' || codigo === '42703') return { falta: 'Falta correr la migración 0023' }
    throw error
  }
}

const ETIQUETA_RESULTADO: Record<EntradaGhl['resultado'], string> = {
  nuevo: 'ficha nueva',
  actualizado: 'actualizada',
  sin_cambios: 'sin cambios',
  revisar: 'para revisar',
  error: 'error',
}

function LoQueLlegoDeGhl({ entradas }: { entradas: EntradaGhl[] | { falta: string } }) {
  return (
    <>
      <h2 style={{ marginTop: 28 }}>Lo que llegó de GHL</h2>
      {'falta' in entradas ? (
        <div className="tarjeta"><p className="falta" style={{ margin: 0 }}>{entradas.falta}</p></div>
      ) : entradas.length === 0 ? (
        <div className="tarjeta"><p className="apagado" style={{ margin: 0 }}>Todavía no llegó ningún aviso de GHL.</p></div>
      ) : (
        <div className="tabla-marco">
          <table>
            <thead>
              <tr>
                <th>Cuándo</th>
                <th>Aviso</th>
                <th>Cliente</th>
                <th>Resultado</th>
                <th>Motivo</th>
              </tr>
            </thead>
            <tbody>
              {entradas.map((e) => (
                <tr key={e.id}>
                  {/* En hora de Argentina: el servidor está en UTC, y «llegó a las
                      2 de la mañana» de algo que llegó a las 23 confunde. */}
                  <td>{new Date(e.creado_en).toLocaleString('es-AR', { timeZone: 'America/Argentina/Cordoba' })}</td>
                  <td>{e.evento ?? '—'}</td>
                  <td>
                    {e.cliente_id
                      ? <Link href={`/clientes/${e.cliente_id}`}>{e.nombre ?? `cliente ${e.cliente_id}`}</Link>
                      : e.nombre ?? e.email ?? '—'}
                  </td>
                  <td>
                    {e.resultado === 'revisar' || e.resultado === 'error'
                      ? <span className="falta">{ETIQUETA_RESULTADO[e.resultado]}</span>
                      : ETIQUETA_RESULTADO[e.resultado]}
                  </td>
                  <td className="mini">{e.motivo ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
