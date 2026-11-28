-- =============================================================================
-- Fase 2b — Panel general de inventario (Artesellos)
--
-- Agrega UNA función: apply_inventory_counts. Es la única vía de escritura de
-- existencias por lotes (panel de inventario hoy; Walinka u otros clientes del
-- servidor mañana). No crea tablas, no cambia columnas y no escribe filas.
-- Requiere la migración 2a (product_colors.sort_order y el trigger de totales).
-- Rollback: supabase/rollback/20261129100000_inventario_2b_rollback.sql
--
-- Reglas:
--  * Solo toca existencias: products.stock_quantity de productos SIN colores y
--    product_colors.stock_quantity. Nunca precios, imágenes, textos, categorías
--    ni visibilidad (stock_status).
--  * El total de un producto con colores lo recalcula el trigger de la 2a.
--  * Todo o nada: si una sola línea falla, no se guarda ninguna.
--  * Concurrencia por valor: cada línea trae la cantidad que vio el usuario
--    (expected). Si en la base ya es otra, no se guarda nada y se devuelve
--    error 40001 con el detalle de los conflictos (JSON en DETAIL).
--
-- p_items: [{ "product_id": uuid, "color_id": uuid|null,
--             "expected": int >= 0, "stock": int >= 0 }, ...]
-- =============================================================================

begin;

create or replace function public.apply_inventory_counts(p_items jsonb)
returns jsonb
language plpgsql
set search_path = public, pg_catalog
as $$
declare
  v_item jsonb;
  v_product uuid;
  v_color uuid;
  v_expected integer;
  v_stock integer;
  v_current integer;
  v_owner uuid;
  v_keys text[] := '{}';
  v_key text;
  v_conflicts jsonb := '[]'::jsonb;
  v_products uuid[] := '{}';
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'Las existencias deben enviarse como lista' using errcode = '22023';
  end if;
  if jsonb_array_length(p_items) = 0 then
    return jsonb_build_object('updated', 0, 'products', '[]'::jsonb, 'colors', '[]'::jsonb);
  end if;
  if jsonb_array_length(p_items) > 2000 then
    raise exception 'Demasiadas líneas en un solo guardado (máximo 2000)' using errcode = '22023';
  end if;

  -- 1. Validación de forma y duplicados.
  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item) <> 'object'
       or jsonb_typeof(v_item->'product_id') <> 'string'
       or jsonb_typeof(v_item->'expected') <> 'number'
       or jsonb_typeof(v_item->'stock') <> 'number'
       or (v_item ? 'color_id' and jsonb_typeof(v_item->'color_id') not in ('string', 'null')) then
      raise exception 'Línea de inventario inválida: %', v_item using errcode = '22023';
    end if;
    if (v_item->>'stock')::numeric <> trunc((v_item->>'stock')::numeric)
       or (v_item->>'expected')::numeric <> trunc((v_item->>'expected')::numeric)
       or (v_item->>'stock')::numeric < 0 or (v_item->>'stock')::numeric > 1000000
       or (v_item->>'expected')::numeric < 0 then
      raise exception 'Cantidad inválida: %', v_item using errcode = '22023';
    end if;
    v_key := (v_item->>'product_id') || '/' || coalesce(v_item->>'color_id', '-');
    if v_key = any (v_keys) then
      raise exception 'Línea repetida: %', v_key using errcode = '22023';
    end if;
    v_keys := v_keys || v_key;
    v_products := v_products || (v_item->>'product_id')::uuid;
  end loop;

  -- 2. Bloqueo de los productos involucrados, siempre en el mismo orden.
  perform 1 from public.products
   where id = any (v_products)
   order by id
   for update;

  -- 3. Comprobación: existencia, pertenencia y valor esperado.
  for v_item in select value from jsonb_array_elements(p_items) loop
    v_product  := (v_item->>'product_id')::uuid;
    v_color    := nullif(v_item->>'color_id', '')::uuid;
    v_expected := (v_item->>'expected')::integer;

    if not exists (select 1 from public.products where id = v_product) then
      raise exception 'Producto no encontrado: %', v_product using errcode = 'P0002';
    end if;

    if v_color is not null then
      select product_id, stock_quantity into v_owner, v_current
        from public.product_colors where id = v_color for update;
      if not found then
        raise exception 'Color no encontrado: %', v_color using errcode = 'P0002';
      end if;
      if v_owner <> v_product then
        raise exception 'El color % no pertenece al producto %', v_color, v_product using errcode = '22023';
      end if;
    else
      if exists (select 1 from public.product_colors where product_id = v_product) then
        raise exception 'El producto % tiene colores: sus existencias se cargan por color', v_product using errcode = '22023';
      end if;
      select coalesce(stock_quantity, 0) into v_current from public.products where id = v_product;
    end if;

    if v_current <> v_expected then
      v_conflicts := v_conflicts || jsonb_build_object(
        'product_id', v_product, 'color_id', v_color,
        'expected', v_expected, 'current', v_current);
    end if;
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    raise exception 'Otra persona cambió existencias mientras contabas. No se guardó nada.'
      using errcode = '40001', detail = v_conflicts::text;
  end if;

  -- 4. Escritura: solo columnas de existencias.
  for v_item in select value from jsonb_array_elements(p_items) loop
    v_product := (v_item->>'product_id')::uuid;
    v_color   := nullif(v_item->>'color_id', '')::uuid;
    v_stock   := (v_item->>'stock')::integer;
    if v_color is not null then
      update public.product_colors set stock_quantity = v_stock
       where id = v_color and stock_quantity is distinct from v_stock;
    else
      update public.products set stock_quantity = v_stock
       where id = v_product and stock_quantity is distinct from v_stock;
    end if;
  end loop;

  return jsonb_build_object(
    'updated', jsonb_array_length(p_items),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'stock_quantity', p.stock_quantity, 'updated_at', p.updated_at) order by p.id)
        from public.products p where p.id = any (v_products)), '[]'::jsonb),
    'colors', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'product_id', c.product_id, 'stock_quantity', c.stock_quantity) order by c.id)
        from public.product_colors c where c.product_id = any (v_products)), '[]'::jsonb)
  );
end $$;

revoke all on function public.apply_inventory_counts(jsonb) from public, anon, authenticated;
grant execute on function public.apply_inventory_counts(jsonb) to service_role;

commit;
