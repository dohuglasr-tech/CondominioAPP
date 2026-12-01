-- Agrega la columna monto_bs faltante en public.cargos_especiales
-- y recarga el schema cache de PostgREST para reflejarla inmediatamente.
ALTER TABLE public.cargos_especiales
  ADD COLUMN IF NOT EXISTS monto_bs NUMERIC(16,2) NOT NULL DEFAULT 0;

NOTIFY pgrst, 'reload schema';
