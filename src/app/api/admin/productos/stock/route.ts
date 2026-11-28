export const runtime = 'edge';

import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseAdmin } from '@/lib/supabaseServer'
import { requireAdminSession } from '@/lib/adminSession'

// Ajuste puntual de stock (sin consumidores conocidos; el panel usa /api/admin/inventario).
// Ajusta stock: body { product_id?: string, slug?: string, delta?: number, set?: number }
export async function POST(req: NextRequest) {
  try {
    const authError = await requireAdminSession(req)
    if (authError) return authError

    const { product_id, slug, delta, set } = await req.json()
    if (!product_id && !slug) {
      return NextResponse.json({ message: 'Debe enviar product_id o slug' }, { status: 400 })
    }
    if (delta == null && set == null) {
      return NextResponse.json({ message: 'Debe enviar delta o set' }, { status: 400 })
    }

    const supabase = createSupabaseAdmin()

    // Obtener producto
    const query = (supabase as any).from('products').select('id, stock_quantity').single()
    const { data: prod, error: qErr } = product_id
      ? await query.eq('id', product_id)
      : await query.eq('slug', slug)
    if (qErr || !prod) {
      return NextResponse.json({ message: qErr?.message || 'Producto no encontrado' }, { status: 404 })
    }

    // Productos con colores: sus existencias se cargan por color (panel de inventario o ficha).
    const { count: colorCount } = await (supabase as any)
      .from('product_colors').select('id', { count: 'exact', head: true }).eq('product_id', prod.id)
    if (colorCount && colorCount > 0) {
      return NextResponse.json({ message: 'Este producto tiene colores: carga sus existencias por color en Inventario' }, { status: 409 })
    }

    const newStock = typeof set === 'number' ? Math.max(0, Math.floor(set)) : Math.max(0, Math.floor((prod.stock_quantity ?? 0) + Number(delta)))

    const { error: uErr, data } = await (supabase as any)
      .from('products')
      // Solo existencias: llegar a 0 muestra «Agotado» al cliente, pero no oculta el producto.
      .update({ stock_quantity: newStock })
      .eq('id', prod.id)
      .select('id, stock_quantity, stock_status')
      .single()

    if (uErr) {
      return NextResponse.json({ message: uErr.message }, { status: 500 })
    }

    return NextResponse.json({ ok: true, product: data })
  } catch (err: any) {
    return NextResponse.json({ message: err?.message || 'Error interno' }, { status: 500 })
  }
}


