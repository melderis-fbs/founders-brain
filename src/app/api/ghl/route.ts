import { createHash, timingSafeEqual } from 'node:crypto'
import { NextResponse, type NextRequest } from 'next/server'
import { avisarSiNoEntro, procesarAviso } from '@/lib/desde-ghl'

/**
 * Donde llegan los webhooks de GHL: el formulario de onboarding y la
 * asignación de consultora.
 *
 * No hay sesión: lo llama un workflow de GHL, no una persona. Lo que autoriza
 * es un token compartido, en `?token=` (GHL no siempre deja poner encabezados)
 * o en `x-brain-token`.
 */
export const runtime = 'nodejs'
export const maxDuration = 30

/**
 * Compara el token sin delatar por el tiempo cuántas letras acertó.
 * Se comparan los hash porque timingSafeEqual exige dos del mismo largo, y
 * cortar antes por largo distinto ya dice algo.
 */
function tokenValido(recibido: string | null, esperado: string): boolean {
  if (!recibido) return false
  const a = createHash('sha256').update(recibido).digest()
  const b = createHash('sha256').update(esperado).digest()
  return timingSafeEqual(a, b)
}

export async function POST(pedido: NextRequest) {
  const esperado = process.env.GHL_WEBHOOK_TOKEN
  if (!esperado) {
    return NextResponse.json({ error: 'Falta GHL_WEBHOOK_TOKEN en el entorno. Sin eso no se acepta ningún aviso.' }, { status: 503 })
  }
  const url = pedido.nextUrl
  const recibido = url.searchParams.get('token') ?? pedido.headers.get('x-brain-token')
  if (!tokenValido(recibido, esperado)) {
    return NextResponse.json({ error: 'Token inválido.' }, { status: 401 })
  }

  let cuerpo: unknown
  try {
    cuerpo = JSON.parse(await pedido.text())
  } catch {
    return NextResponse.json({ error: 'El cuerpo no es JSON.' }, { status: 400 })
  }
  if (!cuerpo || typeof cuerpo !== 'object' || Array.isArray(cuerpo)) {
    return NextResponse.json({ error: 'El cuerpo tiene que ser un objeto JSON.' }, { status: 400 })
  }

  try {
    const procesado = await procesarAviso(cuerpo, url.searchParams.get('evento'))
    await avisarSiNoEntro(procesado, url.origin)
    // 200 aunque haya quedado para revisar: que GHL reintente no arregla un
    // nombre que se parece a otro ni una consultora que no existe. Lo arregla
    // una persona, y para eso quedó anotado.
    return NextResponse.json({
      resultado: procesado.resultado,
      motivo: procesado.motivo,
      clienteId: procesado.clienteId,
    })
  } catch (error) {
    // Acá sólo se llega si no se pudo ni anotar el aviso: la base no contesta.
    // 500 para que GHL lo vuelva a mandar.
    return NextResponse.json(
      { error: `No se pudo guardar el aviso: ${error instanceof Error ? error.message : String(error)}` },
      { status: 500 },
    )
  }
}
