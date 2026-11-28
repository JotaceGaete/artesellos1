-- Reversión de la migración 2b: elimina solo la función de inventario por lotes.
-- No toca tablas ni datos: las existencias guardadas con el panel se conservan.
begin;
drop function if exists public.apply_inventory_counts(jsonb);
commit;
