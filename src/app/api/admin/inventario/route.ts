export const runtime = 'edge';

import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseAdmin } from '@/lib/supabaseServer';
import { requireAdminSession } from '@/lib/adminSession';
import { parseImages } from '@/lib/productImages';
import { parseConflicts, parseInventoryChanges, type InventoryProduct } from '@/lib/inventory';

/* eslint-disable @typescript-eslint/no-explicit-any */

const PRODUCT_COLS = 'id, name, slug, images, categories, stock_status, stock_quantity, updated_at';
const COLOR_COLS = 'id, product_id, color_name, color_slug, hex, image_url, sku, stock_quantity, active, sort_order, created_at';

const isMissingFunction = (e: any) =>
  e && (e.code === 'PGRST202' || e.code === '42883' || /apply_inventory_counts/.test(String(e.message ?? '')) && /not find|does not exist/i.test(String(e.message ?? '')));

/** Lista de productos con sus colores, solo con los datos que el panel necesita. */
export async function GET(req: NextRequest) {
  try {
    const authError = await requireAdminSession(req);
    if (authError) return authError;
    const supabase = createSupabaseAdmin() as any;

    const [{ data: products, error: pErr }, { data: colors, error: cErr }] = await Promise.all([
      supabase.from('products').select(PRODUCT_COLS).order('name', { ascending: true }).limit(2000),
      supabase.from('product_colors').select(COLOR_COLS).order('sort_order', { ascending: true }).order('created_at', { ascending: true }).limit(5000),
    ]);
    if (pErr) return NextResponse.json({ error: 'No se pudieron cargar los productos' }, { status: 500 });
    if (cErr) return NextResponse.json({ error: 'No se pudieron cargar los colores' }, { status: 500 });

    const byProduct = new Map<string, any[]>();
    for (const c of colors ?? []) {
      const list = byProduct.get(c.product_id) ?? [];
      list.push({
        id: c.id, product_id: c.product_id, color_name: c.color_name, color_slug: c.color_slug,
        hex: c.hex ?? null, image_url: c.image_url ?? null, sku: c.sku ?? null,
        stock_quantity: Number(c.stock_quantity) || 0, active: c.active !== false, sort_order: Number(c.sort_order) || 0,
      });
      byProduct.set(c.product_id, list);
    }

    const items: InventoryProduct[] = (products ?? []).map((p: any) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      image: parseImages(p.images)[0] ?? null,
      categories: Array.isArray(p.categories) ? p.categories.filter((c: unknown) => typeof c === 'string') : [],
      stock_status: p.stock_status ?? 'instock',
      stock_quantity: Number(p.stock_quantity) || 0,
      updated_at: p.updated_at ?? null,
      colors: byProduct.get(p.id) ?? [],
    }));

    return NextResponse.json({ products: items });
  } catch {
    return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
  }
}

/**
 * Guarda existencias por lotes (todo o nada). Cuerpo: { changes: InventoryChange[] }.
 * Solo modifica existencias; nunca precios, imágenes, textos, categorías ni visibilidad.
 */
export async function POST(req: NextRequest) {
  try {
    const authError = await requireAdminSession(req);
    if (authError) return authError;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Cuerpo inválido' }, { status: 400 });
    const parsed = parseInventoryChanges((body as Record<string, unknown>).changes);
    if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
    if (parsed.changes.length === 0) return NextResponse.json({ success: true, updated: 0, products: [], colors: [] });

    const supabase = createSupabaseAdmin() as any;
    const { data, error } = await supabase.rpc('apply_inventory_counts', { p_items: parsed.changes });

    if (error) {
      if (error.code === '40001') {
        return NextResponse.json(
          { error: 'Otra persona cambió existencias mientras contabas. No se guardó nada.', conflict: true, conflicts: parseConflicts(error.details) },
          { status: 409 },
        );
      }
      if (isMissingFunction(error)) {
        return NextResponse.json({ error: 'El guardado de inventario todavía no está habilitado en la base de datos.' }, { status: 503 });
      }
      if (error.code === '22023' || error.code === 'P0002' || error.code === '23514') {
        return NextResponse.json({ error: error.message || 'Datos inválidos' }, { status: 400 });
      }
      return NextResponse.json({ error: 'No se pudo guardar el inventario' }, { status: 500 });
    }

    return NextResponse.json({ success: true, ...(data ?? {}) });
  } catch {
    return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
  }
}
