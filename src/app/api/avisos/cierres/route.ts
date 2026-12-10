import { NextResponse, type NextRequest } from 'next/server'
import { avisarCierres } from '@/lib/cierres'

/**
 * El aviso diario de cierres. Lo llama la tarea de Vercel (vercel.json), no
 * una persona.
 *
 * No hay sesión que mirar: lo que autoriza es CRON_SECRET, que Vercel manda en
 * el encabezado Authorization. Sin esa variable el endpoint no corre, en vez de
 * quedar abierto: cualquiera podría disparar mensajes al canal del equipo.
 */
export const runtime = 'nodejs'
export const maxDuration = 60

export async function GET(pedido: NextRequest) {
  const secreto = process.env.CRON_SECRET
  if (!secreto) {
    return NextResponse.json({ error: 'Falta CRON_SECRET en el entorno. Sin eso este aviso no corre.' }, { status: 503 })
  }
  if (pedido.headers.get('authorization') !== `Bearer ${secreto}`) {
    return NextResponse.json({ error: 'No autorizado.' }, { status: 401 })
  }

  const webhook = process.env.SLACK_WEBHOOK_CIERRES
  if (!webhook) {
    return NextResponse.json(
      { error: 'Falta SLACK_WEBHOOK_CIERRES: la dirección del webhook de Slack del canal donde van los avisos.' },
      { status: 503 },
    )
  }

  // Para que el nombre del cliente en Slack lleve a su ficha. Vercel define la
  // del dominio de producción; APP_URL la pisa si la app se sirve en otro.
  const dominio = process.env.APP_URL ?? process.env.VERCEL_PROJECT_PRODUCTION_URL ?? null
  const urlBase = dominio ? (dominio.startsWith('http') ? dominio : `https://${dominio}`).replace(/\/$/, '') : null

  const r = await avisarCierres({ webhook, urlBase })
  if (!r.ok) {
    // 500 para que figure como fallida en los registros de Vercel: un aviso que
    // no salió no puede verse igual que uno que salió.
    return NextResponse.json({ error: `No salió el aviso: ${r.error}. Se reintenta en la próxima corrida.` }, { status: 500 })
  }
  return NextResponse.json({
    avisados: r.avisados.map((c) => ({ cliente: c.nombre, fecha: c.fecha, calculada: c.calculada })),
  })
}
