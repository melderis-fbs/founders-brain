import { type TipoDocumento } from './campos'
import { traerCliente } from './clientes'
import { fila } from './db'
import { guardarResumen } from './documentos'
import { armarExpediente } from './expediente'
import { camposQueBuscar, LECTURA } from './lectura-de-documentos'
import { extraerFichaEnVivo, hayModelo, MODELO, partirPropuestas, sacarResumen } from './modelo'
import { guardarPropuestas } from './propuestas'

/**
 * Leer un documento recién llegado y dejar la ficha propuesta.
 *
 * Es lo mismo que el botón «Completar la ficha», sin el botón: cuando el
 * formulario de onboarding llega de GHL, la consultora abre la ficha y ya
 * tiene los datos esperando. Nada se aplica (regla 4): quedan como propuestas,
 * cada una con la frase del formulario de donde salió, para confirmar de a una.
 *
 * Nunca falla hacia afuera. Si no hay clave de Anthropic, si el modelo no
 * contesta o si no falta nada, se dice por qué y listo: el formulario ya está
 * guardado y el botón sigue ahí para hacerlo a mano.
 */

export type PropuestasAutomaticas =
  | { hecho: true; guardadas: number }
  | { hecho: false; motivo: string }

/** Todo el que llega por acá es el sistema, no una persona: ve la cartera entera. */
const EL_SISTEMA = { todo: true } as const

export async function proponerDesdeDocumento(clienteId: number, documentoId: number): Promise<PropuestasAutomaticas> {
  try {
    if (!hayModelo()) return { hecho: false, motivo: 'falta la clave de Anthropic (ANTHROPIC_API_KEY)' }

    const documento = await fila<{ tipo: string }>(
      'select tipo from documentos where id = $1 and cliente_id = $2', [documentoId, clienteId],
    )
    if (!documento) return { hecho: false, motivo: 'el documento ya no está' }

    // Si este documento ya dio propuestas, no se vuelve a pagar por leerlo.
    const yaLeido = await fila<{ n: number }>(
      'select count(*)::int as n from propuestas_campo where documento_id = $1', [documentoId],
    )
    if (yaLeido && yaLeido.n > 0) return { hecho: false, motivo: 'este documento ya se había leído' }

    const cliente = await traerCliente(clienteId, EL_SISTEMA)
    if (!cliente) return { hecho: false, motivo: 'la ficha ya no está' }

    const tipo = documento.tipo as TipoDocumento
    const aBuscar = camposQueBuscar(tipo, cliente.faltan)
    if (aBuscar.length === 0) return { hecho: false, motivo: 'no falta ningún dato que este documento pueda dar' }

    const expediente = await armarExpediente(clienteId, EL_SISTEMA, documentoId)
    if (!expediente || expediente.incluidos.length === 0) return { hecho: false, motivo: 'el documento no entró al expediente' }

    let completo = ''
    for await (const pedazo of extraerFichaEnVivo(
      expediente.texto, aBuscar,
      { clienteId, usuarioId: null, para: 'ficha', pregunta: null },
      LECTURA[tipo] ?? LECTURA.otro,
    )) completo += pedazo

    const resumen = sacarResumen(completo)
    if (resumen) await guardarResumen({ documentoId, clienteId, resumen, modelo: MODELO })

    const { propuestas } = partirPropuestas(completo, new Set(aBuscar.map((c) => c.clave)))
    const { guardadas } = await guardarPropuestas({ clienteId, crudas: propuestas, documentoId })
    return { hecho: true, guardadas }
  } catch (error) {
    return { hecho: false, motivo: error instanceof Error ? error.message : String(error) }
  }
}
